import {
  CLOSED_LINK,
  type HistoryTarget,
  isNoviError,
  linkReference,
  NoviError,
  type PublicLink,
  type PublicSettings,
  publicSettingsSchema,
  ROOT_COLLECTION_ID,
} from "@novi/core";
import { and, count as countRows, eq, gt, isNull, or, sql } from "drizzle-orm";
import { dashboardTrash } from "../content/placement.ts";
import { inIds } from "../db/arrays.ts";
import type { Executor } from "../db/database.ts";
import { isUnreadableDocument } from "../db/documents.ts";
import { dashboards, publicLinks, questions, settings } from "../db/schema.ts";
import { addressKey, takeAttempt } from "../identity/rate-limit.ts";
import {
  isAdministrator,
  loadUserSubject,
  loadUserSubjects,
  type Subject,
  systemSubject,
  type UserSubject,
} from "../identity/subject.ts";
import { hashToken } from "../platform/tokens.ts";
import type { Services } from "../services.ts";
import { isTrashed } from "./actions.ts";
import { accessFor, unseen } from "./checker.ts";

/** The policy has one row. An absent or unreadable policy opens nothing. */
export const PUBLIC_SETTINGS_KEY = "public-links";

/** Read afresh for every page and every request for data, including on other servers. */
export async function publicSettings(db: Executor, lock = false): Promise<PublicSettings> {
  const select = db.select().from(settings).where(eq(settings.key, PUBLIC_SETTINGS_KEY));
  const [row] = await (lock ? select.for("share") : select);
  const result = publicSettingsSchema.safeParse(row?.value);
  return result.success ? result.data : { version: 1, revision: 0, enabled: false, origins: [] };
}

/** A visitor, a token and the system itself can never manage publication. */
export function mayManageLinks(
  subject: Subject | null,
  action: "make" | "list" | "publish" | "take-over" | "stop" | "switch" | "frames",
  enabled: boolean,
): boolean {
  return (
    subject?.type === "user" &&
    isAdministrator(subject) &&
    (enabled || action === "switch" || action === "frames")
  );
}

/** Decide a management action before looking up the target or comparing revisions. */
export async function requireLinks(
  db: Executor,
  subject: Subject,
  action: Parameters<typeof mayManageLinks>[1],
  lock = false,
) {
  const policy = await publicSettings(db, lock);
  if (!mayManageLinks(subject, action, policy.enabled))
    throw new NoviError(
      "forbidden",
      "Only an administrator can manage public links while sharing is on.",
    );
  return policy;
}

/** Show the addresses still published from each revision only to link managers. */
export async function publishedVersions(db: Executor, subject: Subject, target: HistoryTarget) {
  const versions = new Map<number, string[]>();
  if (!mayManageLinks(subject, "list", true) || !(await publicSettings(db)).enabled)
    return versions;
  const rows = await db
    .select({ number: publicLinks.number, revision: sql<string>`${publicLinks.copy}->>'revision'` })
    .from(publicLinks)
    .where(
      and(
        eq(publicLinks.kind, target.kind),
        eq(publicLinks.targetId, target.id),
        isNull(publicLinks.stoppedAt),
      ),
    )
    .orderBy(publicLinks.number);
  for (const row of rows) {
    const revision = Number(row.revision);
    const links = versions.get(revision) ?? [];
    links.push(linkReference(row.number));
    versions.set(revision, links);
  }
  return versions;
}

/** A target's current placement, independent of the published layout and queries. */
export async function linkTarget(db: Executor, maker: UserSubject | null, target: HistoryTarget) {
  const read = await placements(db, [target.id]);
  return read(maker, target);
}

