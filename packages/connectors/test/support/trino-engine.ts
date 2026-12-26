import {
  DuckDBBlobValue,
  type DuckDBConnection,
  DuckDBInstance,
  type DuckDBListType,
  DuckDBListValue,
  type DuckDBMapType,
  DuckDBMapValue,
  type DuckDBResult,
  type DuckDBStructType,
  DuckDBStructValue,
  DuckDBTimestampTZValue,
  DuckDBTimestampValue,
  type DuckDBType,
  DuckDBTypeId,
  type DuckDBValue,
} from "@duckdb/node-api";
import { jsonColumn } from "../../src/drivers/duckdb/text.ts";

/**
 * The engine behind the stand-ins for Trino and Amazon Athena
 * (`trino-standin.ts`, `athena-standin.ts`): DuckDB, holding the
 * conformance fixture, which runs the few statements of Trino's SQL that the
 * drivers' tests and the drivers themselves send, rewritten for it
 * (`asDuckdb`), and gives columns by Trino's types and values as Trino's
 * protocol writes them. What it proves is what the drivers do with answers;
 * how Trino itself plans, computes, and fails, it does not.
 */

const FIXTURE = `
CREATE SCHEMA shop;
CREATE TABLE shop.customers (id INTEGER, name VARCHAR NOT NULL);
COMMENT ON TABLE shop.customers IS 'People who buy';
COMMENT ON COLUMN shop.customers.name IS 'Full name';
CREATE TABLE shop.orders (
  id INTEGER, customer_id INTEGER, total DECIMAL(12, 2), created_at TIMESTAMP_MS, region VARCHAR
);
COMMENT ON COLUMN shop.orders.region IS 'partition key';
CREATE VIEW shop.big_orders AS SELECT * FROM shop.orders WHERE total > 100;
CREATE TABLE shop.types_demo (
  id INTEGER, small_int SMALLINT, big_int BIGINT, ratio DOUBLE, amount DECIMAL(12, 2),
  wide DECIMAL(38, 6), flag BOOLEAN, day DATE, local_ts TIMESTAMP_MS, instant TIMESTAMPTZ, clock TIME,
  doc STRUCT(a INTEGER), bytes BLOB, label VARCHAR
);
INSERT INTO shop.customers VALUES (1, 'Ann Okafor'), (2, 'Bo Lindqvist'), (3, 'O''Brien; DROP TABLE customers');
INSERT INTO shop.orders VALUES
  (1, 1, 25.5, '2024-01-02 10:00:00', 'north'), (2, 1, 150, '2024-02-03 11:00:00', 'north'),
  (3, 2, 300.25, '2024-03-04 12:00:00', 'south');
INSERT INTO shop.types_demo VALUES
  (1, 42, 9007199254740993, 1.25, 12345.67, 12345678901234567890.123, true, '2024-03-10',
   '2024-03-10 12:30:00', '2024-03-10 12:30:00+00', '13:45:30', {'a': 1}, '\\x01\\x02'::BLOB, 'héllo'),
  (2, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL);
CREATE SCHEMA archive;
CREATE TABLE archive.old_orders (id BIGINT, closed DATE);
CREATE SCHEMA trino_information_schema;
CREATE SCHEMA trino_metadata;
CREATE MACRO trino_type(t) AS CASE
  WHEN t = 'TIMESTAMP_MS' THEN 'timestamp(3)' WHEN t = 'TIMESTAMP' THEN 'timestamp(6)'
  WHEN t = 'TIMESTAMP WITH TIME ZONE' THEN 'timestamp(6) with time zone'
  WHEN t = 'TIME' THEN 'time(6)' WHEN t = 'BLOB' THEN 'varbinary'
  WHEN t LIKE 'STRUCT%' THEN 'row("a" integer)' ELSE lower(t) END;
CREATE VIEW trino_information_schema.schemata AS
  SELECT 'lake' AS catalog_name, unnest(['archive', 'information_schema', 'shop']) AS schema_name;
CREATE VIEW trino_information_schema.tables AS
  SELECT 'lake' AS table_catalog, schema_name AS table_schema, table_name, 'BASE TABLE' AS table_type
    FROM duckdb_tables() WHERE schema_name IN ('archive', 'shop')
  UNION ALL
  SELECT 'lake', schema_name, view_name, 'VIEW' FROM duckdb_views() WHERE schema_name IN ('archive', 'shop');
CREATE VIEW trino_information_schema.columns AS
  SELECT 'lake' AS table_catalog, schema_name AS table_schema, table_name, column_name,
    CAST(column_index AS BIGINT) AS ordinal_position, trino_type(data_type) AS data_type,
    CASE WHEN is_nullable THEN 'YES' ELSE 'NO' END AS is_nullable,
    CASE WHEN comment <> 'partition key' THEN comment END AS comment,
    CASE WHEN comment = 'partition key' THEN comment END AS extra_info
  FROM duckdb_columns() WHERE schema_name IN ('archive', 'shop');
CREATE VIEW trino_metadata.table_comments AS
  SELECT 'lake' AS catalog_name, schema_name, table_name, comment FROM duckdb_tables()
  WHERE schema_name IN ('archive', 'shop');
`;

