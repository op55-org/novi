import type { Item } from "@novi/core";
import { desc, eq, inArray, isNotNull } from "drizzle-orm";
import { actionsOf, type ContentFacts, isTrashed } from "../access/actions.ts";
import { type AccessChecker, contentAllows } from "../access/checker.ts";
import { canSeeData, queryAccess } from "../access/query-access.ts";
import type { Executor } from "../db/database.ts";
import { collections, dashboards, questions, recentViews } from "../db/schema.ts";
import type { Services } from "../services.ts";
import { collectionFacts, dashboardFacts, ownerDashboards, questionFacts } from "./placement.ts";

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

/** The rows a listing judges, by kind. */
export interface ListedRows {
  collections?: CollectionRow[];
  dashboards?: DashboardRow[];
  questions?: QuestionRow[];
}

/**
 * The items among these rows that the subject may see, each with what they
 * may do to it. Questions need data access too: `view` on what they read.
 * Order is kept.
 */
export async function visibleItems(
  services: Pick<Services, "db">,
  checker: AccessChecker,
  rows: ListedRows,
): Promise<Item[]> {
  return (await visibleEntries(services, checker, rows)).map((entry) => entry.item);
}

/** Each visible item with the facts its actions were decided on. */
async function visibleEntries(
  services: Pick<Services, "db">,
  checker: AccessChecker,
  rows: ListedRows,
): Promise<{ item: Item; facts: ContentFacts }[]> {
  const collectionRows = rows.collections ?? [];
  const dashboardRows = rows.dashboards ?? [];
  const questionRows = rows.questions ?? [];

  const owners = await ownerDashboards(services.db, questionRows);
  const placeOf = (row: QuestionRow) =>
    row.collectionId ?? (row.dashboardId ? owners.get(row.dashboardId)?.collectionId : undefined);
  // One read of every path and grant these need; each item's facts are then read from memory.
  await checker.collectionLevels([
    ...collectionRows.map((row) => row.id),
    ...dashboardRows.map((row) => row.collectionId),
    ...questionRows.flatMap((row) => placeOf(row) ?? []),
  ]);

  const items: { item: Item; facts: ContentFacts }[] = [];
  for (const row of collectionRows) {
    const facts = await collectionFacts(checker, row.id);
    if (!contentAllows(facts.level, "view")) continue;
    items.push({
      facts,
      item: {
        type: "collection",
        id: row.id,
        name: row.name,
        description: row.description,
        collectionId: row.parentId,
        dashboardId: null,
        display: null,
        archived: isTrashed(facts.trash),
        updatedAt: row.updatedAt.toISOString(),
        revision: row.revision,
        actions: actionsOf(facts),
      },
    });
  }
  for (const row of dashboardRows) {
    const facts = await dashboardFacts(checker, row);
    if (!contentAllows(facts.level, "view")) continue;
    items.push({
      facts,
      item: {
        type: "dashboard",
        id: row.id,
        name: row.name,
        description: row.description,
        collectionId: row.collectionId,
        dashboardId: null,
        display: null,
        archived: isTrashed(facts.trash),
        updatedAt: row.updatedAt.toISOString(),
        revision: row.revision,
        actions: actionsOf(facts),
      },
    });
  }
  for (const row of questionRows) {
    const owner = row.dashboardId ? owners.get(row.dashboardId) : null;
    const facts = await questionFacts(checker, row, owner);
    if (!contentAllows(facts.level, "view")) continue;
    if (!canSeeData(await queryAccess(services, checker, row.query))) continue;
    items.push({
      facts,
      item: {
        type: "question",
        id: row.id,
        name: row.name,
        description: row.description,
        collectionId: row.collectionId,
        dashboardId: row.dashboardId,
        display: row.visualization.type,
        archived: isTrashed(facts.trash),
        updatedAt: row.updatedAt.toISOString(),
        revision: row.revision,
        actions: actionsOf(facts),
      },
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

/**
 * Items put in the trash directly that the person may edit: those they may
 * restore now, and those they may once what holds them is restored
 * (`actions.restore` tells them apart).
 */
export async function trashItems(
  services: Pick<Services, "db">,
  checker: AccessChecker,
): Promise<Item[]> {
  const [collectionRows, dashboardRows, questionRows] = await Promise.all([
    services.db.select().from(collections).where(isNotNull(collections.archivedAt)),
    services.db.select().from(dashboards).where(isNotNull(dashboards.archivedAt)),
    services.db.select().from(questions).where(isNotNull(questions.archivedAt)),
  ]);
  const entries = await visibleEntries(services, checker, {
    collections: collectionRows,
    dashboards: dashboardRows,
    questions: questionRows,
  });
  // What the person may restore now, and what they may once what holds it is restored.
  return entries.filter((entry) => entry.facts.level === "edit").map((entry) => entry.item);
}
