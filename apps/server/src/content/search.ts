import type { CollectionMatch, Item } from "@novi/core";
import { and, ilike, isNull, or, type SQL, sql } from "drizzle-orm";
import type { AccessChecker } from "../access/checker.ts";
import { onSteadyAccess } from "../access/steady.ts";
import {
  cursorSeal,
  judgedPart,
  type KeyPart,
  likeLiteral as literal,
  type Part,
} from "../db/pages.ts";
import { byBytes, collections, dashboards, questions } from "../db/schema.ts";
import type { Services } from "../services.ts";
import { collectionCrumbs, treeNodes } from "./collections.ts";
import {
  DEFAULT_PART,
  type ItemType,
  inReadersTrees,
  judgeRows,
  listedSource,
  placeAllows,
  readsAllow,
  trashedCollections,
} from "./items.ts";

/**
 * Search over names and descriptions of what a person may see, a part at
 * a time. Matching is a case-insensitive substring match in the database,
 * in one order across collections, dashboards, and questions; what the
 * person may not see, and what is in a collection in the trash, is left
 * out in the same statement, and what is read is judged again
 * (`db/pages.ts`). A substring has no index to use in either database
 * without an extension an administrator would have to install, so a
 * search with words reads every row of each kind not in the trash, one
 * statement per kind for each part: its time grows with the installation
 * (docs/architecture.md, "Lists are read in parts", gives a measure). A
 * search without words lists the most recently changed, from an index,
 * judged the same way.
 */

type Table = typeof collections | typeof dashboards | typeof questions;

/**
 * The order of a search on a table: by how the name matches, then by name
 * as people read names (`core`'s `nameSortKey`); or the newest first.
 */
function searchKey(table: Table, q: string | undefined): KeyPart[] {
  if (q === undefined) {
    return [
      { expr: sql`${table.updatedAt}`, kind: "instant", direction: "desc" },
      { expr: sql`${table.id}`, kind: "text", direction: "desc" },
    ];
  }
  const exact = q.toLowerCase();
  return [
    {
      expr: sql`(case when lower(${table.name}) = lower(${exact}) then 0 when lower(${table.name}) like lower(${`${literal(q)}%`}) then 1 when ${table.name} ilike ${`%${literal(q)}%`} then 2 else 3 end)`,
      kind: "number",
      direction: "asc",
    },
    { expr: byBytes(table.sortKey), kind: "text", direction: "asc" },
    { expr: sql`${table.id}`, kind: "text", direction: "asc" },
  ];
}

interface SearchInput {
  q?: string | undefined;
  type?: ItemType | undefined;
  cursor?: string | undefined;
  limit?: number | undefined;
  /** Whether words are looked for in descriptions as well as names; true when absent. */
  inDescriptions?: boolean | undefined;
}

export const search = (
  services: Pick<Services, "db" | "secrets" | "logger">,
  checker: AccessChecker,
  input: SearchInput,
): Promise<Part<Item>> => onSteadyAccess(checker, () => searchOnce(services, checker, input));

async function searchOnce(
  services: Pick<Services, "db" | "secrets" | "logger">,
  checker: AccessChecker,
  input: SearchInput,
): Promise<Part<Item>> {
  const q = input.q;
  const pattern = q === undefined ? undefined : `%${literal(q)}%`;
  const inDescriptions = input.inDescriptions ?? true;
  const wants = (type: ItemType) => input.type === undefined || input.type === type;
  // What the person may not see, and what is in a collection in the trash, is never read.
  const untrashed = { trashed: await trashedCollections(services.db) };
  const reads = wants("question") ? await readsAllow(checker, "view") : undefined;
  const where = async (type: ItemType, table: Table): Promise<SQL | undefined> =>
    and(
      isNull(table.archivedAt),
      inReadersTrees(type, checker.subject),
      await placeAllows(checker, type, "view", untrashed),
      type === "question" ? reads : undefined,
      pattern === undefined
        ? undefined
        : inDescriptions
          ? or(ilike(table.name, pattern), ilike(table.description, pattern))
          : ilike(table.name, pattern),
    );
  const sources = [
    ...(wants("collection")
      ? [
          listedSource(
            services,
            "collection",
            await where("collection", collections),
            searchKey(collections, q),
          ),
        ]
      : []),
    ...(wants("dashboard")
      ? [
          listedSource(
            services,
            "dashboard",
            await where("dashboard", dashboards),
            searchKey(dashboards, q),
          ),
        ]
      : []),
    ...(wants("question")
      ? [
          listedSource(
            services,
            "question",
            await where("question", questions),
            searchKey(questions, q),
          ),
        ]
      : []),
  ];
  return judgedPart({
    parts: searchKey(collections, q),
    sources,
    cursor: input.cursor,
    limit: input.limit ?? DEFAULT_PART,
    // What is in a trashed collection, or belongs to a trashed dashboard, is not found.
    judge: (rows) => judgeRows(services, checker, rows, (entry) => !entry.item.archived),
    // The ranking reads the words, so a cursor goes on only under the words that gave it.
    seal: cursorSeal(
      services.secrets,
      checker.subject,
      `search${inDescriptions ? "" : "-names"}:${q ?? ""}`,
    ),
  });
}

/**
 * Collections whose name or description holds the words, as `search`
 * finds and orders them, each as the tree lists it, with where it is: what
 * the collection picker offers when someone types.
 */
export const searchCollections = (
  services: Pick<Services, "db" | "secrets" | "logger">,
  checker: AccessChecker,
  input: { q: string; cursor?: string | undefined; limit?: number | undefined },
): Promise<Part<CollectionMatch>> =>
  onSteadyAccess(checker, async () => {
    const part = await searchOnce(services, checker, { ...input, type: "collection" });
    const nodes = await treeNodes(
      services,
      checker,
      part.items.map((item) => ({ id: item.id, name: item.name, parentId: item.collectionId })),
    );
    return {
      items: await Promise.all(
        nodes.map(async (node) => ({ ...node, path: await collectionCrumbs(checker, node.id) })),
      ),
      nextCursor: part.nextCursor,
    };
  });
