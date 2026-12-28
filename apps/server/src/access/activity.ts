import {
  type ActivityEvent,
  type AuditAction,
  type Json,
  linkReference,
  NoviError,
} from "@novi/core";
import { and, eq, type SQL, sql } from "drizzle-orm";
import type { PgColumn, PgTable } from "drizzle-orm/pg-core";
import { inIds, inTexts } from "../db/arrays.ts";
import type { Executor } from "../db/database.ts";
import {
  cursorSeal,
  decodeCursor,
  encodeCursor,
  firstIds,
  type KeyPart,
  readKeyed,
} from "../db/pages.ts";
import {
  accessTokens,
  agentClients,
  auditEvents,
  collections,
  dashboards,
  dataSources,
  fields,
  groups,
  publicLinks,
  questions,
  signInProviders,
  tables,
  users,
} from "../db/schema.ts";
import { isAdministrator } from "../identity/subject.ts";
import type { Services } from "../services.ts";
import type { AccessChecker } from "./checker.ts";

/**
 * What was done in Novi, for administrators: the audit events, newest
 * first, a part at a time, each with the names of what it names as they
 * are now, or as a deletion recorded them. Refused to anyone else, who
 * would learn from it what everyone did. Names are text as people typed
 * them; the page writes them through core's `withHiddenCharactersAs`.
 */

/** Where each kind of thing an event names keeps its name. */
const NAMES: Readonly<Record<string, { table: PgTable; id: PgColumn; name: PgColumn }>> = {
  user: { table: users, id: users.id, name: users.name },
  group: { table: groups, id: groups.id, name: groups.name },
  collection: { table: collections, id: collections.id, name: collections.name },
  question: { table: questions, id: questions.id, name: questions.name },
  dashboard: { table: dashboards, id: dashboards.id, name: dashboards.name },
  datasource: { table: dataSources, id: dataSources.id, name: dataSources.name },
  "sign-in-provider": {
    table: signInProviders,
    id: signInProviders.id,
    name: signInProviders.name,
  },
  "access-token": { table: accessTokens, id: accessTokens.id, name: accessTokens.name },
  "agent-app": { table: agentClients, id: agentClients.id, name: agentClients.name },
  table: { table: tables, id: tables.id, name: tables.displayName },
  field: { table: fields, id: fields.id, name: fields.displayName },
};

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** A text value of an event's details, where it is one. */
function text(details: Record<string, Json>, key: string): string | null {
  const value = details[key];
  return typeof value === "string" ? value : null;
}

interface Row {
  id: string;
  at: Date;
  action: string;
  actorId: string | null;
  entityType: string;
  entityId: string | null;
  details: Record<string, Json>;
  agentTokenId: string | null;
  agentClient: string | null;
  agentTool: string | null;
}

/** An id an event kept as the request it records spelled it, as the database writes it. */
const spelled = (id: string | null): string | null =>
  id !== null && UUID.test(id) ? id.toLowerCase() : id;

/**
 * The person an event is about besides what it was done to: a membership's
 * (`userId`), or a token's owner when someone else revoked it.
 */
function personOf(row: Row): string | null {
  return spelled(text(row.details, "userId") ?? text(row.details, "owner"));
}

/** The sign-in provider an event names: the one it was done through. */
function providerOf(row: Row): string | null {
  const named = text(row.details, "providerId") ?? text(row.details, "method");
  return named !== null && UUID.test(named) ? spelled(named) : null;
}

/**
 * The names of things of one kind, by id. What was deleted has the name the
 * event of its deletion kept; what is gone without one has none.
 */
async function namesOf(
  executor: Executor,
  kind: string,
  ids: ReadonlySet<string>,
): Promise<Map<string, string>> {
  const where = NAMES[kind];
  const valid = [...ids].filter((id) => UUID.test(id));
  if (!where || valid.length === 0) return new Map();
  const rows = await executor
    .select({ id: where.id, name: where.name })
    .from(where.table)
    .where(inIds(where.id, valid));
  const names = new Map(rows.map((row) => [String(row.id), String(row.name)]));
  const gone = valid.filter((id) => !names.has(id));
  if (gone.length === 0) return names;
  const deletions = await executor
    .select({ id: auditEvents.entityId, details: auditEvents.details })
    .from(auditEvents)
    .where(
      and(
        eq(auditEvents.entityType, kind),
        inTexts(auditEvents.entityId, gone),
        eq(auditEvents.action, `${kind}.delete`),
      ),
    );
  for (const { id, details } of deletions) {
    const name = text(details, "name");
    if (id !== null && name !== null) names.set(id, name);
  }
  return names;
}

/**
 * The ways an event is a person's: they did it, or it was done to them. Each
 * has an index; those on the details hold only what is as long as an id is,
 * which the condition says again so that the database uses them.
 */
