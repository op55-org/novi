import { type Item, type OpenedItem, type Query, querySchema, type TrashedItem } from "@novi/core";
import { and, eq, inArray, isNotNull, isNull, notInArray, type SQL, sql } from "drizzle-orm";
import { actionsOf, type ContentFacts, isTrashed } from "../access/actions.ts";
import { type AccessChecker, contentAllows } from "../access/checker.ts";
import { canSeeData, queryAccess } from "../access/query-access.ts";
import { collectionAllows, queryReadable, questionDataAllows } from "../access/statements.ts";
import { onSteadyAccess } from "../access/steady.ts";
import { inIds } from "../db/arrays.ts";
import type { Executor } from "../db/database.ts";
import {
  type Beside,
  type CandidateSource,
  cursorSeal,
  judgedPart,
  type KeyPart,
  type Part,
  readKeyed,
} from "../db/pages.ts";
import { byBytes, collections, dashboards, questions, recentViews } from "../db/schema.ts";
import { scopeFor } from "../pipeline/scope.ts";
import { givingWay } from "../services/give-way.ts";
import type { Services } from "../services.ts";
import {
  collectionFacts,
  collectionPlace,
  dashboardFacts,
  ownerDashboards,
  questionFacts,
} from "./placement.ts";
import { noteLeftOut } from "./unreadable.ts";

/**
 * Items: collections, dashboards, and questions as listings show them, with
 * what the person may do to each. Collection listings, search, recent
 * items, and the trash all build them here, so they judge access alike.
 */

export type ItemType = Item["type"];

/** Where each kind comes in a list that is in order of kind. */
export const KIND_RANK = { collection: 0, dashboard: 1, question: 2 } as const;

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

/**
 * A question as a listing reads it: what it shows, where it is, and the
 * query its access is judged on; not its drawing's settings or its columns.
 */
export interface ListedQuestionRow {
  id: string;
  collectionId: string | null;
  dashboardId: string | null;
  name: string;
  description: string | null;
  /** Its visualization's type. */
  display: string;
  /** Its query as stored: checked before it is judged. */
  query: unknown;
  revision: number;
  archivedAt: Date | null;
  updatedAt: Date;
}

/** The columns a listing reads of each kind, never a dashboard's or a question's documents but a question's query. */
export const listedColumns = {
  collection: {
    id: collections.id,
    parentId: collections.parentId,
    ownerId: collections.ownerId,
    name: collections.name,
    description: collections.description,
    revision: collections.revision,
    archivedAt: collections.archivedAt,
    updatedAt: collections.updatedAt,
  },
  dashboard: {
    id: dashboards.id,
    collectionId: dashboards.collectionId,
    name: dashboards.name,
    description: dashboards.description,
    revision: dashboards.revision,
    archivedAt: dashboards.archivedAt,
    updatedAt: dashboards.updatedAt,
  },
  question: {
    id: questions.id,
    collectionId: questions.collectionId,
    dashboardId: questions.dashboardId,
    name: questions.name,
    description: questions.description,
    display: sql<string>`${questions.visualization}->>'type'`,
    // Read as it is stored and checked per row, so one this version cannot read is left out alone.
    query: sql<unknown>`${questions.query}`,
    revision: questions.revision,
    archivedAt: questions.archivedAt,
    updatedAt: questions.updatedAt,
  },
} as const;

/** The rows a listing judges, by kind. */
export interface ListedRows {
  collections?: CollectionRow[];
  dashboards?: DashboardRow[];
  questions?: ListedQuestionRow[];
}

/** A row of any kind, for a listing that mixes them. */
export type ListedRow =
  | { type: "collection"; row: CollectionRow }
  | { type: "dashboard"; row: DashboardRow }
  | { type: "question"; row: ListedQuestionRow };

/**
 * The items among these rows that the subject may see, each with what they
 * may do to it. Questions need data access too: `view` on what they read.
 * Order is kept.
 */
export async function visibleItems(
  services: Pick<Services, "db" | "logger">,
  checker: AccessChecker,
  rows: ListedRows,
): Promise<Item[]> {
  return (await visibleEntries(services, checker, rows)).map((entry) => entry.item);
}

