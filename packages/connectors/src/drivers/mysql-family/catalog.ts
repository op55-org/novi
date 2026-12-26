import { NoviError } from "@novi/core";
import { timeOfKeys } from "../../main-time.ts";
import type { IntrospectedTable } from "../../types.ts";
import { mysqlColumnType, mysqlDatabaseType } from "./types.ts";

/** Tables read and handed over together. */
const PAGE_SIZE = 100;
const SYSTEM_SCHEMAS = ["mysql", "information_schema", "performance_schema", "sys"];

/**
 * The storage engines whose row counts are read. Each keeps one of its own
 * tables, so reading it reads no rows. Any other engine's table has no
 * estimate: to give one, some ask another server (FEDERATED, Spider) or
 * read a file (CONNECT), and one that holds its rows in memory has few.
 */
const COUNTED = new Set(["innodb", "myisam", "aria", "rocksdb"]);

/**
 * Runs one statement of the catalog's with its values bound, and returns
 * its rows; cancelling the listing stops it.
 */
export type CatalogAsk = (sql: string, values: readonly string[]) => Promise<unknown[][]>;

const byCodePoint = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

/**
 * One `SELECT` a table, joined by `UNION ALL`: each names its schema and
 * table by equality, so the server opens only that table's definition
 * (MariaDB scans the whole schema for a list of names, and opens each
 * table for some columns: `TABLE_ROWS` and the keys).
 */
function perTable(
  select: string,
  schema: string,
  names: readonly string[],
  where = "",
): { sql: string; values: string[] } {
  return {
    sql: names
      .map(() => `${select} WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ?${where}`)
      .join(" UNION ALL "),
    values: names.flatMap((name) => [schema, name]),
  };
}

/**
 * Text and numbers, which name nothing, before a quoted name, a word (with
 * the parenthesis that makes it a function's name), and the signs that part
 * a key.
 */
const PARTITION_TOKENS =
  /'(?:[^'\\]|\\.|'')*'|"(?:[^"\\]|\\.|"")*"|`((?:[^`]|``)+)`|\d[\w.]*|([\p{L}_$][\p{L}\p{N}_$]*)(\s*\()?|[(),]/gsu;

/** Words of the server's own that stand in an expression where a column's name may: `extract(year from at)`. */
const GRAMMAR = new Set(
  `and between case div else end false from in interval is like mod not null or then true when xor
   microsecond second minute hour day week month quarter year
   second_microsecond minute_microsecond minute_second hour_microsecond hour_second hour_minute
   day_microsecond day_second day_minute day_hour year_month`.split(/\s+/),
);

/**
 * The columns each part of a partition key names, the parts in the key's
 * order and the columns in the part's. The server writes a key as
 * "to_days(`at`)", or as "`region`,`at`" for a table partitioned by
 * columns, and quotes every column's name: a word it leaves bare beside one
 * is its own ("extract(year from `at`)"). An older server may write the
 * expression as it was typed, without quotes: a bare word is then the
 * column of that name, and a part with one that may as well be the
 * server's word is not read.
 */
export function partitionParts(expression: string, names: readonly string[]): string[][] {
  const byName = new Map(names.map((name) => [name.toLowerCase(), name]));
  const tokens = [...expression.matchAll(PARTITION_TOKENS)];
  const quotes = tokens.some(([, quoted]) => quoted !== undefined);
  const parts: { columns: Set<string>; unclear: boolean }[] = [
    { columns: new Set(), unclear: false },
  ];
  let depth = 0;
  for (const [token, quoted, word, call] of tokens) {
    if (token === "(" || call !== undefined) depth++;
    else if (token === ")") depth--;
    else if (token === "," && depth === 0) parts.push({ columns: new Set(), unclear: false });
    const part = parts.at(-1);
    // A word before a parenthesis is a function's name.
    const bare = quotes || call !== undefined ? undefined : word;
    const name = byName.get((quoted?.replaceAll("``", "`") ?? bare ?? "").toLowerCase());
    if (part === undefined || name === undefined) continue;
    if (bare !== undefined && GRAMMAR.has(bare.toLowerCase())) part.unclear = true;
    part.columns.add(name);
  }
  return parts.map(({ columns, unclear }) => (unclear ? [] : [...columns]));
}

const text = (value: unknown): string | null =>
  value === null || value === undefined ? null : String(value);

/**
 * A table's name as the catalog orders and compares it a page at a time: by
 * code point, whatever the catalog's own collation (names are of the Basic
 * Multilingual Plane, so this is also the order of `byCodePoint`).
 */
const NAME = "CONVERT(TABLE_NAME USING utf8mb4) COLLATE utf8mb4_bin";

