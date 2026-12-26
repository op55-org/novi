import { unavailable } from "../../errors.ts";
import { timeOfKeys } from "../../main-time.ts";
import type {
  IntrospectedColumn,
  IntrospectedTable,
  IntrospectOptions,
  SqlParam,
} from "../../types.ts";
import { UnreadableRow } from "./answer.ts";
import { notPermitted } from "./failures.ts";
import { catalogTypeName, snowflakeBaseType, snowflakeTemporalStorage } from "./types.ts";

/**
 * A database's catalog, from its `INFORMATION_SCHEMA`
 * (docs.snowflake.com/en/sql-reference/info-schema) and, for the columns of
 * its keys, which that schema does not hold, from `SHOW PRIMARY KEYS` and
 * `SHOW IMPORTED KEYS`. The views need a running warehouse, and refuse a
 * query whose filters are not selective enough: each reads one schema, and a
 * page of its tables. The `SHOW` commands run without a warehouse, once for
 * each schema.
 *
 * What is listed replaces what Novi knew, and what is not listed is taken to
 * be gone. So a listing is whole or it fails: `Ask` gives every row or
 * rejects, and a page that does not go on from the one before is refused.
 * Only a table whose own columns cannot be read is listed as not read
 * (`IntrospectedTable.unread`), and the listing goes on.
 */

/** A row of Novi's own statements: values by column name, as the API writes them. */
export type CatalogRow = Readonly<Record<string, string | null>>;
/**
 * Runs one statement of Novi's own and gives all its rows, each with a value
 * for every one of `columns`; rejects where it cannot.
 */
export type Ask = (
  text: string,
  params: readonly SqlParam[],
  columns: readonly string[],
) => Promise<CatalogRow[]>;

const PAGE_SIZE = 100;
/** `SHOW` gives at most this many rows, and says nothing of those it leaves out. */
export const SHOWN_ROWS = 10_000;
const INFORMATION_SCHEMA = "INFORMATION_SCHEMA";

/** A name as SQL text, exactly as the catalog holds it. */
export const quotedName = (name: string): string => `"${name.replaceAll('"', '""')}"`;

const SCHEMAS = `SELECT SCHEMA_NAME AS "name"
FROM INFORMATION_SCHEMA.SCHEMATA
WHERE SCHEMA_NAME >= CAST(? AS VARCHAR)
ORDER BY SCHEMA_NAME`;

const TABLES = `SELECT TABLE_NAME AS "name", TABLE_TYPE AS "type", COMMENT AS "comment",
  ROW_COUNT AS "rows", CLUSTERING_KEY AS "clustering", IS_HYBRID AS "hybrid"
FROM INFORMATION_SCHEMA.TABLES
WHERE TABLE_SCHEMA = CAST(? AS VARCHAR) AND TABLE_NAME > CAST(? AS VARCHAR)
ORDER BY TABLE_NAME
LIMIT ${PAGE_SIZE}`;

const COLUMNS = `SELECT TABLE_NAME AS "table", COLUMN_NAME AS "name", DATA_TYPE AS "type",
  IS_NULLABLE AS "nullable", COMMENT AS "comment", CHARACTER_MAXIMUM_LENGTH AS "characters",
  NUMERIC_PRECISION AS "precision", NUMERIC_SCALE AS "scale", DATETIME_PRECISION AS "fraction"
FROM INFORMATION_SCHEMA.COLUMNS
WHERE TABLE_SCHEMA = CAST(? AS VARCHAR)
  AND TABLE_NAME >= CAST(? AS VARCHAR) AND TABLE_NAME <= CAST(? AS VARCHAR)
ORDER BY TABLE_NAME, ORDINAL_POSITION`;

/** The names a statement gives its columns (`… AS "name"`), as its answer has to. */
const namesOf = (statement: string): string[] =>
  [...statement.matchAll(/ AS "([a-z]+)"/g)].map((match) => match[1] ?? "");
const SCHEMA_NAMES = namesOf(SCHEMAS);
const TABLE_NAMES = namesOf(TABLES);
const COLUMN_NAMES = namesOf(COLUMNS);