/** An item with the facts its actions were decided on. */
interface Entry {
  item: Item;
  facts: ContentFacts;
}

/** A row as listings show it: what every kind has, and of its kind's `own`, where it is and its drawing. */
function entryOf(
  type: ItemType,
  row: Pick<DashboardRow, "id" | "name" | "description" | "revision" | "updatedAt">,
  facts: ContentFacts,
  own: Pick<Item, "collectionId" | "dashboardId" | "place" | "display">,
): Entry {
  return {
    facts,
    item: {
      type,
      id: row.id,
      name: row.name,
      description: row.description,
      ...own,
      archived: isTrashed(facts.trash),
      updatedAt: row.updatedAt.toISOString(),
      revision: row.revision,
      actions: actionsOf(facts),
    },
  };
}

/** Each item the subject may see. */
async function visibleEntries(
  services: Pick<Services, "db" | "logger">,
  checker: AccessChecker,
  rows: ListedRows,
): Promise<Entry[]> {
  const collectionRows = rows.collections ?? [];
  const dashboardRows = rows.dashboards ?? [];
  const questionRows = rows.questions ?? [];

  const owners = await ownerDashboards(services.db, questionRows);
  const placeOf = (row: ListedQuestionRow) =>
    row.collectionId ?? (row.dashboardId ? owners.get(row.dashboardId)?.collectionId : undefined);
  // One read of every path and grant these need; each item's facts are then read from memory.
  await checker.collectionLevels([
    ...collectionRows.map((row) => row.id),
    ...dashboardRows.map((row) => row.collectionId),
    ...questionRows.flatMap((row) => placeOf(row) ?? []),
  ]);

  const entries: Entry[] = [];
  for (const row of collectionRows) {
    const facts = await collectionFacts(checker, row.id);
    if (!contentAllows(facts.level, "view")) continue;
    entries.push(
      entryOf("collection", row, facts, {
        collectionId: row.parentId,
        dashboardId: null,
        place: row.parentId === null ? null : await collectionPlace(checker, row.parentId),
        display: null,
      }),
    );
  }
  for (const row of dashboardRows) {
    const facts = await dashboardFacts(checker, row);
    if (!contentAllows(facts.level, "view")) continue;
    entries.push(
      entryOf("dashboard", row, facts, {
        collectionId: row.collectionId,
        dashboardId: null,
        place: await collectionPlace(checker, row.collectionId),
        display: null,
      }),
    );
  }
  const placed: { row: ListedQuestionRow; facts: ContentFacts; query: Query }[] = [];
  for (const row of questionRows) {
    const owner = row.dashboardId ? owners.get(row.dashboardId) : null;
    const facts = await questionFacts(checker, row, owner);
    if (!contentAllows(facts.level, "view")) continue;
    const query = querySchema.safeParse(row.query);
    if (!query.success) {
      noteLeftOut(services.logger, "question", row.id);
      continue;
    }
    placed.push({ row, facts, query: query.data });
  }
  // Administrators' access reads no table (`queryAccess`).
  if (!checker.isAdmin) {
    await scopeFor(services, checker).loadTablesOf(placed.map((each) => each.query));
  }
  const giveWay = givingWay();
  for (const { row, facts, query } of placed) {
    // With all they read at hand, hardly any of it waits for the database.
    await giveWay();
    if (!canSeeData(await queryAccess(services, checker, query))) continue;
    const { collectionId, dashboardId, display } = row;
    const owner = owners.get(dashboardId ?? "");
    const place =
      collectionId !== null
        ? await collectionPlace(checker, collectionId)
        : dashboardId !== null && owner
          ? { type: "dashboard" as const, id: dashboardId, name: owner.name }
          : null;
    entries.push(entryOf("question", row, facts, { collectionId, dashboardId, place, display }));
  }
  return entries;
}

/**
 * What a listing shows of each row, in order: its item when the subject
 * may see it and `keep` lets it through, else null.
 */