/** A type as Trino names it, taken apart as its protocol does, and how it writes the type's values. */
export interface ServiceType {
  type: string;
  signature: unknown;
  encode(value: DuckDBValue): unknown;
}

export interface ServiceColumn extends ServiceType {
  name: string;
}

/** `JSON.rawJSON`, which Node has and TypeScript's library does not yet declare. */
const rawJson = (JSON as unknown as { rawJSON(text: string): unknown }).rawJSON;

/** A fraction of a second written with exactly `digits` digits. */
function padded(text: string, digits: number): string {
  const [whole = "", fraction = ""] = text.split(".");
  return digits === 0 ? whole : `${whole}.${fraction.padEnd(digits, "0").slice(0, digits)}`;
}

/** The shortest decimal that is the same 32-bit float, as Java writes one. */
function shortest(value: number): number {
  for (let digits = 1; digits <= 9; digits++) {
    const shown = Number(value.toPrecision(digits));
    if (Math.fround(shown) === Math.fround(value)) return shown;
  }
  return value;
}

const plain = (type: string, encode: ServiceType["encode"]): ServiceType => ({
  type,
  signature: { rawType: type.replace(/\(.*?\)/, ""), arguments: [] },
  encode,
});

const wholeNumber = (value: DuckDBValue) => rawJson(String(value));
const double = (value: DuckDBValue) => {
  const number = Number(value);
  return Number.isFinite(number) ? number : String(number);
};
const local = (type: string, digits: number): ServiceType =>
  plain(type, (value) => padded(String(value), digits));

