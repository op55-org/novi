import type { Item } from "@novi/core";
import { desc, eq, inArray, isNotNull } from "drizzle-orm";
import { type AccessChecker, type CollectionNode, contentAllows } from "../access/checker.ts";
import { canSeeData, queryAccess } from "../access/query-access.ts";
import type { Executor } from "../db/database.ts";
import { collections, dashboards, questions, recentViews } from "../db/schema.ts";
import type { Services } from "../services.ts";

/**
 * Items: collections, dashboards, and questions as listings show them, with
 * what the person may do to each. Collection listings, search, recent
 * items, and the trash all build them here, so they judge access alike.
 */

export type ItemType = Item["type"];

export interface CollectionRow {
  id: string;
  parentId: string | null;
  ownerId: string | null;
  name: string;
  description: string | null;
  revision: number;
  archivedAt: Date | null;
  updatedAt: Date;
}

export interface DashboardRow {
  id: string;
  collectionId: string;
  name: string;
  description: string | null;
  revision: number;
  archivedAt: Date | null;
  updatedAt: Date;
}

export type QuestionRow = typeof questions.$inferSelect;

/** Whether a collection or one above it is in the trash. */
export async function inTrash(checker: AccessChecker, collectionId: string): Promise<boolean> {
  const path: CollectionNode[] = await checker.collectionPath(collectionId);
  return path.some((node) => node.archivedAt !== null);
}

/**
 * The items among these rows that the subject may see, each with whether
 * they may edit it. Questions need data access too: `view` on what they
 * read. Order is kept.
 */
export async function visibleItems(
  services: Pick<Services, "db">,
  checker: AccessChecker,
  rows: {
    collections?: CollectionRow[];
    dashboards?: DashboardRow[];
    questions?: QuestionRow[];
  },
): Promise<Item[]> {
  const collectionRows = rows.collections ?? [];
  const dashboardRows = rows.dashboards ?? [];
  const questionRows = rows.questions ?? [];

  const dashboardOfQuestion = new Map<string, string>();
  const ownerDashboards = [
    ...new Set(questionRows.flatMap((row) => (row.dashboardId ? [row.dashboardId] : []))),
  ];
  if (ownerDashboards.length > 0) {
    const owners = await services.db
      .select({ id: dashboards.id, collectionId: dashboards.collectionId })
      .from(dashboards)
      .where(inArray(dashboards.id, ownerDashboards));
    for (const owner of owners) dashboardOfQuestion.set(owner.id, owner.collectionId);
  }
  const placeOf = (row: QuestionRow) =>
    row.collectionId ?? (row.dashboardId ? dashboardOfQuestion.get(row.dashboardId) : undefined);

  const ids = [
    ...collectionRows.map((row) => row.id),
    ...dashboardRows.map((row) => row.collectionId),
    ...questionRows.flatMap((row) => placeOf(row) ?? []),
  ];
  const levels = await checker.collectionLevels(ids);
  const archivedPaths = new Map<string, boolean>();
  const archivedAbove = async (id: string) => {
    let archived = archivedPaths.get(id);
    if (archived === undefined) {
      archived = await inTrash(checker, id);
      archivedPaths.set(id, archived);
    }
    return archived;
  };

  const items: Item[] = [];
  for (const row of collectionRows) {
    const level = levels.get(row.id) ?? "none";
    if (!contentAllows(level, "view")) continue;
    items.push({
      type: "collection",
      id: row.id,
      name: row.name,
      description: row.description,
      collectionId: row.parentId,
      dashboardId: null,
      display: null,
      archived: await archivedAbove(row.id),
      updatedAt: row.updatedAt.toISOString(),
      revision: row.revision,
      canEdit: level === "edit",
    });
  }
  for (const row of dashboardRows) {
    const level = levels.get(row.collectionId) ?? "none";
    if (!contentAllows(level, "view")) continue;
    items.push({
      type: "dashboard",
      id: row.id,
      name: row.name,
      description: row.description,
      collectionId: row.collectionId,
      dashboardId: null,
      display: null,
      archived: row.archivedAt !== null || (await archivedAbove(row.collectionId)),
      updatedAt: row.updatedAt.toISOString(),
      revision: row.revision,
      canEdit: level === "edit",
    });
  }
  for (const row of questionRows) {
    const place = placeOf(row);
    const level = place === undefined ? "none" : (levels.get(place) ?? "none");
    if (!contentAllows(level, "view")) continue;
    if (!canSeeData(await queryAccess(services, checker, row.query))) continue;
    items.push({
      type: "question",
      id: row.id,
      name: row.name,
      description: row.description,
      collectionId: row.collectionId,
      dashboardId: row.dashboardId,
      display: row.visualization.type,
      archived: row.archivedAt !== null || (place !== undefined && (await archivedAbove(place))),
      updatedAt: row.updatedAt.toISOString(),
      revision: row.revision,
      canEdit: level === "edit",
    });
  }
  return items;
}

/** Notes that a person opened something, for their recent items. */
export async function recordView(
  services: Pick<Services, "clock">,
  executor: Executor,
  userId: string,
  type: ItemType,
  id: string,
): Promise<void> {
  const now = services.clock.now();
  await executor
    .insert(recentViews)
    .values({ userId, entityType: type, entityId: id, viewedAt: now })
    .onConflictDoUpdate({
      target: [recentViews.userId, recentViews.entityType, recentViews.entityId],
      set: { viewedAt: now },
    });
}

/** What a person opened recently that they may still see, newest first. */
export async function recentItems(
  services: Pick<Services, "db">,
  checker: AccessChecker,
  userId: string,
): Promise<Item[]> {
  const views = await services.db
    .select()
    .from(recentViews)
    .where(eq(recentViews.userId, userId))
    .orderBy(desc(recentViews.viewedAt))
    .limit(50);
  const idsOf = (type: ItemType) =>
    views.filter((view) => view.entityType === type).map((view) => view.entityId);
  const [collectionRows, dashboardRows, questionRows] = await Promise.all([
    idsOf("collection").length === 0
      ? []
      : services.db
          .select()
          .from(collections)
          .where(inArray(collections.id, idsOf("collection"))),
    idsOf("dashboard").length === 0
      ? []
      : services.db
          .select()
          .from(dashboards)
          .where(inArray(dashboards.id, idsOf("dashboard"))),
    idsOf("question").length === 0
      ? []
      : services.db
          .select()
          .from(questions)
          .where(inArray(questions.id, idsOf("question"))),
  ]);
  const items = await visibleItems(services, checker, {
    collections: collectionRows,
    dashboards: dashboardRows,
    questions: questionRows,
  });
  const byKey = new Map(items.map((item) => [`${item.type}/${item.id}`, item]));
  return views
    .flatMap((view) => byKey.get(`${view.entityType}/${view.entityId}`) ?? [])
    .filter((item) => !item.archived)
    .slice(0, 20);
}

/** Items put in the trash directly that the person may edit (and so restore). */
export async function trashItems(
  services: Pick<Services, "db">,
  checker: AccessChecker,
): Promise<Item[]> {
  const [collectionRows, dashboardRows, questionRows] = await Promise.all([
    services.db.select().from(collections).where(isNotNull(collections.archivedAt)),
    services.db.select().from(dashboards).where(isNotNull(dashboards.archivedAt)),
    services.db.select().from(questions).where(isNotNull(questions.archivedAt)),
  ]);
  const items = await visibleItems(services, checker, {
    collections: collectionRows,
    dashboards: dashboardRows,
    questions: questionRows,
  });
  return items.filter((item) => item.canEdit);
}