/**
 * The tables and views of `schemas` (the source's own database when none is
 * named), a page at a time, each schema's together and in order of schema
 * and then name. Each page lists the next names after the last page's
 * (which opens no table), then reads only those tables' kinds, comments,
 * columns, keys, partitions, and row estimates, so neither Novi nor the
 * server holds every table at once, and a listing that stops early has
 * asked for nothing past its page. Cancelling (`signal`) stops before the
 * next statement (the driver's `ask` stops the one under way).
 */
export async function* readCatalog(
  ask: CatalogAsk,
  schemas: readonly string[] | undefined,
  signal: AbortSignal | undefined,
  pageSize = PAGE_SIZE,
  start?: { schema: string | null; name: string },
): AsyncGenerator<IntrospectedTable[]> {
  if (!Number.isSafeInteger(pageSize) || pageSize < 1) {
    throw new Error(`A page of tables must hold a whole number of them, not ${pageSize}.`);
  }
  const cancelled = () => {
    if (signal?.aborted) {
      throw new NoviError("query-cancelled", "Reading the tables was cancelled.");
    }
  };
  let wanted: string[];
  if (schemas === undefined || schemas.length === 0) {
    // The database the source names: its schemas are its databases.
    const current = (await ask("SELECT DATABASE()", []))[0]?.[0];
    wanted = typeof current === "string" ? [current] : [];
  } else {
    wanted = [
      ...new Set(schemas.filter((schema) => !SYSTEM_SCHEMAS.includes(schema.toLowerCase()))),
    ].sort(byCodePoint);
  }
  for (const schema of wanted) {
    // Schemas and names in code point order, so a listing goes on after `start`.
    if (start !== undefined && byCodePoint(schema, start.schema ?? "") < 0) continue;
    let after: string | null = start !== undefined && schema === start.schema ? start.name : null;
    for (;;) {
      cancelled();
      const names = await ask(
        `SELECT TABLE_NAME FROM information_schema.TABLES WHERE TABLE_SCHEMA = ?${after === null ? "" : ` AND ${NAME} > ?`} ORDER BY ${NAME} LIMIT ${pageSize}`,
        after === null ? [schema] : [schema, after],
      );
      const page = names.map(([name]) => String(name));
      if (page.length === 0) break;
      cancelled();
      const tables = await readPage(ask, schema, page);
      if (tables.length > 0) yield tables;
      if (page.length < pageSize) break;
      after = page[page.length - 1] as string;
    }
  }
}