/** The type a column of DuckDB's stands for, as Trino has it. */
export function serviceType(type: DuckDBType): ServiceType {
  switch (type.typeId) {
    case DuckDBTypeId.BOOLEAN:
      return plain("boolean", (value) => value);
    case DuckDBTypeId.TINYINT:
      return plain("tinyint", wholeNumber);
    case DuckDBTypeId.SMALLINT:
      return plain("smallint", wholeNumber);
    case DuckDBTypeId.INTEGER:
      return plain("integer", wholeNumber);
    case DuckDBTypeId.BIGINT:
    // DuckDB adds whole numbers up in a wider type than Trino has.
    case DuckDBTypeId.HUGEINT:
      return plain("bigint", wholeNumber);
    case DuckDBTypeId.DOUBLE:
      return plain("double", double);
    case DuckDBTypeId.FLOAT:
      return plain("real", (value) => {
        const read = double(value);
        return typeof read === "number" ? shortest(read) : read;
      });
    case DuckDBTypeId.DECIMAL:
      return plain(String(type).toLowerCase(), String);
    case DuckDBTypeId.VARCHAR:
      return plain(type.alias === "JSON" ? "json" : "varchar", (value) => value);
    case DuckDBTypeId.UUID:
      return plain("uuid", String);
    case DuckDBTypeId.BLOB:
      return plain("varbinary", (value) =>
        value instanceof DuckDBBlobValue ? Buffer.from(value.bytes).toString("base64") : null,
      );
    case DuckDBTypeId.DATE:
      return plain("date", String);
    case DuckDBTypeId.TIME:
      return local("time(6)", 6);
    case DuckDBTypeId.TIMESTAMP_MS:
      return local("timestamp(3)", 3);
    case DuckDBTypeId.TIMESTAMP:
      return local("timestamp(6)", 6);
    case DuckDBTypeId.TIMESTAMP_NS:
      return local("timestamp(9)", 9);
    case DuckDBTypeId.TIMESTAMP_TZ:
      return plain("timestamp(6) with time zone", (value) =>
        value instanceof DuckDBTimestampTZValue
          ? `${padded(String(new DuckDBTimestampValue(value.micros)), 6)} UTC`
          : null,
      );
    case DuckDBTypeId.STRUCT: {
      const { entryNames, entryTypes } = type as DuckDBStructType;
      const fields = entryTypes.map(serviceType);
      const quoted = entryNames.map((name) => `"${name.replaceAll('"', '""')}"`);
      return {
        type: `row(${fields.map((field, index) => `${quoted[index]} ${field.type}`).join(", ")})`,
        signature: {
          rawType: "row",
          arguments: fields.map((field, index) => ({
            kind: "NAMED_TYPE",
            value: { fieldName: { name: entryNames[index] }, typeSignature: field.signature },
          })),
        },
        // A row is sent as the array of its fields' values.
        encode: (value) =>
          value instanceof DuckDBStructValue
            ? entryNames.map((name, index) => encoded(fields[index], value.entries[name] ?? null))
            : null,
      };
    }
    case DuckDBTypeId.LIST: {
      const item = serviceType((type as DuckDBListType).valueType);
      return {
        type: `array(${item.type})`,
        signature: { rawType: "array", arguments: [{ kind: "TYPE", value: item.signature }] },
        encode: (value) =>
          value instanceof DuckDBListValue ? value.items.map((each) => encoded(item, each)) : null,
      };
    }
    case DuckDBTypeId.MAP: {
      const key = serviceType((type as DuckDBMapType).keyType);
      const item = serviceType((type as DuckDBMapType).valueType);
      return {
        type: `map(${key.type}, ${item.type})`,
        signature: {
          rawType: "map",
          arguments: [key, item].map((each) => ({ kind: "TYPE", value: each.signature })),
        },
        encode: (value) =>
          value instanceof DuckDBMapValue
            ? Object.fromEntries(
                value.entries.map((entry) => [String(entry.key), encoded(item, entry.value)]),
              )
            : null,
      };
    }
    default:
      throw new Error(`The stand-in has no type of Trino's for DuckDB's ${String(type)}.`);
  }
}

const encoded = (type: ServiceType | undefined, value: DuckDBValue): unknown =>
  type === undefined || value === null ? null : type.encode(value);

/** A statement's failure as Trino names it. */
export class ServiceFailure extends Error {
  readonly errorName: string;
  readonly errorType: string;
  /** Where in the statement's text it is, in characters from 0; undefined where it does not say. */
  readonly at: number | undefined;
  constructor(errorName: string, message: string, errorType = "USER_ERROR", at?: number) {
    super(message);
    this.errorName = errorName;
    this.errorType = errorType;
    this.at = at;
  }
}

/** A statement's strings, quoted names, and comments, which hold no SQL, and its `?`s. */
const TOKEN = /'(?:[^']|'')*'|"(?:[^"]|"")*"|--[^\n]*|\/\*[\s\S]*?\*\/|\?/g;

/** Splits a statement at its `?`s, past its strings, quoted names, and comments. */
function atPlaceholders(text: string): string[] {
  const parts: string[] = [];
  let from = 0;
  for (const match of text.matchAll(TOKEN)) {
    if (match[0] !== "?") continue;
    parts.push(text.slice(from, match.index));
    from = match.index + 1;
  }
  parts.push(text.slice(from));
  return parts;
}

/** A constant either service is given for a `?`, and nothing else: a whole string, a number, a word. */
export const CONSTANT = /^(?:NULL|TRUE|FALSE|'(?:[^']|'')*'|-?\d+(?:\.\d+)?(?:E-?\d+)?)$/;