/** The columns read of `SHOW IMPORTED KEYS`; a row without one of them is no link. */
const LINK_NAMES = [
  "fk_name",
  "fk_table_name",
  "fk_column_name",
  "pk_database_name",
  "pk_schema_name",
  "pk_table_name",
  "pk_column_name",
];
/** The columns that hold counts: digits, in which a secret of digits is found by chance. */
const COUNTS = new Set(["rows", "characters", "precision", "scale", "fraction"]);

/**
 * `ask`, with every text read of an answer given to `check` first: names,
 * comments, and types are stored and shown, and asked about again.
 */
const checked =
  (ask: Ask, check: (text: string) => void): Ask =>
  async (text, params, columns) => {
    const rows = await ask(text, params, columns);
    const read = columns.length > 0 ? columns : LINK_NAMES;
    for (const row of rows) {
      for (const name of read) {
        const cell = row[name];
        if (cell && !(COUNTS.has(name) && /^\d+$/.test(cell))) check(cell);
      }
    }
    return rows;
  };

/** The refusal of a listing Snowflake did not give as it documents: none of it is used. */
const notWhole = (): Error =>
  unavailable(
    "Snowflake's catalog did not list its tables one after another, so Novi used none of the list. Sync again; if it happens again, report it.",
  );

/** Text as Snowflake orders it: by its UTF-8 bytes. */
const comesAfter = (one: string, other: string): boolean =>
  Buffer.compare(Buffer.from(one), Buffer.from(other)) > 0;

/** A name the catalog has to give. */
function given(row: CatalogRow, column: string): string {
  const name = row[column];
  if (typeof name !== "string" || name === "") throw notWhole();
  return name;
}

/** The keys a schema's tables declare, by table. */
interface Keys {
  primary: Map<string, Set<string>>;
  foreign: Map<string, { column: string; schema: string; table: string; references: string }[]>;
}

/** The columns of tables by name; null for a table whose rows cannot be read. */
type Columns = Map<string, CatalogRow[] | null>;

/** A view of Novi's own asking, whose columns no table of the source has a part in. */
const NO_TABLE = { schema: INFORMATION_SCHEMA, name: "COLUMNS" };

/**
 * The columns of the tables `names` of `schema`, which follow one another.
 * Where a row of theirs cannot be read, the columns of `readable`, a table
 * that was read before, are asked for again: if they cannot be read either
 * it is no table's fault, and the listing ends with it. Else the tables are
 * asked for by halves, until those with such a row are told from the others.
 */
async function columnsOf(
  ask: Ask,
  schema: string,
  names: readonly string[],
  readable: { schema: string; name: string },
): Promise<Columns> {
  const found: Columns = new Map();
  /** Reads the columns of `some` in one statement; false where a row of them cannot be read. */
  const read = async (some: readonly string[]): Promise<boolean> => {
    try {
      const rows = await ask(COLUMNS, [schema, some[0] ?? "", some.at(-1) ?? ""], COLUMN_NAMES);
      const own = new Map<string, CatalogRow[]>();
      for (const row of rows) {
        // Which table it is of is not said, so none of these can be taken as whole.
        if (!row.table) return false;
        const columns = own.get(row.table);
        if (columns === undefined) own.set(row.table, [row]);
        else columns.push(row);
      }
      for (const [table, columns] of own) found.set(table, columns);
      return true;
    } catch (error) {
      if (error instanceof UnreadableRow) return false;
      throw error;
    }
  };
  const apart = async (some: readonly string[]): Promise<void> => {
    const [first] = some;
    if (first !== undefined && some.length === 1) {
      found.set(first, null);
      return;
    }
    const half = some.length >> 1;
    for (const part of [some.slice(0, half), some.slice(half)]) {
      if (!(await read(part))) await apart(part);
    }
  };
  if (!(await read(names))) {
    await ask(COLUMNS, [readable.schema, readable.name, readable.name], COLUMN_NAMES);
    await apart(names);
  }
  return found;
}

/**
 * Why a table's fields cannot be told from what was given of its columns;
 * undefined where they can. In words of Novi's own: what Snowflake gave may
 * be anything.
 */
function faultOf(columns: readonly CatalogRow[] | null | undefined): string | undefined {
  if (columns === null)
    return "Snowflake gave the columns of this table in a form Novi cannot read.";
  if (columns === undefined || columns.length === 0)
    return "Snowflake gave no columns of this table.";
  if (columns.some((column) => !column.name || !column.type)) {
    return "Snowflake gave a column of this table without its name or its type.";
  }
  if (new Set(columns.map((column) => column.name)).size < columns.length) {
    return "Snowflake gave two columns of this table the same name.";
  }
  return undefined;
}

