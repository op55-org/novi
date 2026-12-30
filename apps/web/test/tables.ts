import {
  compareSortKeys,
  type DatasourceSummary,
  metadataRoutes,
  nativeQuerySchema,
  type Place,
  type Question,
  searchRoutes,
  type TableMetadata,
  toRelationInfo,
} from "@novi/core";
import { mainTimeColumn, requiredMetadata } from "@novi/query";
import { questionMetadata } from "../src/features/questions/metadata.ts";
import { type Answer, type Call, listScope, ok, type PartOptions, partOf, refuse } from "./wire.ts";

/**
 * A data source's tables as the server lists and reads them, for the
 * fakes: what the person may not see is absent, alike whether it exists;
 * lists come a part at a time, by schema and name, and a cursor the server
 * never gave (another list's, a limit over 100) is refused; tables are read
 * with their fields by id and by name, at most 100 in one request.
 */

/** Whether the person may see a table at all, as its access says. */
const seen = (table: TableMetadata) => table.active && table.access.level !== "none";

/** The server's order for a list of tables: schema, then name, as bytes compare. */
const byPlace = (a: TableMetadata, b: TableMetadata) => {
  const first =
    (a.schema ?? "") < (b.schema ?? "") ? -1 : (a.schema ?? "") > (b.schema ?? "") ? 1 : 0;
  if (first !== 0) return first;
  return a.name < b.name ? -1 : a.name > b.name ? 1 : 0;
};

/**
 * A table as the server tells the person of it: under a row policy, not how
 * many rows it has; and that it is large only where they may build on it,
 * it is not hidden, and it has a main time to open on.
 */
const told = (table: TableMetadata): TableMetadata => ({
  ...table,
  rowEstimate: table.access.rowsLimited ? null : table.rowEstimate,
  large:
    table.large &&
    table.visible &&
    table.access.level === "query" &&
    mainTimeColumn(toRelationInfo(table)) !== undefined,
});

/** What a list's row holds: a table without its fields. */
function summary(table: TableMetadata) {
  const {
    fields: _fields,
    large: _large,
    accessKey: _accessKey,
    unreadReason: _reason,
    ...rest
  } = told(table);
  return rest;
}

/**
 * `GET /datasources/:id/table-list`: the tables the person may see whose
 * name or display name holds the words; with `buildable=true`, those shown
 * in the data model that the person may build on. `emptyFirst` answers a
 * first part that holds none with more to come, as when the server judged a
 * batch the person may see none of.
 */
export function tableListAnswer(
  tables: readonly TableMetadata[],
  call: Call,
  options: PartOptions = {},
): Answer {
  const parsed = metadataRoutes.tableList.query?.safeParse(Object.fromEntries(call.query ?? []));
  if (!parsed?.success) return refuse(400, "invalid-request", "The request is not valid.");
  const { buildable, q, schema, name, ignoreCase } = parsed.data;
  const folded = (word: string) =>
    ignoreCase ? word.replace(/[A-Z]/g, (letter) => letter.toLowerCase()) : word;
  const words = q?.toLowerCase() ?? "";
  const listed = tables
    .filter(seen)
    .filter(
      (table) =>
        schema === undefined || (table.schema !== null && folded(table.schema) === folded(schema)),
    )
    .filter((table) => name === undefined || folded(table.name) === folded(name))
    .filter((table) => !buildable || (table.visible && table.access.level === "query"))
    .filter(
      (table) =>
        table.name.toLowerCase().includes(words) || table.displayName.toLowerCase().includes(words),
    )
    .sort(byPlace)
    .map(summary);
  const part = partOf(
    listed,
    call.query,
    listScope(call.path || tables[0]?.datasourceId || "", call.query),
    options,
  );
  return part
    ? ok({ tables: part.items, nextCursor: part.nextCursor })
    : refuse(400, "invalid-request", "This list cannot go on from there. Start it again.");
}

/** How many characters of a display name the server's order of a search reads. */
const ORDERED_NAME = 200;

/**
 * `GET /search/tables`: the tables of every source given whose name or
 * display name holds the words, among those the person may start a
 * question on: the name that is the words first, then names that start
 * with them, then the rest; each by the first 200 characters of its
 * display name in lower case, as bytes compare, then by id. A cursor goes
 * on only for the `reader` it was given to (a person's id) and under the
 * words, as typed but for blanks around them, that gave it.
 */
