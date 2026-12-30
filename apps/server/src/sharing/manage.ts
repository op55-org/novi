import {
  type HistoryTarget,
  linkReference,
  NoviError,
  newId,
  type PublicLink,
  type PublicPreview,
  type PublicSettings,
  publicationSchema,
  type publicLinkRoutes,
  publicLinkSchema,
  type RouteRequest,
} from "@novi/core";
import { and, asc, desc, eq, isNull, sql } from "drizzle-orm";
import {
  linkFacts,
  linkStates,
  PUBLIC_SETTINGS_KEY,
  publishable,
  requireLinks,
  today,
} from "../access/public-links.ts";
import { inIds } from "../db/arrays.ts";
import type { Executor } from "../db/database.ts";
import { DB_NOW } from "../db/now.ts";
import {
  dashboards,
  publicLinks,
  questions,
  settings,
  uploadSettings,
  users,
} from "../db/schema.ts";
import { transaction } from "../db/transactions.ts";
import { newPrefixedToken } from "../identity/access-tokens.ts";
import type { UserSubject } from "../identity/subject.ts";
import { checkConfirmedNames } from "../pipeline/confirmed.ts";
import { digestOf } from "../pipeline/readings.ts";
import { hashToken } from "../platform/tokens.ts";
import { type AuditActor, audit, auditAll } from "../services/audit.ts";
import { bumpCounter } from "../services/settings.ts";
import type { Actor, Services } from "../services.ts";
import { withOutputs } from "./outputs.ts";
import {
  cannotPublish,
  publication,
  publicationChoices,
  restrictedParts,
  reviewQueries,
} from "./publication.ts";

type Manager = Actor & { subject: UserSubject };
const conflict = () =>
  new NoviError(
    "conflict",
    "This changed while you were reviewing it. Open it again to review the changes.",
  );

// File confirmations and publications take the exclusive side while
// checking their audience. Keep link changes concurrent with each other.
async function holdAudience(tx: Executor) {
  await tx.select({ id: uploadSettings.id }).from(uploadSettings).for("share");
}

/** One revision protects the switch and the list of framing sites. */
export function configure(services: Services, actor: Manager, input: PublicSettings) {
  return transaction(services.db, async (tx) => {
    await holdAudience(tx);
    await requireLinks(tx, actor.subject, "switch");
    await requireLinks(tx, actor.subject, "frames");
    if (!(await bumpCounter(tx, "public-links-revision", input.revision, services.clock.now())))
      throw conflict();
    const value = { ...input, revision: input.revision + 1 };
    const set = { value, updatedAt: DB_NOW, updatedBy: actor.subject.userId };
    await tx
      .insert(settings)
      .values({ key: PUBLIC_SETTINGS_KEY, ...set })
      .onConflictDoUpdate({ target: settings.key, set });
    await audit(services, tx, actor, {
      action: "public-link.settings",
      entityType: "settings",
      entityId: null,
      details: { enabled: value.enabled, origins: value.origins },
    });
    return value;
  });
}

/** A list for one item and a review both need the publication and its links at one instant. */
function readPublication<T>(services: Services, read: (snapshot: Services) => Promise<T>) {
  return services.db.transaction((tx) => read({ ...services, db: tx }), {
    isolationLevel: "repeatable read",
    accessMode: "read only",
  });
}

/** Share compares every address against one consistent reading. Admin needs no publication. */
export async function listLinks(services: Services, subject: UserSubject, target?: HistoryTarget) {
  if (!target) return readLinks(services, subject);
  return readPublication(services, (snapshot) => readLinks(snapshot, subject, target));
}