const personIs = (person: string): (SQL | undefined)[] => [
  eq(auditEvents.actorId, person),
  and(eq(auditEvents.entityType, "user"), eq(auditEvents.entityId, person)),
  ...[sql`${auditEvents.details}->>'userId'`, sql`${auditEvents.details}->>'owner'`].map(
    (named) => sql`length(${named}) = 36 and ${named} = ${person}`,
  ),
];

/**
 * A part of what was done, newest first (by when, then by id), from
 * `cursor`. Administrators only, decided here.
 */
export async function listActivity(
  services: Pick<Services, "db" | "secrets" | "tools">,
  checker: AccessChecker,
  input: {
    person?: string | undefined;
    kind?: AuditAction | undefined;
    cursor?: string | undefined;
    limit?: number | undefined;
  },
): Promise<{ events: ActivityEvent[]; nextCursor: string | null }> {
  if (!isAdministrator(checker.subject)) {
    throw new NoviError("forbidden", "Only administrators can see what was done in Novi.");
  }
  const seal = cursorSeal(services.secrets, checker.subject, "activity");
  const parts: KeyPart[] = [
    { expr: sql`${auditEvents.at}`, kind: "instant", direction: "desc" },
    { expr: sql`${auditEvents.id}::text`, kind: "text", direction: "desc" },
  ];
  const limit = input.limit ?? 50;
  const cursor = decodeCursor(parts, input.cursor, seal);
  const kind = input.kind === undefined ? undefined : eq(auditEvents.action, input.kind);
  const theirs =
    input.person === undefined
      ? undefined
      : sql`${auditEvents.id} in (${sql.join(
          personIs(input.person).map((is) =>
            firstIds(auditEvents, auditEvents.id, parts, and(is, kind), cursor, limit + 1),
          ),
          sql` union `,
        )})`;
  // One more than the part, to know whether another follows.
  const read = await readKeyed<Row>(
    services.db,
    auditEvents,
    {
      id: auditEvents.id,
      at: auditEvents.at,
      action: auditEvents.action,
      actorId: auditEvents.actorId,
      entityType: auditEvents.entityType,
      entityId: auditEvents.entityId,
      details: auditEvents.details,
      agentTokenId: auditEvents.agentTokenId,
      agentClient: auditEvents.agentClient,
      agentTool: auditEvents.agentTool,
    },
    parts,
    theirs ?? kind,
    cursor,
    limit + 1,
  );
  const part = read.slice(0, limit).map(({ row }) => ({ ...row, entityId: spelled(row.entityId) }));

  // Every id the part names, by the kind of thing it is, each kind read once.
  const wanted = new Map<string, Set<string>>();
  const want = (kind: string, id: string | null) => {
    if (id === null) return;
    const set = wanted.get(kind) ?? new Set<string>();
    set.add(id);
    wanted.set(kind, set);
  };
  for (const row of part) {
    want("user", row.actorId);
    want(row.entityType, row.entityId);
    want("user", personOf(row));
    want("sign-in-provider", providerOf(row));
  }
  const names = new Map<string, Map<string, string>>();
  for (const [kind, ids] of wanted) names.set(kind, await namesOf(services.db, kind, ids));
  const named = (kind: string, id: string | null, gone: string | null = null) =>
    id === null ? null : { id, name: names.get(kind)?.get(id) ?? gone };

  // Resolve audit records that identify an address solely by its private
  // id. Never edit a historical event or fetch the publication or secret.
  const missing = part.flatMap((row) => {
    const id = text(row.details, "linkId");
    return row.action.startsWith("public-link.") && !row.details.reference && id && UUID.test(id)
      ? [id]
      : [];
  });
  if (missing.length) {
    const links = await services.db
      .select({ id: publicLinks.id, number: publicLinks.number })
      .from(publicLinks)
      .where(inIds(publicLinks.id, missing));
    const references = new Map(links.map((link) => [link.id, linkReference(link.number)]));
    for (const row of part) {
      const ref = references.get(text(row.details, "linkId") ?? "");
      if (ref && row.action.startsWith("public-link.") && !row.details.reference)
        row.details = { ...row.details, reference: ref };
    }
  }
  const last = read[limit - 1];
  return {
    events: part.map((row) => ({
      id: row.id,
      at: row.at.toISOString(),
      action: row.action,
      actor: named("user", row.actorId),
      entityType: row.entityType,
      // What was deleted kept its name in the event.
      entity: named(row.entityType, row.entityId, text(row.details, "name")),
      person: named("user", personOf(row)),
      provider: named("sign-in-provider", providerOf(row)),
      agent:
        row.agentTokenId === null
          ? null
          : {
              client: row.agentClient,
              tool: row.agentTool,
              toolTitle:
                row.agentTool === null ? null : (services.tools.get(row.agentTool)?.title ?? null),
            },
      details: row.details,
    })),
    nextCursor: read.length > limit && last ? encodeCursor(last.key, seal) : null,
  };
}
