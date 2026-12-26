import { NoviError } from "@novi/core/engine";
import { UnreadableAnswer } from "../../json-rows.ts";
import { timeOfKeys } from "../../main-time.ts";
import type { IntrospectedTable } from "../../types.ts";
import { trinoBaseType, trinoTemporalStorage } from "./types.ts";

/** Runs a statement of Novi's own with text for its `?`s, and gives its rows' values as text. */
export type OwnRows = (
  text: string,
  params?: readonly string[],
  signal?: AbortSignal,
) => Promise<(string | null)[][]>;

/** What a listing asks of the engine itself: its statements, and what a failure of one may say of a table. */
export interface OwnCatalog {
  /** Rejects with what went wrong as the driver met it, before it is put in a person's words. */
  rows: OwnRows;
  /**
   * Why a table could not be read, from the failure of a statement that asked
   * for its columns alone (`tableFailure`); null for a failure that is not
   * one table's.
   */
  failure(error: unknown): string | null;
}

/**
 * Why a table could not be read, from the driver's error for a statement the
 * engine ran and failed: the engine's own words, bounded and redacted there.
 * Null where the error is of the data source as a whole (nowhere to write
 * results, no room, a time limit), which ends a listing.
 */
export function tableFailure(error: unknown): string | null {
  if (!(error instanceof NoviError)) return null;
  if (error.code !== "query-failed" && error.code !== "forbidden") return null;
  const said = error.details?.databaseMessage;
  return typeof said === "string" && said !== "" ? said : error.message;
}

const columnsOf = (tables: number): string =>
  `SELECT table_name, column_name, data_type, is_nullable, comment, extra_info
FROM information_schema.columns
WHERE table_schema = CAST(? AS varchar) AND table_name IN (${Array.from({ length: tables }, () => "CAST(? AS varchar)").join(", ")})
ORDER BY table_name, ordinal_position`;

/** What a statement gave of a table: its columns, and those it is partitioned by. */
type Given = Pick<IntrospectedTable, "columns" | "partitionKey">;

/** The columns of the tables `names` of `schema`, once the statement that reads them has ended; a table it says nothing of has none. */
async function columnsIn(
  rows: OwnRows,
  schema: string,
  names: readonly string[],
  signal: AbortSignal | undefined,
): Promise<ReadonlyMap<string, Given>> {
  const given = new Map<string, Given>(
    names.map((name) => [name, { columns: [], partitionKey: [] }]),
  );
  for (const row of await rows(columnsOf(names.length), [schema, ...names], signal)) {
    const [tableName, name, type, nullable, comment, extra] = row;
    if (typeof tableName !== "string") {
      throw new UnreadableAnswer("The catalog gives a column of no table.");
    }
    const table = given.get(tableName);
    if (table === undefined) continue;
    const databaseType = type ?? "";
    table.columns.push({
      // Without its name or its type it is no column, which `faultOf` says of its table.
      name: name ?? "",
      databaseType,
      baseType: trinoBaseType(databaseType),
      temporalStorage: trinoTemporalStorage(databaseType),
      nullable: nullable !== "NO",
      // The family's catalogs tell of no keys, declared or enforced.
      primaryKey: false,
      declaredPrimaryKey: false,
      position: table.columns.length,
      description: comment === null || comment === undefined || comment === "" ? null : comment,
    });
    // Hive's tables name their partition columns so; Iceberg's and Delta's do not say.
    if (extra === "partition key") table.partitionKey.push(name ?? "");
  }
  return given;
}

/** Why no field can be made of the columns given of a table; null where each can. */
function faultOf(columns: Given["columns"]): string | null {
  if (columns.some(({ name, databaseType }) => name === "" || databaseType === "")) {
    return "A column of this table was given without its name or its type.";
  }
  // A crawler may give a table a column twice, which neither engine then reads.
  if (new Set(columns.map(({ name }) => name)).size < columns.length) {
    return "Two columns of this table have the same name.";
  }
  return null;
}

/**
 * Ends the reading of a table's columns: finds its main time among those it
 * is partitioned by, or lists it as not read where what was given of its
 * columns is not all of them. `silence` says why where nothing was.
 */
export function judgeColumns(table: IntrospectedTable, silence: string): void {
  const fault = table.columns.length === 0 ? silence : faultOf(table.columns);
  if (fault === null) {
    table.mainTime = timeOfKeys(table.columns, table.partitionKey);
    return;
  }
  table.unread ??= fault;
  table.columns = [];
  table.partitionKey = [];
}

/** Both catalogs' own list of columns, which no table of the source has a part in. */
const NO_TABLE = { schema: "information_schema", name: "columns" };

/**
 * Reads the columns of a listing's tables from the catalog's
 * `information_schema`, a page of one schema's tables in one statement.
 *
 * Where that fails, the columns of a table that was read before are asked
 * for again, or of none where there is no such table: if that fails too, it
 * is no table's fault, and the listing ends with it. Else the page is asked
 * for by halves, until the tables that fail the statement are told from the
 * others. Each is `unread` with the engine's words, and one the engine gives
 * no column of, with `silence`: that is how both engines answer for a table
 * whose metadata they cannot read.
 */
export class TableColumns {
  readonly #own: OwnCatalog;
  readonly #silence: string;
  /** The last table whose columns were read. */
  #readable: { schema: string; name: string } = NO_TABLE;

  constructor(own: OwnCatalog, silence: string) {
    this.#own = own;
    this.#silence = silence;
  }

  /** Fills in the columns of `page`'s tables, which have none yet. */
  async read(
    schema: string,
    page: readonly IntrospectedTable[],
    signal: AbortSignal | undefined,
  ): Promise<void> {
    const failed = await this.#fill(schema, page, signal);
    if (failed !== null) {
      const { schema: other, name } = this.#readable;
      await columnsIn(this.#own.rows, other, [name], signal);
      await this.#apart(schema, page, failed, signal);
    }
    for (const table of page) {
      judgeColumns(table, this.#silence);
      if (table.unread === undefined) this.#readable = { schema, name: table.name };
    }
  }

  /** Fills in the columns of `tables` in one statement; what it says of them where it fails for one of them, else null. */
  async #fill(
    schema: string,
    tables: readonly IntrospectedTable[],
    signal: AbortSignal | undefined,
  ): Promise<string | null> {
    const names = tables.map(({ name }) => name);
    try {
      const given = await columnsIn(this.#own.rows, schema, names, signal);
      for (const table of tables) Object.assign(table, given.get(table.name));
      return null;
    } catch (error) {
      const why = this.#own.failure(error);
      if (why === null) throw error;
      return why;
    }
  }

  /** Tells the tables that fail a statement, as one for all of `tables` did with `why`, from the others. */
  async #apart(
    schema: string,
    tables: readonly IntrospectedTable[],
    why: string,
    signal: AbortSignal | undefined,
  ): Promise<void> {
    const [first] = tables;
    if (first !== undefined && tables.length === 1) {
      first.unread = why;
      return;
    }
    const half = tables.length >> 1;
    for (const part of [tables.slice(0, half), tables.slice(half)]) {
      const failed = await this.#fill(schema, part, signal);
      if (failed !== null) await this.#apart(schema, part, failed, signal);
    }
  }
}