async function readLinks(services: Services, subject: UserSubject, target?: HistoryTarget) {
  const { db } = services;
  await requireLinks(db, subject, "list");
  const where = target
    ? and(
        eq(publicLinks.kind, target.kind),
        eq(publicLinks.targetId, target.id),
        isNull(publicLinks.stoppedAt),
      )
    : undefined;
  let changed = sql<boolean>`false`;
  let compare: ((outputs: unknown, hash: string) => boolean) | undefined;
  if (target) {
    const [existing] = await db
      .select({ id: publicLinks.id })
      .from(publicLinks)
      .where(where)
      .limit(1);
    if (!existing) {
      await publishable(db, subject, target);
      return { links: [] };
    }
    try {
      const { copy } = await publication(services, subject, target, undefined, "list");
      // A SQL question may never have run signed in. Missing evidence is
      // neither a changed column nor permission to publish without a review.
      const unknown =
        copy.version === 2
          ? copy.questions.filter(
              (q) => q.snapshot.query.type === "native" && !q.snapshot.resultColumns.length,
            )
          : [];
      if (copy.version === 2 && unknown.length) {
        const choices = publicationChoices(copy);
        compare = (prior, hash) => {
          const saved = publicationSchema.options[1].shape.outputs.safeParse(prior);
          if (!saved.success) return true;
          const outputs = { ...copy.outputs };
          for (const { id } of unknown) outputs[id] = saved.data[id] ?? [];
          return digestOf({ ...choices, outputs }) !== hash;
        };
      } else changed = sql<boolean>`${publicLinks.copy}->>'contentHash' <> ${copy.contentHash}`;
    } catch (error) {
      if (!cannotPublish(error)) throw error;
      // Still require access to the item. If its query cannot be published,
      // Share must keep Stop sharing available without offering a replacement.
      await publishable(db, subject, target);
    }
  }
  const rows = await db
    .select({
      ...linkFacts,
      maker: users.name,
      number: publicLinks.number,
      label: publicLinks.label,
      revision: publicLinks.revision,
      lifetime: publicLinks.lifetime,
      publishedAt: publicLinks.publishedAt,
      name: sql<string>`coalesce(${publicLinks.copy}->'dashboard'->>'name',${publicLinks.copy}->'questions'->0->'snapshot'->>'name','Unavailable')`,
      outputs: compare ? sql<unknown>`${publicLinks.copy}->'outputs'` : sql`null`,
      hash: sql<string>`${publicLinks.copy}->>'contentHash'`,
      hasSql: sql<boolean>`jsonb_array_length(${publicLinks.copy}->'nativeSources') > 0`,
      needsReview: sql<boolean>`${publicLinks.copy}->>'version'='1'`,
      changed,
      hasAddress: sql<boolean>`${publicLinks.sealedToken} is not null`,
    })
    .from(publicLinks)
    .innerJoin(users, eq(users.id, publicLinks.makerId))
    .where(where)
    .orderBy(desc(publicLinks.publishedAt));
  const links: PublicLink[] = [];
  const states = await linkStates(db, rows);
  for (const row of rows) {
    const decision = states.get(row.id);
    if (!decision) throw conflict();
    const { state, current } = decision;
    links.push(
      publicLinkSchema.parse({
        id: row.id,
        revision: row.revision,
        label: row.label,
        reference: linkReference(row.number),
        ends: row.ends,
        lifetime: row.lifetime,
        target: { id: row.targetId, kind: row.kind },
        name: current?.name ?? row.name,
        maker: row.maker,
        makerId: row.makerId,
        publishedAt: row.publishedAt.toISOString(),
        lastUsed: row.lastUsed,
        state,
        ...(row.needsReview && state !== "stopped" && state !== "ended"
          ? { needsReview: true }
          : {}),
        ...(row.hasSql ? { hasSql: true } : {}),
        ...(row.hasAddress && state === "works" ? { hasAddress: true } : {}),
        changed: row.changed || row.needsReview || !!compare?.(row.outputs, row.hash),
      }),
    );
  }
  return { links };
}

/** What a link's sealed address belongs to, which it opens for alone. */
const addressBinding = (id: string) => ({ entity: "public-link", id, field: "token" });

/**
 * The secret address of one link, for whoever makes and stops links: the one
 * stored secret Novi gives again. Only of a link that works, so that nobody
 * sends one that opens nothing. Each time it is given is in Activity, or it
 * is not given.
 */
export function linkAddress(
  services: Pick<Services, "db" | "secrets" | "clock">,
  actor: Manager,
  id: string,
) {
  return transaction(services.db, async (tx) => {
    const link = await openAddress(tx, services.secrets, actor.subject, id);
    await audit(services, tx, actor, {
      action: "public-link.copy",
      entityType: link.kind,
      entityId: link.targetId,
      details: { label: link.label, reference: linkReference(link.number), linkId: id },
    });
    return { token: link.token };
  });
}

