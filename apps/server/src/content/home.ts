import { HOME_DASHBOARDS, HOME_RECENT, type Home, type Item } from "@novi/core";
import { and, isNull, type SQL, sql } from "drizzle-orm";
import type { AccessChecker } from "../access/checker.ts";
import { onSteadyAccess } from "../access/steady.ts";
import { onlySampleData } from "../datasources/sample.ts";
import {
  type Beside,
  cursorSeal,
  firstJudged,
  type JudgedList,
  judgedPart,
  type KeyPart,
  type Part,
} from "../db/pages.ts";
import { dashboards, questions, recentViews } from "../db/schema.ts";
import type { Services } from "../services.ts";
import {
  inSharedTree,
  judgeRows,
  type ListedRow,
  listedSource,
  openedItems,
  placeAllows,
  readsAllow,
  trashedCollections,
} from "./items.ts";

/**
 * Home: what others share that the person may see, and what they opened.
 * One request answers the page. Each list is as long as the page shows it,
 * read as search reads its lists: what the person may not see is left out
 * in the statement, and what is read is judged again.
 */
export const homeFor = (
  services: Pick<Services, "db" | "secrets" | "logger">,
  checker: AccessChecker,
  userId: string,
): Promise<Home> =>
  onSteadyAccess(checker, async () => {
    const untrashed = { trashed: await trashedCollections(services.db) };
    const shown = await sharedDashboards(services, checker, userId, untrashed);
    const opened = await openedItems(services, checker, userId, {
      except: shown.items.map((item) => item.id),
      limit: HOME_RECENT,
    });
    return {
      dashboards: shown.items,
      moreDashboards: shown.nextCursor !== null,
      opened,
      changed: opened.length === 0 ? await changedQuestions(services, checker, untrashed) : [],
      connectData: checker.isAdmin && (await onlySampleData(services.db)),
    };
  });

type Reading = Pick<Services, "db" | "secrets" | "logger">;

/** One of Home's lists, of what the person may see. */
const listOf = (
  services: Reading,
  checker: AccessChecker,
  input: {
    type: "dashboard" | "question";
    limit: number;
    /** What each source of the list chooses, and the key it is in order of. */
    sources: readonly { where: SQL | undefined; key: KeyPart[]; beside?: Beside }[];
  },
): JudgedList<ListedRow, Item> => ({
  parts: input.sources[0]?.key ?? [],
  sources: input.sources.map(({ where, key, beside }) =>
    listedSource(services, input.type, where, key, beside),
  ),
  limit: input.limit,
  judge: (rows) => judgeRows(services, checker, rows, (entry) => !entry.item.archived),
});

/**
 * The dashboards in shared collections: those the person opened, by when
 * they last did, then the others, by when they last changed.
 */
async function sharedDashboards(
  services: Reading,
  checker: AccessChecker,
  userId: string,
  untrashed: { trashed: readonly string[] },
): Promise<Part<Item>> {
  // The person's opening of a dashboard: one at most.
  const opening = sql`(${recentViews.userId} = ${userId}::uuid
    and ${recentViews.entityType} = 'dashboard' and ${recentViews.entityId} = ${dashboards.id})`;
  const listed = and(
    isNull(dashboards.archivedAt),
    inSharedTree("dashboard"),
    await placeAllows(checker, "dashboard", "view", untrashed),
  );
  const key = (rank: number, at: SQL): KeyPart[] => [
    { expr: sql`0`, constant: rank, kind: "number", direction: "asc" },
    { expr: at, kind: "instant", direction: "desc" },
    { expr: sql`${dashboards.id}`, kind: "text", direction: "desc" },
  ];
  const list = listOf(services, checker, {
    type: "dashboard",
    limit: HOME_DASHBOARDS,
    sources: [
      {
        where: listed,
        key: key(0, sql`${recentViews.viewedAt}`),
        beside: { table: recentViews, on: opening },
      },
      {
        where: and(listed, sql`not exists (select 1 from ${recentViews} where ${opening})`),
        key: key(1, sql`${dashboards.updatedAt}`),
      },
    ],
  });
  // Read to one more than is shown: whether there are more is said too.
  const seal = cursorSeal(services.secrets, checker.subject, "home:dashboard");
  return judgedPart({ ...list, cursor: undefined, seal });
}

/** The questions in shared collections, the last changed first. */
async function changedQuestions(
  services: Reading,
  checker: AccessChecker,
  untrashed: { trashed: readonly string[] },
): Promise<Item[]> {
  const list = listOf(services, checker, {
    type: "question",
    limit: HOME_RECENT,
    sources: [
      {
        where: and(
          isNull(questions.archivedAt),
          inSharedTree("question"),
          await placeAllows(checker, "question", "view", untrashed),
          await readsAllow(checker, "view"),
        ),
        key: [
          { expr: sql`${questions.updatedAt}`, kind: "instant", direction: "desc" },
          { expr: sql`${questions.id}`, kind: "text", direction: "desc" },
        ],
      },
    ],
  });
  return firstJudged(list);
}