// Load each target and owning dashboard once. Keep each publisher's
// access checker private, including when their collection paths coincide.
async function placements(db: Executor, ids: string[]) {
  const saved = await db
    .select({
      id: questions.id,
      name: questions.name,
      revision: questions.revision,
      collectionId: questions.collectionId,
      dashboardId: questions.dashboardId,
      archivedAt: questions.archivedAt,
    })
    .from(questions)
    .where(inIds(questions.id, ids));
  const boards = await db
    .select({
      id: dashboards.id,
      name: dashboards.name,
      revision: dashboards.revision,
      collectionId: dashboards.collectionId,
      archivedAt: dashboards.archivedAt,
    })
    .from(dashboards)
    .where(
      inIds(dashboards.id, [
        ...ids,
        ...saved.flatMap((q) => (q.dashboardId ? [q.dashboardId] : [])),
      ]),
    );
  const byId = new Map(saved.map((q) => [q.id, q]));
  const byBoard = new Map(boards.map((d) => [d.id, d]));
  const checkers = new Map<string, ReturnType<typeof accessFor>>();
  return async (maker: UserSubject | null, target: HistoryTarget) => {
    const question = byId.get(target.id);
    const dashboard = byBoard.get(
      target.kind === "dashboard" ? target.id : (question?.dashboardId ?? target.id),
    );
    const item = target.kind === "dashboard" ? dashboard : question;
    const collectionId = item?.collectionId ?? dashboard?.collectionId;
    // Always walk one collection path, even on a miss. No fallback subject can pass below.
    const key = maker?.userId ?? "";
    const checker = checkers.get(key) ?? accessFor({ db }, maker ?? systemSubject("link lookup"));
    checkers.set(key, checker);
    await checker.collectionPath(collectionId ?? ROOT_COLLECTION_ID);
    if (
      !maker ||
      !item ||
      !collectionId ||
      !mayManageLinks(maker, "make", true) ||
      (await checker.collectionLevel(collectionId)) === "none"
    )
      return null;
    const trash = await dashboardTrash(checker, {
      collectionId,
      archivedAt: item.archivedAt ?? dashboard?.archivedAt ?? null,
    });
    return { name: item.name, revision: item.revision, trash: isTrashed(trash) };
  };
}

/** Decide all the addresses in a list against the same people and placements. */
export async function linkStates(db: Executor, rows: Facts[]) {
  const states = new Map<string, Awaited<ReturnType<typeof linkState>>>();
  if (!rows.length) return states;
  const makers = await loadUserSubjects(db, [...new Set(rows.map((r) => r.makerId))]);
  const read = await placements(db, [...new Set(rows.map((r) => r.targetId))]);
  for (const row of rows) {
    const maker = makers.get(row.makerId) ?? null;
    const current = await read(maker, { kind: row.kind, id: row.targetId });
    states.set(row.id, decide(row, maker, current));
  }
  return states;
}

/** A publisher needs the current thing, out of the trash. */
export async function publishable(db: Executor, maker: UserSubject, target: HistoryTarget) {
  const current = await linkTarget(db, maker, target);
  if (!current) throw unseen(target.kind);
  if (current.trash)
    throw new NoviError("conflict", "Restore this item from the trash before sharing it.");
  return current;
}

/** The public page changes day on the clock shared by every server. */
export const today = sql<string>`to_char(now() at time zone 'UTC','YYYY-MM-DD')`;

/** Addresses an administrator must review before they can serve any visits. */
export async function warnClosedLinks({ db, logger }: Services) {
  const [row] = await db
    .select({ count: countRows() })
    .from(publicLinks)
    .where(
      and(
        isNull(publicLinks.stoppedAt),
        or(isNull(publicLinks.ends), gt(publicLinks.ends, today)),
        sql`${publicLinks.copy}->>'version'='1'`,
      ),
    );
  if (row?.count)
    logger.warn(
      "Some public links have no confirmed columns. Review and publish them again in Admin.",
      { count: row.count },
    );
}

/** Link facts for a decision. Never read a large document for an address that does not work. */
export const linkFacts = {
  id: publicLinks.id,
  publicationId: publicLinks.publicationId,
  kind: publicLinks.kind,
  targetId: publicLinks.targetId,
  makerId: publicLinks.makerId,
  ends: publicLinks.ends,
  stoppedAt: publicLinks.stoppedAt,
  lastUsed: publicLinks.lastUsed,
  today,
};
type Facts = Pick<typeof publicLinks.$inferSelect, Exclude<keyof typeof linkFacts, "today">> & {
  today: string;
};