export function tableSearchAnswer(
  reader: string,
  sources: readonly { source: DatasourceSummary; tables: readonly TableMetadata[] }[],
  call: Call,
  options: PartOptions = {},
): Answer {
  const parsed = searchRoutes.tables.query?.safeParse(Object.fromEntries(call.query ?? []));
  if (!parsed?.success) return refuse(400, "invalid-request", "The request is not valid.");
  const words = parsed.data.q.toLowerCase();
  const found = sources
    .filter(({ source }) => source.capabilities?.structured === true)
    .flatMap(({ source, tables }) =>
      tables
        .filter((table) => seen(table) && table.visible && table.access.level === "query")
        .flatMap((table) => {
          const names = [table.displayName.toLowerCase(), table.name.toLowerCase()];
          if (!names.some((name) => name.includes(words))) return [];
          const rank = names.includes(words)
            ? 0
            : names.some((name) => name.startsWith(words))
              ? 1
              : 2;
          const { id, schema, name, displayName, description } = table;
          return {
            rank,
            ordered: [...displayName].slice(0, ORDERED_NAME).join("").toLowerCase(),
            match: {
              id,
              datasourceId: source.id,
              datasourceName: source.name,
              schema,
              name,
              displayName,
              description,
            },
          };
        }),
    )
    .sort(
      (a, b) =>
        a.rank - b.rank ||
        compareSortKeys(a.ordered, b.ordered) ||
        compareSortKeys(a.match.id, b.match.id),
    )
    .map(({ match }) => match);
  const scope = JSON.stringify(["search-tables", reader, parsed.data.q]);
  const part = partOf(found, call.query, Buffer.from(scope).toString("base64url"), options);
  return part
    ? ok({ tables: part.items, nextCursor: part.nextCursor })
    : refuse(400, "invalid-request", "This list cannot go on from there. Start it again.");
}

/**
 * `POST /datasources/:id/tables/fields`: the tables asked for by id and by
 * schema and name that the person may see, hidden ones included (a
 * question may read them), with their fields; what is not there for them
 * is absent. Between 1 and 100 tables are asked for, or it is refused.
 */
export function tableFieldsAnswer(
  tables: readonly TableMetadata[],
  body: Record<string, unknown> | undefined,
): Answer {
  const parsed = metadataRoutes.tableFields.body?.safeParse(body);
  if (!parsed?.success) return refuse(400, "invalid-request", "The request is not valid.");
  const { tableIds: ids = [], tables: names = [] } = parsed.data;
  const named = (table: TableMetadata) =>
    names.some((name) => name.schema === table.schema && name.name === table.name);
  const found = [
    ...tables.filter((table) => ids.includes(table.id)),
    ...tables.filter((table) => !ids.includes(table.id) && named(table)),
  ];
  return ok({ tables: found.filter(seen).map(told) });
}

/** Where a thing in a collection is, as the server says it with the thing. */
export function placeIn(
  collections: readonly { id: string; name: string }[],
  id: string | null,
): Place | null {
  if (id === null) return null;
  return { type: "collection", id, name: collections.find((each) => each.id === id)?.name ?? null };
}

/** The saved questions the picker can build on, by name and description. */
export function savedListAnswer(
  datasource: DatasourceSummary,
  tables: readonly TableMetadata[],
  questions: ReadonlyMap<string, Question>,
  call: Call,
  /** The collections there are, which name where each question is. */
  collections: readonly { id: string; name: string }[],
  options: PartOptions = {},
): Answer {
  function mayBuildOn(question: Question): boolean {
    // As the server: nothing on a source whose engine builds no questions, and no question
    // written in a language other than its SQL.
    if (datasource.capabilities?.structured !== true) return false;
    if (question.query.type === "native") {
      const named = nativeQuerySchema.parse(question.query).language;
      const languages = datasource.languages ?? [];
      const language = languages.find((each) => each.id === named);
      return (
        language?.sql === true && datasource.access.canQuery && datasource.access.canWriteNative
      );
    }
    const known = questionMetadata(
      datasource,
      tables.filter((table) => table.active && table.access.level !== "none"),
      {},
    );
    return requiredMetadata(question.query, known.provider).tables.every(
      (ref) => known.table(ref)?.access.level === "query",
    );
  }

  // As the server: the questions the person may build on, by name, those whose names or
  // descriptions hold the words; a part at a time, and a cursor it never gave is refused.
  const words = call.query?.get("q")?.toLowerCase() ?? "";
  const listed = [...questions.values()]
    .filter((question) => !question.archived && question.dashboardId === null)
    .filter(
      (question) =>
        question.name.toLowerCase().includes(words) ||
        (question.description ?? "").toLowerCase().includes(words),
    )
    .filter((question) => mayBuildOn(question))
    .sort((a, b) => a.name.localeCompare(b.name))
    .map((question) => ({
      id: question.id,
      name: question.name,
      description: question.description,
      place: placeIn(collections, question.collectionId),
      native: question.query.type === "native",
      columnsKnown: question.query.type !== "native" || question.resultColumns.length > 0,
    }));
  const part = partOf(listed, call.query, listScope(call.path, call.query), options);
  return part
    ? ok({ questions: part.items, nextCursor: part.nextCursor })
    : refuse(400, "invalid-request", "This list cannot go on from there. Start it again.");
}