/**
 * The tables of `database`, a page of a schema at a time, in order of schema
 * and then name. `check` refuses a text that may not be stored.
 */
export async function* listTables(
  catalog: Ask,
  database: string,
  check: (text: string) => void,
  options: Pick<IntrospectOptions, "schemas" | "after">,
): AsyncIterable<IntrospectedTable[]> {
  const ask = checked(catalog, check);
  const { after } = options;
  const wanted = options.schemas === undefined ? null : new Set(options.schemas);
  const schemas = (await ask(SCHEMAS, [after?.schema ?? ""], SCHEMA_NAMES))
    .map((row) => given(row, "name"))
    .filter((name) => name !== INFORMATION_SCHEMA);
  schemas.forEach((name, index) => {
    const before = schemas[index - 1];
    if (before !== undefined && !comesAfter(name, before)) throw notWhole();
  });
  /** The last table whose columns were read. */
  let readable = NO_TABLE;
  for (const schema of schemas) {
    if (wanted !== null && !wanted.has(schema)) continue;
    let last = schema === after?.schema ? after.name : "";
    let keys: Keys | null = null;
    for (;;) {
      const listed = await ask(TABLES, [schema, last], TABLE_NAMES);
      if (listed.length === 0) break;
      // Each comes after the one before, those of the last page included: the columns of a page
      // are asked for by its first and last names, and the next page by the last.
      const names = listed.map((row) => {
        const name = given(row, "name");
        if (!comesAfter(name, last)) throw notWhole();
        last = name;
        return name;
      });
      const columns = await columnsOf(ask, schema, names, readable);
      keys ??= await declaredKeys(ask, database, schema);
      const page = pageOf(schema, listed, columns, keys);
      const read = page.findLast((table) => table.unread === undefined);
      if (read !== undefined) readable = { schema, name: read.name };
      yield page;
      if (listed.length < PAGE_SIZE) break;
    }
  }
}

function pageOf(
  schema: string,
  listed: readonly CatalogRow[],
  columns: Columns,
  keys: Keys,
): IntrospectedTable[] {
  return listed.map((row) => {
    const name = given(row, "name");
    const unread = faultOf(columns.get(name));
    if (unread !== undefined) {
      return {
        schema,
        name,
        kind: kindOf(row.type ?? ""),
        description: null,
        rowEstimate: null,
        columns: [],
        foreignKeys: [],
        partitionKey: [],
        sortKey: [],
        mainTime: null,
        unread,
      };
    }
    // Hybrid tables enforce the keys they declare; no other kind does.
    const enforced = row.hybrid === "YES";
    const primary = keys.primary.get(name);
    const own = (columns.get(name) ?? []).map((column, position) =>
      columnOf(column, position, primary?.has(column.name ?? "") === true, enforced),
    );
    const sortKey = clusteredBy(row.clustering ?? null, new Set(own.map((column) => column.name)));
    const count = Number(row.rows);
    return {
      schema,
      name,
      kind: kindOf(row.type ?? ""),
      description: textOr(row.comment),
      rowEstimate: textOr(row.rows) !== null && Number.isFinite(count) ? count : null,
      columns: own,
      foreignKeys: (keys.foreign.get(name) ?? []).map((key) => ({
        column: key.column,
        references: { schema: key.schema, table: key.table, column: key.references },
        enforced,
      })),
      // Snowflake divides every table into micro-partitions by itself, by no column of the table.
      partitionKey: [],
      sortKey,
      mainTime: timeOfKeys(own, sortKey),
    };
  });
}

/** Text that says something; Snowflake keeps an empty comment as one. */
const textOr = (value: string | null | undefined): string | null =>
  value === undefined || value === null || value === "" ? null : value;

function kindOf(type: string): IntrospectedTable["kind"] {
  switch (type) {
    case "VIEW":
      return "view";
    case "MATERIALIZED VIEW":
      return "materialized-view";
    case "EXTERNAL TABLE":
      return "external";
    default:
      return "table";
  }
}