/** One page of a schema's tables, named in order, with all the listing says of them. */
async function readPage(
  ask: CatalogAsk,
  schema: string,
  names: readonly string[],
): Promise<IntrospectedTable[]> {
  const kinds = perTable(
    "SELECT TABLE_NAME, TABLE_TYPE, TABLE_COMMENT, ENGINE FROM information_schema.TABLES",
    schema,
    names,
  );
  type Kind = { view: boolean; comment: string | null; counted: boolean };
  const described = new Map<string, Kind>();
  const foldedKinds = new Map<string, Kind>();
  for (const [name, type, comment, engine] of await ask(kinds.sql, kinds.values)) {
    const kind = {
      view: type === "VIEW" || type === "SYSTEM VIEW",
      comment: text(comment),
      counted: COUNTED.has((text(engine) ?? "").toLowerCase()),
    };
    described.set(String(name), kind);
    foldedKinds.set(String(name).toLowerCase(), kind);
  }
  // A table dropped since its name was listed is left out. Where names
  // ignore case, a lookup by name may give it in another case.
  const relations = names.flatMap((name) => {
    const found = described.get(name) ?? foldedKinds.get(name.toLowerCase());
    return found === undefined ? [] : [{ name, ...found }];
  });
  if (relations.length === 0) return [];
  const tables = new Map<string, IntrospectedTable>();
  const folded = new Map<string, IntrospectedTable>();
  for (const relation of relations) {
    const table: IntrospectedTable = {
      schema,
      name: relation.name,
      kind: relation.view ? "view" : "table",
      // A view's comment is the word VIEW, or why its definition fails.
      description: !relation.view && relation.comment ? relation.comment : null,
      rowEstimate: null,
      columns: [],
      foreignKeys: [],
      partitionKey: [],
      sortKey: [],
      mainTime: null,
    };
    tables.set(relation.name, table);
    folded.set(relation.name.toLowerCase(), table);
  }
  // The catalog may give a name in another case where names ignore case.
  const tableOf = (name: unknown) =>
    tables.get(String(name)) ?? folded.get(String(name).toLowerCase());

  const columns = perTable(
    `SELECT TABLE_NAME, COLUMN_NAME, DATA_TYPE, COLUMN_TYPE, CHARACTER_SET_NAME, COLLATION_NAME,
            IS_NULLABLE, COLUMN_KEY, COLUMN_COMMENT, ORDINAL_POSITION
     FROM information_schema.COLUMNS`,
    schema,
    relations.map((relation) => relation.name),
  );
  const read = await ask(columns.sql, columns.values);
  read.sort((a, b) => Number(a[9]) - Number(b[9]));
  for (const [
    table,
    name,
    dataType,
    columnType,
    charset,
    collation,
    nullable,
    key,
    comment,
  ] of read) {
    const target = tableOf(table);
    if (target === undefined) continue;
    const type = mysqlColumnType(String(dataType), String(columnType));
    target.columns.push({
      name: String(name),
      databaseType: mysqlDatabaseType(String(columnType), text(charset), text(collation)),
      baseType: type.baseType,
      temporalStorage: type.temporalStorage,
      nullable: nullable === "YES",
      // A primary key, or the first unique key of columns that cannot be
      // missing where there is none; the server enforces either.
      primaryKey: key === "PRI",
      declaredPrimaryKey: false,
      position: target.columns.length,
      description: typeof comment === "string" && comment !== "" ? comment : null,
    });
  }

  // Views have no keys; asking for them would open each view's definition.
  const keyed = relations.filter((relation) => !relation.view).map((relation) => relation.name);
  if (keyed.length === 0) return [...tables.values()];
  const keys = perTable(
    `SELECT TABLE_NAME, CONSTRAINT_NAME, COLUMN_NAME,
            REFERENCED_TABLE_SCHEMA, REFERENCED_TABLE_NAME, REFERENCED_COLUMN_NAME
     FROM information_schema.KEY_COLUMN_USAGE`,
    schema,
    keyed,
    " AND REFERENCED_TABLE_NAME IS NOT NULL",
  );
  const perConstraint = new Map<string, unknown[][]>();
  for (const row of await ask(keys.sql, keys.values)) {
    const constraint = `${String(row[0])}\u0000${String(row[1])}`;
    perConstraint.set(constraint, [...(perConstraint.get(constraint) ?? []), row]);
  }
  for (const rows of perConstraint.values()) {
    const [row] = rows;
    // A key over several columns does not fit the one-column shape; leave it out.
    if (rows.length !== 1 || row === undefined) continue;
    tableOf(row[0])?.foreignKeys.push({
      column: String(row[2]),
      references: { schema: String(row[3]), table: String(row[4]), column: String(row[5]) },
      // InnoDB checks the keys it lists; engines that ignore keys list none.
      enforced: true,
    });
  }

  // The keys above opened these tables, so reading how they are partitioned opens no more.
  const partitions = perTable(
    "SELECT TABLE_NAME, PARTITION_EXPRESSION FROM information_schema.PARTITIONS",
    schema,
    keyed,
    " AND PARTITION_ORDINAL_POSITION = 1",
  );
  for (const [name, expression] of await ask(partitions.sql, partitions.values)) {
    const table = tableOf(name);
    if (table === undefined) continue;
    const columns = table.columns.map((column) => column.name);
    const parts = partitionParts(text(expression) ?? "", columns);
    table.partitionKey = [...new Set(parts.flat())];
    table.mainTime = timeOfKeys(table.columns, parts);
  }

  // How many rows each table's engine says it has, its partitions' together. The keys opened
  // these tables too, so this opens no more, and it reads none of their rows: InnoDB answers from
  // the statistics it holds. A server with `innodb_stats_on_metadata` on (it is off unless someone
  // set it) samples a table whose statistics it does not keep on disk again first, a few pages of
  // each index. MySQL 8 may answer from a copy a day old (`information_schema_stats_expiry`).
  //
  // MyISAM and Aria count exactly. InnoDB guesses from a few pages, often within half of the
  // count, and far off for a table loaded, emptied, or grown since it was last sampled (ANALYZE
  // TABLE samples it now), or whose rows are of very uneven lengths. A guess of none is no answer:
  // the table was empty, or not sampled, at some time before.
  const counted = relations.filter((relation) => relation.counted).map((relation) => relation.name);
  if (counted.length === 0) return [...tables.values()];
  const counts = perTable(
    "SELECT TABLE_NAME, TABLE_ROWS FROM information_schema.TABLES",
    schema,
    counted,
  );
  for (const [name, rows] of await ask(counts.sql, counts.values)) {
    const table = tableOf(name);
    const estimate = Number(rows ?? 0);
    if (table !== undefined && Number.isFinite(estimate) && estimate > 0) {
      table.rowEstimate = estimate;
    }
  }
  return [...tables.values()];
}