async function openAddress(
  db: Executor,
  secrets: Services["secrets"],
  subject: UserSubject,
  id: string,
) {
  await requireLinks(db, subject, "address");
  // Held until the event is written, so none says it was given after it was stopped.
  const [row] = await db
    .select({
      ...linkFacts,
      sealed: publicLinks.sealedToken,
      label: publicLinks.label,
      number: publicLinks.number,
    })
    .from(publicLinks)
    .where(eq(publicLinks.id, id))
    .for("share");
  if (!row || row.stoppedAt) throw new NoviError("not-found", "This link has been stopped.");
  if ((await linkStates(db, [row])).get(id)?.state !== "works")
    throw new NoviError("conflict", "This link does not work now, so its address is not given.");
  const { sealed } = row;
  if (sealed === null)
    throw new NoviError(
      "conflict",
      "Novi does not have the address of this link. To send it again, stop this link and make another.",
    );
  if (!secrets.hasKeyFor(sealed))
    throw new NoviError(
      "conflict",
      "This server does not have the secret key this address was saved with. Add that key to NOVI_SECRET_KEY, after the one there, or stop this link and make another.",
    );
  if (!secrets.canOpen(sealed, addressBinding(id)))
    throw new NoviError(
      "conflict",
      "The saved address of this link is damaged. Stop this link and make another.",
    );
  return { ...row, token: secrets.open(sealed, addressBinding(id)) };
}

/** A preview is one consistent reading, with history's comparison when replacing a copy. */
export function preview(
  services: Services,
  subject: UserSubject,
  target: HistoryTarget,
  signal: AbortSignal,
  linkId?: string,
  reviewValues?: PublicPreview["reviewValues"],
) {
  return withOutputs(services, subject, signal, reviewValues, (native) =>
    readPublication(services, async (snapshot) => {
      const { db: tx } = snapshot;
      await requireLinks(tx, subject, linkId ? "publish" : "make");
      const [previous] = linkId
        ? await tx
            .select({
              copy: publicLinks.copy,
              id: publicLinks.id,
              revision: publicLinks.revision,
              label: publicLinks.label,
              lifetime: publicLinks.lifetime,
              ends: publicLinks.ends,
              maker: users.name,
              number: publicLinks.number,
              publishedAt: publicLinks.publishedAt,
            })
            .from(publicLinks)
            .innerJoin(users, eq(users.id, publicLinks.makerId))
            .where(
              and(
                eq(publicLinks.id, linkId),
                eq(publicLinks.kind, target.kind),
                eq(publicLinks.targetId, target.id),
                isNull(publicLinks.stoppedAt),
              ),
            )
        : [];
      if (linkId && !previous) throw new NoviError("not-found", "This link has been stopped.");
      const { copy, preview, context } = await publication(
        snapshot,
        subject,
        target,
        previous,
        native,
        reviewValues,
      );
      return {
        ...preview,
        ...reviewQueries(
          previous?.copy,
          copy,
          context,
          await restrictedParts(snapshot, subject, context),
        ),
        link: previous
          ? {
              id: previous.id,
              revision: previous.revision,
              label: previous.label,
              reference: linkReference(previous.number),
              lifetime: publicLinkSchema.shape.lifetime.parse(previous.lifetime),
              ends: previous.ends,
              maker: previous.maker,
              publishedAt: previous.publishedAt.toISOString(),
            }
          : null,
      };
    }),
  );
}

type Make = RouteRequest<typeof publicLinkRoutes.make>["body"];
type Publish = RouteRequest<typeof publicLinkRoutes.publish>["body"];
type Change =
  | { action: "make"; input: Make }
  | { action: "publish" | "take-over"; id: string; input: Publish };