function columnOf(
  row: CatalogRow,
  position: number,
  key: boolean,
  enforced: boolean,
): IntrospectedColumn {
  const databaseType = catalogTypeName({
    dataType: row.type ?? "",
    characters: row.characters ?? null,
    precision: row.precision ?? null,
    scale: row.scale ?? null,
    fraction: row.fraction ?? null,
  });
  return {
    name: given(row, "name"),
    databaseType,
    baseType: snowflakeBaseType(databaseType),
    temporalStorage: snowflakeTemporalStorage(databaseType),
    nullable: row.nullable !== "NO",
    primaryKey: key && enforced,
    declaredPrimaryKey: key && !enforced,
    position,
    description: textOr(row.comment),
  };
}

/**
 * The columns a clustering key (`LINEAR(region, TO_DATE(at))`) begins with:
 * those before the first expression, since a table clustered by an
 * expression of a column is not kept in the column's own order.
 */
export function clusteredBy(key: string | null, columns: ReadonlySet<string>): string[] {
  const inside = /^\s*(?:LINEAR\s*)?\((.*)\)\s*$/is.exec(key ?? "")?.[1];
  if (inside === undefined) return [];
  const found: string[] = [];
  // A name, quoted or not, up to the comma after it or the end.
  const next = /\s*(?:"((?:[^"]|"")+)"|([A-Za-z_][\w$]*))\s*(?:,|$)/y;
  while (next.lastIndex < inside.length) {
    const match = next.exec(inside);
    if (match === null) break;
    const name = match[1]?.replaceAll('""', '"') ?? match[2]?.toUpperCase() ?? "";
    if (!columns.has(name)) break;
    found.push(name);
  }
  return found;
}

/**
 * The keys the tables of `schema` declare. A schema with more than
 * `SHOWN_ROWS` columns in its keys is listed without them: which were left
 * out is not said, and a table must not be shown with part of its key. What
 * the role may not ask for is left out too.
 */
async function declaredKeys(ask: Ask, database: string, schema: string): Promise<Keys> {
  const shown = async (
    what: "PRIMARY" | "IMPORTED",
    columns: readonly string[],
  ): Promise<CatalogRow[]> => {
    try {
      const rows = await ask(`SHOW ${what} KEYS IN SCHEMA ${quotedName(schema)}`, [], columns);
      return rows.length < SHOWN_ROWS ? rows : [];
    } catch (error) {
      // The tables are listed all the same. Anything but a refusal ends the listing.
      if (notPermitted(error)) return [];
      throw error;
    }
  };
  const primary: Keys["primary"] = new Map();
  for (const row of await shown("PRIMARY", ["table_name", "column_name"])) {
    const table = given(row, "table_name");
    const own = primary.get(table) ?? new Set();
    primary.set(table, own.add(given(row, "column_name")));
  }
  return { primary, foreign: links(await shown("IMPORTED", []), database) };
}

/**
 * The foreign keys among the rows of `SHOW IMPORTED KEYS`, one for each
 * column of each, by table. A key of several columns is none of these: a
 * link holds one column, and one column of such a key matches the rows of
 * every other value of the rest. The columns of these rows have no page of
 * their own in the documentation, so a row that does not say which key it is
 * of, and that it is the key's first column, is no link either.
 */
function links(rows: readonly CatalogRow[], database: string): Keys["foreign"] {
  const byKey = new Map<string, CatalogRow[]>();
  for (const row of rows) {
    const key = JSON.stringify([row.fk_table_name, row.fk_name]);
    const own = byKey.get(key);
    if (own === undefined) byKey.set(key, [row]);
    else own.push(row);
  }
  const foreign: Keys["foreign"] = new Map();
  for (const [row, ...more] of byKey.values()) {
    if (row === undefined || more.length > 0 || !row.fk_name || row.key_sequence !== "1") continue;
    const { fk_table_name: table, fk_column_name: column } = row;
    const { pk_schema_name: schema, pk_table_name: to, pk_column_name: references } = row;
    if (!table || !column || !schema || !to || !references) continue;
    // A table of another database is not one of this data source's.
    if (row.pk_database_name !== database) continue;
    const key = { column, schema, table: to, references };
    const own = foreign.get(table);
    if (own === undefined) foreign.set(table, [key]);
    else own.push(key);
  }
  return foreign;
}