/** Settings, maker, and content are judged as they stand now, including for the administrator's list. */
export async function linkState(db: Executor, row: Facts | undefined) {
  const maker = await loadUserSubject(db, row?.makerId ?? ROOT_COLLECTION_ID, null);
  const current = await linkTarget(db, maker, {
    kind: row?.kind ?? "dashboard",
    id: row?.targetId ?? ROOT_COLLECTION_ID,
  });
  return decide(row, maker, current);
}

function decide(
  row: Facts | undefined,
  maker: UserSubject | null,
  current: Awaited<ReturnType<typeof linkTarget>>,
) {
  let state: PublicLink["state"] = "works";
  if (!row) state = "unavailable";
  else if (row.stoppedAt) state = "stopped";
  else if (row.ends && row.ends <= row.today) state = "ended";
  else if (!maker) state = "deactivated";
  else if (!mayManageLinks(maker, "make", true)) state = "demoted";
  else if (!current) state = "unavailable";
  else if (current.trash) state = "trash";
  return { maker, current, state };
}

/** Per minute, shared in the installation's database. */
export const VISITOR_LIMITS = { miss: 30, address: 180, link: 1800 };

async function count(services: Services, kind: keyof typeof VISITOR_LIMITS, key: string) {
  try {
    return await takeAttempt(
      services,
      { name: `public-${kind}`, max: VISITOR_LIMITS[kind], windowMs: 60000 },
      key,
    );
  } catch (error) {
    if (!isNoviError(error) || error.code !== "rate-limited") throw error;
    const seconds = Number(error.details?.retryAfterSeconds ?? 60);
    throw new NoviError(
      "rate-limited",
      `Busy. Try again in ${seconds} second${seconds === 1 ? "" : "s"}.`,
      { details: { retryAfterSeconds: seconds } },
    );
  }
}

/** Check the bearer without holding a published copy while the visitor sends a body. */
export async function checkPublicLink(services: Services, token: string, address: string | null) {
  const { db } = services;
  const ip = addressKey(address);
  const digest = hashToken(token);
  const policy = await publicSettings(db);
  const [row] = await db
    .select({ ...linkFacts, lifetime: publicLinks.lifetime })
    .from(publicLinks)
    .where(eq(publicLinks.digest, digest));
  const { maker, state } = await linkState(db, row);
  const refuse = async (): Promise<never> => {
    await count(services, "miss", ip);
    throw new NoviError("not-found", CLOSED_LINK);
  };
  if (!row || !maker || !policy.enabled || state !== "works") return refuse();
  return { row, maker, ip, refuse };
}

/** The sole way a visitor becomes a subject. Check access as it stands when the body is complete. */
export async function openPublicLink(services: Services, token: string, address: string | null) {
  const { db } = services;
  const { row, maker, ip, refuse } = await checkPublicLink(services, token, address);
  const attempt = await count(services, "address", JSON.stringify([row.id, ip]));
  try {
    await count(services, "link", row.id);
  } catch (error) {
    await attempt.giveBack();
    throw error;
  }
  const [found] = await db
    .select({ copy: publicLinks.copy })
    .from(publicLinks)
    .where(
      and(
        eq(publicLinks.id, row.id),
        eq(publicLinks.publicationId, row.publicationId),
        isNull(publicLinks.stoppedAt),
      ),
    )
    .catch((e: unknown) => {
      if (isUnreadableDocument(e)) return [];
      throw e;
    });
  if (
    found?.copy.version !== 2 ||
    found.copy.target.id !== row.targetId ||
    found.copy.target.kind !== row.kind
  )
    return refuse();
  if (row.lastUsed !== row.today)
    await db
      .update(publicLinks)
      .set({ lastUsed: today })
      .where(
        and(
          eq(publicLinks.id, row.id),
          or(isNull(publicLinks.lastUsed), sql`${publicLinks.lastUsed}<${today}`),
        ),
      );
  const { copy } = found;
  const subject: UserSubject = {
    ...maker,
    link: {
      id: row.id,
      publicationId: row.publicationId,
      lifetime: row.lifetime,
      sources: new Set([
        ...copy.questions.map((q) => q.snapshot.query.datasourceId),
        ...copy.tables.map((t) => t.datasourceId),
      ]),
      tables: new Set(copy.tables.map((t) => t.id)),
      nativeSources: new Set(copy.nativeSources),
    },
  };
  return { subject, copy, publicationId: row.publicationId };
}