export async function judgeRows(
  services: Pick<Services, "db" | "logger">,
  checker: AccessChecker,
  rows: readonly ListedRow[],
  keep: (entry: Entry) => boolean = () => true,
): Promise<(Item | null)[]> {
  const of = <T extends ListedRow["type"]>(type: T) =>
    rows.flatMap((each) => (each.type === type ? [each.row] : [])) as Extract<
      ListedRow,
      { type: T }
    >["row"][];
  const entries = await visibleEntries(services, checker, {
    collections: of("collection"),
    dashboards: of("dashboard"),
    questions: of("question"),
  });
  const shown = new Map(
    entries.filter(keep).map((entry) => [`${entry.item.type}/${entry.item.id}`, entry.item]),
  );
  return rows.map((each) => shown.get(`${each.type}/${each.row.id}`) ?? null);
}

/**
 * A source of listed rows of one kind from its table: `where` chooses
 * them, `parts(table)` is the list's key on that table.
 */
export function listedSource(
  services: Pick<Services, "db">,
  type: ListedRow["type"],
  where: SQL | undefined,
  parts: readonly KeyPart[],
  beside?: Beside,
): CandidateSource<ListedRow> {
  return async (cursor, limit) => {
    const table =
      type === "collection" ? collections : type === "dashboard" ? dashboards : questions;
    const read = await readKeyed(
      services.db,
      table,
      listedColumns[type],
      parts,
      where,
      cursor,
      limit,
      beside,
    );
    return read.map(({ row, key }) => ({ row: { type, row } as ListedRow, key }));
  };
}

/**
 * The condition, decided in a list's statement, that a row of a kind is
 * something the subject has `need` on where it is: a collection itself, or
 * the collection a dashboard or question is in. With `untrashed`, nothing
 * above it is in the trash either (`trashed` is every collection put there).
 */
export async function placeAllows(
  checker: AccessChecker,
  type: ListedRow["type"],
  need: "view" | "edit",
  untrashed?: { trashed: readonly string[] },
): Promise<SQL> {
  const reach = await checker.contentReach(need);
  const clear = (path: SQL) =>
    untrashed === undefined || untrashed.trashed.length === 0
      ? sql`true`
      : sql`not exists (select 1 from unnest(${path}) as p(id)
          where p.id = any(${sql.param([...untrashed.trashed])}::uuid[]))`;
  if (type === "collection") {
    const path = sql`${collections.path}`;
    return sql`(${collectionAllows(reach, { path, personalOwnerId: sql`${collections.personalOwnerId}` })} and ${clear(path)})`;
  }
  const table = type === "dashboard" ? dashboards : questions;
  return sql`exists (select 1 from ${collections} c where c.id = ${table.collectionId}
    and ${collectionAllows(reach, { path: sql`c.path`, personalOwnerId: sql`c.personal_owner_id` })}
    and ${clear(sql`c.path`)})`;
}

/**
 * The condition, decided in a list's statement, that this release can read
 * a question's query and the subject has `need` on what it reads, as far
 * as its row tells (`access/statements.ts`, `queryReadable` and
 * `questionDataAllows`).
 */
export async function readsAllow(checker: AccessChecker, need: "view" | "query"): Promise<SQL> {
  const allows = questionDataAllows(
    await checker.dataReach(need),
    await checker.questionsBuiltOnUnread(need),
    checker.person,
    {
      id: sql`${questions.id}`,
      datasourceId: sql`${questions.datasourceId}`,
      queryType: sql`${questions.queryType}`,
      readTables: sql`${questions.readTables}`,
      readsBasis: sql`${questions.readsBasis}`,
      builtOn: sql`${questions.builtOn}`,
      depth: sql`${questions.depth}`,
      createdBy: sql`${questions.createdBy}`,
      collectionId: sql`${questions.collectionId}`,
    },
  );
  return sql`(${queryReadable(sql`${questions.query}`)} and ${allows})`;
}

/** Every collection put in the trash, for a list that leaves out what is in one. */
export async function trashedCollections(executor: Executor): Promise<string[]> {
  const rows = await executor
    .select({ id: collections.id })
    .from(collections)
    .where(isNotNull(collections.archivedAt));
  return rows.map((row) => row.id);
}

