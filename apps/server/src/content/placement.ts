import { ROOT_COLLECTION_ID } from "@novi/core";
import { eq } from "drizzle-orm";
import type { ContentFacts, TrashState } from "../access/actions.ts";
import { type AccessChecker, unseen } from "../access/checker.ts";
import { inIds } from "../db/arrays.ts";
import type { Executor } from "../db/database.ts";
import { dashboards } from "../db/schema.ts";

/**
 * Where a collection, dashboard, or question is, and whether it is in the
 * trash, decided in this one place: something is in the trash when it was
 * put there, or when a collection it is in, or the dashboard it belongs
 * to, is. Listings, search, recent items, pages, runs, and changes all ask
 * here, and the facts gathered here are what the access module decides
 * actions on (`access/actions.ts`).
 */

/** What decides where a question is: its own collection, or its dashboard. */
export interface QuestionPlaceRow {
  collectionId: string | null;
  dashboardId: string | null;
  archivedAt: Date | null;
}

/** The dashboard a question belongs to, as placement needs it. */
export interface OwnerDashboard {
  collectionId: string;
  archivedAt: Date | null;
}

/** Whether any collection on a path, from `from` on, is in the trash. */
async function trashedFrom(checker: AccessChecker, collectionId: string): Promise<boolean> {
  return (await checker.collectionPath(collectionId)).some((node) => node.archivedAt !== null);
}

/** Whether a collection, or one it is in, is in the trash. */
export async function collectionTrash(
  checker: AccessChecker,
  collectionId: string,
): Promise<TrashState> {
  const [node, ...above] = await checker.collectionPath(collectionId);
  return {
    self: node !== undefined && node.archivedAt !== null,
    above: above.some((step) => step.archivedAt !== null),
  };
}

/** Whether a dashboard, or a collection it is in, is in the trash. */
export async function dashboardTrash(
  checker: AccessChecker,
  row: { collectionId: string; archivedAt: Date | null },
): Promise<TrashState> {
  return { self: row.archivedAt !== null, above: await trashedFrom(checker, row.collectionId) };
}

/**
 * Whether a question, its dashboard, or a collection it is in is in the
 * trash. A question whose dashboard is not found counts as in the trash.
 */
export async function questionTrash(
  checker: AccessChecker,
  row: QuestionPlaceRow,
  owner: OwnerDashboard | null | undefined,
): Promise<TrashState> {
  const self = row.archivedAt !== null;
  if (row.dashboardId !== null) {
    if (!owner) return { self, above: true };
    return {
      self,
      above: owner.archivedAt !== null || (await trashedFrom(checker, owner.collectionId)),
    };
  }
  return {
    self,
    above: row.collectionId !== null && (await trashedFrom(checker, row.collectionId)),
  };
}

/** The dashboards these questions belong to, by id, as `executor` sees them. */
export async function ownerDashboards(
  executor: Executor,
  rows: readonly Pick<QuestionPlaceRow, "dashboardId">[],
  lock = false,
): Promise<Map<string, OwnerDashboard>> {
  const ids = [...new Set(rows.flatMap((row) => (row.dashboardId ? [row.dashboardId] : [])))];
  const owners = new Map<string, OwnerDashboard>();
  if (ids.length === 0) return owners;
  const select = executor
    .select({
      id: dashboards.id,
      collectionId: dashboards.collectionId,
      archivedAt: dashboards.archivedAt,
    })
    .from(dashboards)
    .where(ids.length === 1 ? eq(dashboards.id, ids[0] ?? "") : inIds(dashboards.id, ids));
  // A change to a question holds its dashboard's place still until it commits.
  for (const owner of lock ? await select.for("share") : await select) owners.set(owner.id, owner);
  return owners;
}

/** The facts that decide what the subject may do to a collection; refuses one that does not exist. */
export async function collectionFacts(
  checker: AccessChecker,
  collectionId: string,
): Promise<ContentFacts & { kind: "collection" }> {
  const path = await checker.collectionPath(collectionId);
  const node = path[0];
  if (!node) throw unseen("collection");
  return {
    kind: "collection",
    level: await checker.collectionLevel(collectionId),
    parentLevel: node.parentId === null ? null : await checker.collectionLevel(node.parentId),
    top: node.id === ROOT_COLLECTION_ID ? "root" : node.parentId === null ? "personal" : null,
    administrator: checker.isAdmin,
    holdsBelowEdit: await checker.holdsBelowEdit(collectionId),
    trash: await collectionTrash(checker, collectionId),
  };
}

/** The facts that decide what the subject may do to a dashboard. */
export async function dashboardFacts(
  checker: AccessChecker,
  row: { collectionId: string; archivedAt: Date | null },
): Promise<ContentFacts & { kind: "dashboard" }> {
  return {
    kind: "dashboard",
    level: await checker.collectionLevel(row.collectionId),
    trash: await dashboardTrash(checker, row),
  };
}

/** The facts that decide what the subject may do to a question. */
export async function questionFacts(
  checker: AccessChecker,
  row: QuestionPlaceRow,
  owner: OwnerDashboard | null | undefined,
): Promise<ContentFacts & { kind: "question" }> {
  const collectionId = row.collectionId ?? owner?.collectionId ?? null;
  return {
    kind: "question",
    level: collectionId === null ? "none" : await checker.collectionLevel(collectionId),
    owned: row.dashboardId !== null,
    trash: await questionTrash(checker, row, owner),
  };
}

/** Why a question in the trash is not shown, for someone who may see it. */
export function trashWords(trash: TrashState, owned: boolean): string {
  if (trash.self) return "This question is in the trash.";
  return owned
    ? "The dashboard this question belongs to is in the trash."
    : "The collection this question is in is in the trash.";
}
