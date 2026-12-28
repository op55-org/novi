import { isDeepStrictEqual } from "node:util";
import type { DataGrant, HistoryTarget } from "@novi/core";
import { eq } from "drizzle-orm";
import { inIds } from "../db/arrays.ts";
import type { Executor } from "../db/database.ts";
import { dashboards, dataSources, questions } from "../db/schema.ts";
import { loadUserSubject, type UserSubject } from "../identity/subject.ts";
import { type AccessChecker, accessFor } from "./checker.ts";

const sourceVersions = {
  id: dataSources.id,
  settingsVersion: dataSources.settingsVersion,
  metadataGeneration: dataSources.metadataGeneration,
  grantsRevision: dataSources.grantsRevision,
};
type Source = Pick<typeof dataSources.$inferSelect, keyof typeof sourceVersions>;

/** Evidence from the actual opening and run scopes, including nested questions and joins.
 * Private to the reading. Never put this in a channel message, receipt or log. */
export class ReportAccess {
  readonly questions = new Map<string, number>();
  dashboard: number | undefined;
  readonly sources = new Map<string, Source>();
  readonly grants = new Map<string, Set<DataGrant>>();
  consistent = true;

  /** Keep the first observation so a later card cannot overwrite a stale decision. */
  question(id: string, revision: number) {
    if (this.questions.has(id) && this.questions.get(id) !== revision) this.consistent = false;
    this.questions.set(id, revision);
  }

  /** A graph includes its own source even when a native query names no tables. */
  requireSources(ids: ReadonlySet<string>) {
    for (const id of ids) if (!this.sources.has(id)) this.consistent = false;
  }

  /** Settings and metadata generations include connection and field visibility changes. */
  async source(
    checker: AccessChecker,
    { id, settingsVersion, metadataGeneration, grantsRevision }: Source,
  ) {
    const version = { id, settingsVersion, metadataGeneration, grantsRevision };
    const before = this.sources.get(id);
    if (before && !isDeepStrictEqual(before, version)) this.consistent = false;
    this.sources.set(id, version);
    if (checker.subject.type !== "user" || checker.subject.isAdmin) return;
    // The database returns the same grants in any order.
    const grants = new Set((await checker.dataGrants(id)).grants);
    if (this.grants.has(id) && !isDeepStrictEqual(this.grants.get(id), grants))
      this.consistent = false;
    this.grants.set(id, grants);
  }
}

/** Under the handoff transaction's snapshot, recheck every place and the inputs to
 * the checker's row and column decisions. Missing evidence always refuses. */
export async function sameReportAccess(
  db: Executor,
  person: UserSubject,
  item: HistoryTarget,
  read: ReportAccess,
) {
  if (
    !read.consistent ||
    (read.questions.size > 0 && read.sources.size === 0) ||
    !isDeepStrictEqual(person, await loadUserSubject(db, person.userId, null))
  )
    return false;
  const checker = accessFor({ db }, person);
  const places = new Set<string>();
  if (item.kind === "dashboard") {
    const [d] = await db
      .select({
        revision: dashboards.revision,
        collectionId: dashboards.collectionId,
        archivedAt: dashboards.archivedAt,
      })
      .from(dashboards)
      .where(eq(dashboards.id, item.id));
    if (!d || d.archivedAt || d.revision !== read.dashboard) return false;
    places.add(d.collectionId);
  } else if (!read.questions.has(item.id)) return false;
  if (read.questions.size) {
    const rows = await db
      .select({
        id: questions.id,
        revision: questions.revision,
        archivedAt: questions.archivedAt,
        collectionId: questions.collectionId,
        dashboardId: questions.dashboardId,
      })
      .from(questions)
      .where(inIds(questions.id, [...read.questions.keys()]));
    if (rows.length !== read.questions.size) return false;
    for (const q of rows) {
      if (q.archivedAt || read.questions.get(q.id) !== q.revision) return false;
      const collection = await checker.questionCollection(q);
      if (!collection) return false;
      places.add(collection);
    }
  }
  for (const [id, level] of await checker.collectionLevels([...places])) {
    if (level === "none" || (await checker.collectionPath(id)).some((n) => n.archivedAt))
      return false;
  }
  if (read.sources.size) {
    const sources = await db
      .select(sourceVersions)
      .from(dataSources)
      .where(inIds(dataSources.id, [...read.sources.keys()]));
    if (sources.length !== read.sources.size) return false;
    for (const source of sources) {
      if (!isDeepStrictEqual(source, read.sources.get(source.id))) return false;
      if (
        !person.isAdmin &&
        !isDeepStrictEqual(
          new Set((await checker.dataGrants(source.id)).grants),
          read.grants.get(source.id),
        )
      )
        return false;
    }
  }
  return true;
}