/** `text` with a constant in place of each `?`. */
export function withConstants(text: string, constants: readonly string[]): string {
  const parts = atPlaceholders(text);
  if (parts.length !== constants.length + 1) {
    throw new ServiceFailure(
      "INVALID_PARAMETER_USAGE",
      `Incorrect number of parameters: expected ${parts.length - 1} but found ${constants.length}`,
    );
  }
  for (const each of constants) {
    if (!CONSTANT.test(each)) {
      throw new ServiceFailure(
        "SYNTAX_ERROR",
        `mismatched input '${each}'. Expecting: <expression>`,
      );
    }
  }
  return parts.map((part, index) => part + (constants[index] ?? "")).join("");
}

const SEQUENCE = /TABLE\(sequence\(start => (\d+), stop => (\d+)\)\)/g;

/** The few forms of Trino's SQL the tests use, as DuckDB has them, in SQL without strings, quoted names, and comments. */
const rewritten = (code: string): string =>
  code
    .replace(
      SEQUENCE,
      (_, start: string, stop: string) =>
        `(SELECT range AS sequential_number FROM range(${start}, ${BigInt(stop) + 1n}))`,
    )
    .replace(/\btimestamp\(\d+\) with time zone/g, "TIMESTAMPTZ")
    .replace(/\btimestamp\(3\)/g, "TIMESTAMP_MS")
    .replace(/\btimestamp\(6\)/g, "TIMESTAMP")
    .replace(/\btimestamp\(9\)/g, "TIMESTAMP_NS")
    .replace(/\binformation_schema\./g, "trino_information_schema.")
    .replace(/\bsystem\.metadata\./g, "trino_metadata.");

/** A statement as DuckDB has it, its `?`s still in their places: what is bound to them is never rewritten. */
export function asDuckdb(text: string): string {
  if (/^\s*SHOW CATALOGS\s*$/.test(text)) {
    return `SELECT unnest(['empty', 'lake', 'system']) AS "Catalog"`;
  }
  let written = "";
  let from = 0;
  for (const { 0: token, index } of text.matchAll(TOKEN)) {
    written += rewritten(text.slice(from, index)) + token;
    from = index + token.length;
  }
  return written + rewritten(text.slice(from));
}

/** A statement's failure, from DuckDB's. */
function failureOf(error: unknown, text: string): ServiceFailure {
  if (error instanceof ServiceFailure) return error;
  const message = error instanceof Error ? error.message : String(error);
  const table = /Table with name (\w+) does not exist/.exec(message)?.[1];
  if (table !== undefined) {
    const at = text.search(new RegExp(`\\b${table}\\b`));
    return new ServiceFailure(
      "TABLE_NOT_FOUND",
      `line 1:${at + 1}: Table 'lake.shop.${table}' does not exist`,
      "USER_ERROR",
      at < 0 ? undefined : at,
    );
  }
  if (/Conversion Error/.test(message)) {
    return new ServiceFailure("INVALID_CAST_ARGUMENT", "Cannot cast 'x' to INT");
  }
  if (/Interrupt/i.test(message)) return new ServiceFailure("USER_CANCELED", "Query was canceled");
  if (/Parser Error/.test(message)) return new ServiceFailure("SYNTAX_ERROR", message);
  return new ServiceFailure("GENERIC_USER_ERROR", message);
}

/** One statement running: its columns, then its rows as they are asked for. */
export class ServiceStatement {
  readonly #connection: DuckDBConnection;
  readonly #startedAt = Date.now();
  /** The rows it reads in all: a sequence's, or a small table's. */
  readonly #reads: number;
  #result: DuckDBResult | null = null;
  #cancelled = false;
  /** Whether DuckDB is running it, to its result or to the next of its rows. */
  #busy = false;
  #over = false;
  /** Settles once DuckDB planned it, and rejects as Trino fails it. */
  readonly columns: Promise<ServiceColumn[]>;
  readonly text: string;