/**
 * Rows of a kind that are in the shared tree or in the reader's own
 * personal tree: other people's personal collections, and what is in
 * them, are never a list's candidates (an administrator opens one by going
 * to it). A question that belongs to a dashboard is in no collection, and
 * is never listed apart from its dashboard.
 */
export function inReadersTrees(
  type: ListedRow["type"],
  reader: { type: "user"; userId: string } | { type: "system" },
): SQL {
  const me = reader.type === "user" ? reader.userId : null;
  const mine = (owner: SQL) => sql`(${owner} is null or ${owner} = ${me}::uuid)`;
  if (type === "collection") return mine(sql`${collections.personalOwnerId}`);
  const table = type === "dashboard" ? dashboards : questions;
  return sql`exists (select 1 from ${collections} c
    where c.id = ${table.collectionId} and ${mine(sql`c.personal_owner_id`)})`;
}

/**
 * The condition that a dashboard or a question is in a shared collection:
 * in no one's personal tree, so that others can open it where it is.
 */
export function inSharedTree(type: "dashboard" | "question"): SQL {
  const table = type === "dashboard" ? dashboards : questions;
  return sql`exists (select 1 from ${collections} c
    where c.id = ${table.collectionId} and c.personal_owner_id is null)`;
}

/**
 * Notes that a person opened a dashboard or a question, for their recent
 * items: only while it is there, held against being deleted for good as it
 * is written.
 */
export async function recordView(
  services: Pick<Services, "clock">,
  executor: Executor,
  userId: string,
  type: "dashboard" | "question",
  id: string,
): Promise<void> {
  const now = services.clock.now();
  const table = type === "dashboard" ? dashboards : questions;
  await executor.execute(sql`
    insert into recent_views (user_id, entity_type, entity_id, viewed_at)
    select ${userId}::uuid, ${type}, id, ${now}::timestamptz from ${table}
    where id = ${id}::uuid for key share
    on conflict (user_id, entity_type, entity_id) do update set viewed_at = excluded.viewed_at`);
}

/**
 * The dashboards and questions (or those of one kind) a person opened
 * recently that they may still see, newest first, each with when. Their
 * openings are read in parts, as far back as it takes to find `limit`:
 * what is gone, in the trash, or no longer theirs to see hides nothing
 * opened before it.
 */
export async function openedItems(
  services: Pick<Services, "db" | "secrets" | "logger">,
  checker: AccessChecker,
  userId: string,
  input: {
    type?: "dashboard" | "question" | undefined;
    /** The ids of what to leave out: what the page already shows. */
    except?: readonly string[];
    limit: number;
  },
): Promise<OpenedItem[]> {
  type View = Pick<typeof recentViews.$inferSelect, "entityType" | "entityId" | "viewedAt">;
  const parts: KeyPart[] = [
    { expr: sql`${recentViews.viewedAt}`, kind: "instant", direction: "desc" },
    { expr: byBytes(recentViews.entityType), kind: "text", direction: "desc" },
    { expr: sql`${recentViews.entityId}`, kind: "text", direction: "desc" },
  ];
  const where = and(
    eq(recentViews.userId, userId),
    inArray(recentViews.entityType, input.type ? [input.type] : ["dashboard", "question"]),
    input.except?.length ? notInArray(recentViews.entityId, [...input.except]) : undefined,
  );
  const { items } = await judgedPart<View, OpenedItem>({
    parts,
    sources: [
      (cursor, limit) =>
        readKeyed<View>(
          services.db,
          recentViews,
          {
            entityType: recentViews.entityType,
            entityId: recentViews.entityId,
            viewedAt: recentViews.viewedAt,
          },
          parts,
          where,
          cursor,
          limit,
        ),
    ],
    cursor: undefined,
    limit: input.limit,
    judge: async (views) => {
      const byKey = await openedNow(services, checker, views);
      return views.map((view) => {
        const item = byKey.get(`${view.entityType}/${view.entityId}`);
        return item && !item.archived ? { ...item, openedAt: view.viewedAt.toISOString() } : null;
      });
    },
    seal: cursorSeal(services.secrets, checker.subject, `opened:${input.type ?? ""}`),
  });
  return items;
}