/** Publish only the reviewed content, with the metadata available at confirmation. */
export async function publish(
  services: Services,
  actor: Manager,
  signal: AbortSignal,
  change: Change,
) {
  const { input, action } = change;
  const { target } = input;
  return withOutputs(services, actor.subject, signal, input.reviewValues, (native) =>
    transaction(
      services.db,
      async (tx) => {
        await holdAudience(tx);
        await requireLinks(tx, actor.subject, action, true);
        const { copy, preview } = await publication(
          { ...services, db: tx },
          actor.subject,
          target,
          change.action === "make"
            ? undefined
            : { id: change.id, revision: change.input.linkRevision },
          native,
          input.reviewValues,
        );
        signal.throwIfAborted();
        if (input.seal !== preview.seal) throw conflict();
        if (copy.version === 2)
          for (const { id, snapshot } of copy.questions) {
            if (snapshot.query.type !== "native") continue;
            checkConfirmedNames(copy.outputs[id] ?? []);
          }
        // A concurrent writer that committed after our snapshot makes PostgreSQL retry the reading.
        if (target.kind === "dashboard")
          await tx
            .select({ id: dashboards.id })
            .from(dashboards)
            .where(eq(dashboards.id, target.id))
            .for("share");
        await tx
          .select({ id: questions.id })
          .from(questions)
          .where(
            inIds(
              questions.id,
              copy.questions.map((q) => q.id),
            ),
          )
          .orderBy(asc(questions.id))
          .for("share");
        const common = {
          copy,
          publicationId: newId(),
          publishedAt: DB_NOW,
          makerId: actor.subject.userId,
        };
        const id = change.action === "make" ? newId() : change.id;
        let label: string;
        let reference: string;
        let tookOver = false;
        if (change.action === "make") {
          const { ends, lifetime } = change.input;
          label = change.input.label;
          const [day] = await tx
            .select({ today })
            .from(users)
            .where(eq(users.id, actor.subject.userId));
          if (ends && (!day || ends <= day.today))
            throw new NoviError("invalid-request", "Choose a future day for the link to end.");
          const token = newPrefixedToken("novi_pub_");
          const [created] = await tx
            .insert(publicLinks)
            .values({
              ...common,
              id,
              label,
              ends,
              lifetime,
              kind: target.kind,
              targetId: target.id,
              digest: hashToken(token),
              sealedToken: services.secrets.seal(token, addressBinding(id)),
            })
            .returning({ number: publicLinks.number });
          if (!created) throw conflict();
          reference = linkReference(created.number);
        } else {
          const [row] = await tx
            .select({
              number: publicLinks.number,
              label: publicLinks.label,
              maker: publicLinks.makerId,
            })
            .from(publicLinks)
            .where(
              and(
                eq(publicLinks.id, id),
                eq(publicLinks.kind, target.kind),
                eq(publicLinks.targetId, target.id),
                eq(publicLinks.revision, change.input.linkRevision),
                isNull(publicLinks.stoppedAt),
              ),
            )
            .for("update");
          if (!row) throw conflict();
          label = row.label;
          reference = linkReference(row.number);
          tookOver = row.maker !== actor.subject.userId;
          await tx
            .update(publicLinks)
            .set({ ...common, revision: change.input.linkRevision + 1 })
            .where(eq(publicLinks.id, id));
        }
        await audit(services, tx, actor, {
          action:
            action === "make"
              ? "public-link.create"
              : tookOver || action === "take-over"
                ? "public-link.take-over"
                : "public-link.publish",
          entityType: target.kind,
          entityId: target.id,
          details: { label, reference, linkId: id, publicationId: common.publicationId },
        });
        return { id, reference };
      },
      { isolationLevel: "repeatable read" },
    ),
  );
}

/**
 * Deletes public links for good, because what they show or the person they
 * show it as is deleted: an address among them answers as one that was
 * never made, runs keep no mark of it, and each still open is in Activity
 * as stopped. The caller has decided who may.
 */
export async function endLinks(
  services: Pick<Services, "clock">,
  tx: Executor,
  actor: AuditActor,
  ids: readonly string[],
): Promise<void> {
  if (ids.length === 0) return;
  await tx.execute(sql`
    update query_executions set public_link_id = null, publication_id = null
    where public_link_id = any(${sql.param([...ids])}::uuid[])`);
  const ended = await tx.delete(publicLinks).where(inIds(publicLinks.id, ids)).returning({
    id: publicLinks.id,
    label: publicLinks.label,
    number: publicLinks.number,
    kind: publicLinks.kind,
    target: publicLinks.targetId,
    stoppedAt: publicLinks.stoppedAt,
  });
  await auditAll(
    services,
    tx,
    actor,
    ended.flatMap((row) =>
      row.stoppedAt !== null
        ? []
        : [
            {
              action: "public-link.stop" as const,
              entityType: row.kind,
              entityId: row.target,
              details: { label: row.label, reference: linkReference(row.number), linkId: row.id },
            },
          ],
    ),
  );
}

/**
 * Revocation erases the address, keeps an audit trail and never depends on
 * the target still being readable.
 */
export function stop(services: Services, actor: Manager, id: string, revision: number) {
  return transaction(services.db, async (tx) => {
    await holdAudience(tx);
    await requireLinks(tx, actor.subject, "stop", true);
    const [row] = await tx
      .update(publicLinks)
      .set({ stoppedAt: DB_NOW, sealedToken: null, revision: revision + 1 })
      .where(
        and(
          eq(publicLinks.id, id),
          eq(publicLinks.revision, revision),
          isNull(publicLinks.stoppedAt),
        ),
      )
      .returning({
        label: publicLinks.label,
        number: publicLinks.number,
        kind: publicLinks.kind,
        target: publicLinks.targetId,
      });
    if (!row) throw conflict();
    await audit(services, tx, actor, {
      action: "public-link.stop",
      entityType: row.kind,
      entityId: row.target,
      details: { label: row.label, reference: linkReference(row.number), linkId: id },
    });
    return { ok: true as const };
  });
}