  constructor(connection: DuckDBConnection, text: string, constants: readonly string[]) {
    this.#connection = connection;
    this.text = text;
    this.#reads = [...text.matchAll(SEQUENCE)].reduce(
      (sum, [, start, stop]) => sum + Number(stop) - Number(start) + 1,
      0,
    );
    this.columns = this.#start(constants);
    this.columns.catch(() => undefined);
  }

  async #start(constants: readonly string[]): Promise<ServiceColumn[]> {
    try {
      const text = withConstants(asDuckdb(this.text), constants);
      // Trino reads a statement whole and has no word with this in it; DuckDB would run what is
      // written before it.
      if (text.includes("\0")) {
        throw new ServiceFailure("SYNTAX_ERROR", "line 1:1: mismatched input '\\u0000'");
      }
      const result = await this.#running(this.#connection.stream(text));
      this.#result = result;
      if (this.#cancelled) throw new Error("Interrupted");
      return result.columnTypes().map((type, index) => ({
        name: result.columnName(index),
        ...serviceType(type),
      }));
    } catch (error) {
      throw this.#failed(error);
    }
  }

  async #running<T>(work: Promise<T>): Promise<T> {
    this.#busy = true;
    try {
      return await work;
    } finally {
      this.#busy = false;
    }
  }

  #failed(error: unknown): ServiceFailure {
    this.#end();
    return this.#cancelled
      ? new ServiceFailure("USER_CANCELED", "Query was canceled")
      : failureOf(error, this.text);
  }

  #end(): void {
    if (this.#over) return;
    this.#over = true;
    // Closing a result waits for the threads that work on it, for as long as they are let.
    this.#connection.interrupt();
    this.#result?.closeSync();
    this.#connection.closeSync();
  }

  /** The next rows as Trino writes their values; null once there are no more. */
  async rows(): Promise<unknown[][] | null> {
    const columns = await this.columns;
    try {
      if (this.#cancelled) throw new Error("Interrupted");
      const result = this.#over ? null : this.#result;
      const chunk = result === null ? null : await this.#running(result.fetchChunk());
      if (chunk === null || chunk === undefined || chunk.rowCount === 0) {
        this.#end();
        return null;
      }
      // DuckDB's library drops a leading U+FEFF of text, which neither service does.
      const texts = result?.columnTypes().map((type, index) => {
        return type.typeId === DuckDBTypeId.VARCHAR ? jsonColumn(chunk, index, type) : null;
      });
      return chunk.getRows().map((row, at) =>
        row.map((value, index) => {
          const text = texts?.[index];
          return text ? (text(at) ?? null) : encoded(columns[index], value);
        }),
      );
    } catch (error) {
      throw this.#failed(error);
    }
  }

  cancel(): void {
    if (this.#cancelled || this.#over) return;
    this.#cancelled = true;
    void this.#stop();
  }

  /**
   * Interrupts what DuckDB runs until it has ended, and closes it: an
   * interrupt before DuckDB has begun is lost, and a result left to the
   * garbage collector while its query runs holds the whole process until
   * the query ends.
   */
  async #stop(): Promise<void> {
    while (this.#busy) {
      this.#connection.interrupt();
      await new Promise((resolve) => setTimeout(resolve, 2));
    }
    this.#end();
  }

  /** What it has read so far, by an account that grows while it runs: all of it once it is over. */
  get read(): { rows: number; bytes: number } {
    const all = Math.max(this.#reads, 1);
    const rows = this.#over
      ? all
      : Math.min(all, 1 + Math.floor((Date.now() - this.#startedAt) * 100_000));
    return { rows, bytes: rows * 8 };
  }

  /** What it would read were it let run to its end, in bytes. */
  get wouldRead(): number {
    return this.#reads * 8;
  }
}

/** DuckDB with the fixture, as a catalog named `lake`. */
export class ServiceEngine {
  readonly #instance: DuckDBInstance;

  private constructor(instance: DuckDBInstance) {
    this.#instance = instance;
  }

  static async open(): Promise<ServiceEngine> {
    const instance = await DuckDBInstance.create(":memory:", { threads: "2" });
    const connection = await instance.connect();
    await connection.run("SET GLOBAL TimeZone = 'UTC'");
    await connection.run(FIXTURE);
    connection.closeSync();
    return new ServiceEngine(instance);
  }

  /** Starts a statement, in `schema` where names say none. */
  async start(
    text: string,
    constants: readonly string[],
    schema: string | undefined,
  ): Promise<ServiceStatement> {
    const connection = await this.#instance.connect();
    if (schema !== undefined) {
      await connection.run(`SET search_path = '${schema.replaceAll("'", "''")}'`);
    }
    return new ServiceStatement(connection, text, constants);
  }

  close(): void {
    this.#instance.closeSync();
  }
}