/** What was opened, as it is now, by kind and id: what of it the person may see. */
async function openedNow(
  services: Pick<Services, "db" | "logger">,
  checker: AccessChecker,
  views: readonly { entityType: ItemType; entityId: string }[],
): Promise<Map<string, Item>> {
  const idsOf = (type: ItemType) =>
    views.filter((view) => view.entityType === type).map((view) => view.entityId);
  const [dashboardRows, questionRows] = await Promise.all([
    idsOf("dashboard").length === 0
      ? []
      : services.db
          .select(listedColumns.dashboard)
          .from(dashboards)
          .where(inIds(dashboards.id, idsOf("dashboard"))),
    idsOf("question").length === 0
      ? []
      : services.db
          .select(listedColumns.question)
          .from(questions)
          .where(and(inIds(questions.id, idsOf("question")), isNull(questions.dashboardId))),
  ]);
  const items = await visibleItems(services, checker, {
    dashboards: dashboardRows,
    questions: questionRows,
  });
  return new Map(items.map((item) => [`${item.type}/${item.id}`, item]));
}

/** What a picker leads with: what the person opened recently (`openedItems`), on access that stands. */
export const recentItems = (
  services: Pick<Services, "db" | "secrets" | "logger">,
  checker: AccessChecker,
  userId: string,
  input: { type?: "dashboard" | "question" | undefined; limit: number },
): Promise<OpenedItem[]> =>
  onSteadyAccess(checker, () => openedItems(services, checker, userId, input));

/**
 * Items put in the trash directly that the person may edit, the most
 * recently trashed first, a part at a time: those they may restore now,
 * and those they may once what holds them is restored (`actions.restore`
 * tells them apart).
 */
export const trashItems = (
  services: Pick<Services, "db" | "secrets" | "logger">,
  checker: AccessChecker,
  page: { cursor?: string | undefined; limit?: number | undefined },
): Promise<Part<TrashedItem>> =>
  onSteadyAccess(checker, () => trashItemsOnce(services, checker, page));

async function trashItemsOnce(
  services: Pick<Services, "db" | "secrets" | "logger">,
  checker: AccessChecker,
  page: { cursor?: string | undefined; limit?: number | undefined },
): Promise<Part<TrashedItem>> {
  // Served by each table's index on (archived_at, id), read backwards.
  const partsOf = (table: typeof collections | typeof dashboards | typeof questions): KeyPart[] => [
    { expr: sql`${table.archivedAt}`, kind: "instant", direction: "desc" },
    { expr: sql`${table.id}`, kind: "text", direction: "desc" },
  ];
  // Only what the person may edit is read: an empty trash is answered at once.
  const reads = await readsAllow(checker, "view");
  const sources = [];
  for (const type of ["collection", "dashboard", "question"] as const) {
    const table =
      type === "collection" ? collections : type === "dashboard" ? dashboards : questions;
    sources.push(
      listedSource(
        services,
        type,
        and(
          isNotNull(table.archivedAt),
          inReadersTrees(type, checker.subject),
          await placeAllows(checker, type, "edit"),
          type === "question" ? reads : undefined,
        ),
        partsOf(table),
      ),
    );
  }
  return judgedPart({
    parts: partsOf(collections),
    sources,
    cursor: page.cursor,
    limit: page.limit ?? DEFAULT_PART,
    // What the person may restore now, and what they may once what holds it is restored.
    judge: async (rows) => {
      const items = await judgeRows(
        services,
        checker,
        rows,
        (entry) => entry.facts.level === "edit",
      );
      return items.map((item, at) => {
        const archivedAt = rows[at]?.row.archivedAt;
        return item && archivedAt ? { ...item, archivedAt: archivedAt.toISOString() } : null;
      });
    },
    seal: cursorSeal(services.secrets, checker.subject, "trash"),
  });
}

/** Things in a part of a list when the client does not say. */
export const DEFAULT_PART = 50;
