import { PGlite } from "@electric-sql/pglite";
import { type ParamKind, type SqlParam, sqlserver } from "../../src/index.ts";
import type { PlanRequest, PlanShape } from "../plans.ts";
import { LOUD_UUID, OWN_SCHEMA, UUIDS, YEARS_1_TO_9999 } from "./common.ts";
import {
  decimal,
  type Engine,
  type EngineDescriptor,
  FLOAT32,
  FLOAT64,
  float,
  heldDouble,
  int,
} from "./descriptor.ts";
import { PARSERS, postgresPlan } from "./postgres.ts";
import { brokenRules, Unread } from "./sqlserver-rules.ts";
import { onPostgres, STAND_INS } from "./sqlserver-stand-ins.ts";

/** A name quoted as T-SQL quotes one. */
const name = (identifier: string): string => `[${identifier.replaceAll("]", "]]")}]`;

/** Why SQL Server's cases run on PostgreSQL, where no server is named. */
const STAND_IN =
  "SQL Server runs on PostgreSQL (PGlite): its T-SQL is rewritten and its functions are stand-ins, so its results check the dialect's logic, not SQL Server's collations, types, planner, or limits. Set NOVI_TEST_SQLSERVER_URL to run on a server.";

/** Runs a statement and gives its rows, and its columns' names. */
interface Session {
  query(
    text: string,
    values: readonly SqlParam[],
    kinds?: readonly ParamKind[],
  ): Promise<{ rows: unknown[][]; names: string[] }>;
  close(): Promise<void>;
}

/** SQL Server's numbers for what PostgreSQL's codes say: a number or a time out of range, and a division by zero. */
const ERROR_NUMBERS: Readonly<Record<string, number>> = {
  "22003": 8115,
  "22008": 517,
  "22012": 8134,
};

/** A stand-in's error, with the number SQL Server would give it. */
function numbered(error: unknown): unknown {
  const code = (error as { code?: unknown } | null)?.code;
  const number = typeof code === "string" ? ERROR_NUMBERS[code] : undefined;
  return number === undefined
    ? error
    : Object.assign(new Error(String((error as Error).message), { cause: error }), { number });
}

/** The types a table was made with, by its name: PostgreSQL's catalog names its own. */
const declared = new Map<string, [string, string][]>();

/** Refuses a select SQL Server would refuse, or answer otherwise, for its types (`sqlserver-rules.ts`). */
function checkRules(text: string, values: readonly SqlParam[], kinds?: readonly ParamKind[]): void {
  if (!/^\s*SELECT\b/i.test(text)) return;
  let broken: string[];
  try {
    broken = brokenRules(
      text,
      values,
      kinds,
      (table, column) => declared.get(table)?.find(([name]) => name === column)?.[1],
    );
  } catch (error) {
    // A person's own SQL may hold what these rules do not read.
    if (error instanceof Unread) return;
    throw error;
  }
  if (broken.length > 0) throw new Error(`SQL Server's rules of types: ${broken.join("; ")}`);
}

/** SQL Server on PGlite: the stand-ins created, and each statement held to its rules and rewritten as PostgreSQL's. */
async function standIn(): Promise<Session> {
  const db = new PGlite();
  await db.exec("SET TIME ZONE 'UTC'");
  await db.exec(STAND_INS);
  return {
    async query(text, values, kinds) {
      checkRules(text, values, kinds);
      const statement = onPostgres(text, values, kinds);
      const result = await db
        .query<unknown[]>(statement.text, statement.values as unknown[], {
          rowMode: "array",
          parsers: PARSERS,
        })
        .catch((error: unknown) => {
          throw numbered(error);
        });
      return { rows: result.rows, names: result.fields.map((field) => field.name) };
    },
    close: () => db.close(),
  };
}

/**
 * What a statement failed with, as one error: the server may send several
 * for one statement, which its client gives as an `AggregateError` of no
 * words. All of their words, and the number of the first.
 */
function failure(error: unknown): unknown {
  if (!(error instanceof AggregateError)) return error;
  const errors = error.errors as (Error & { number?: number })[];
  const said = new Error(errors.map((each) => each.message).join(" "), { cause: error });
  return Object.assign(said, { number: errors[0]?.number });
}

/** The lengths the driver declares text and bytes with: what is not `max`, and `max`. */
const MOST = { text: 4_000, bytes: 8_000, max: 65_535 } as const;

/**
 * A value in the type the driver binds one of its kind in (`boundValue`,
 * `packages/connectors`, `drivers/sqlserver/values.ts`): SQL Server works
 * out a statement's types from them.
 */
function bound(
  value: SqlParam,
  kind: ParamKind | undefined,
): [type: string, SqlParam | Buffer, number?] {
  if (kind === "zone") {
    const bytes = value === null ? null : Buffer.from(String(value), "hex");
    const long = bytes !== null && bytes.length > MOST.bytes;
    return ["VarBinary", bytes as Buffer, long ? MOST.max : MOST.bytes];
  }
  const numeric = kind === undefined || kind === "integer" || kind === "number";
  if (typeof value === "boolean") return ["Bit", value];
  if (typeof value === "number" && numeric) {
    if (kind === "number" || !Number.isInteger(value)) return ["Float", value];
    return BigInt.asIntN(32, BigInt(value)) === BigInt(value)
      ? ["Int", value]
      : ["BigInt", String(value)];
  }
  if (value === null && kind === "integer") return ["Int", null];
  if (value === null && kind === "number") return ["Float", null];
  if (value === null && kind === "boolean") return ["Bit", null];
  const text = value === null ? null : String(value);
  return ["NVarChar", text, text !== null && text.length > MOST.text ? MOST.max : MOST.text];
}

/**
 * A SQL Server, or an Azure SQL Database, signed in to by the address's
 * user, who may create a schema and tables in its database:
 * `mssql://user:password@host:1433/database`. Its certificate is checked,
 * unless the address ends with exactly `?trust=1`. Values are bound as the
 * driver binds them.
 */
async function server(address: string): Promise<Session> {
  const { Connection, Request, TYPES } = await import("tedious");
  const url = new URL(address);
  const connection = new Connection({
    server: url.hostname,
    authentication: {
      type: "default",
      options: {
        userName: decodeURIComponent(url.username),
        password: decodeURIComponent(url.password),
      },
    },
    options: {
      port: Number(url.port || 1433),
      database: decodeURIComponent(url.pathname.slice(1)) || "master",
      encrypt: true,
      trustServerCertificate: url.searchParams.get("trust") === "1",
      // It makes tables: never on a copy that only reads.
      readOnlyIntent: false,
      requestTimeout: 0,
      useUTC: true,
    },
  });
  await new Promise<void>((resolve, reject) => {
    connection.connect((error) => (error ? reject(error) : resolve()));
  });
  const query: Session["query"] = (text, values, kinds) =>
    new Promise((resolve, reject) => {
      const rows: unknown[][] = [];
      let names: string[] = [];
      const request = new Request(text, (error) =>
        error ? reject(failure(error)) : resolve({ rows, names }),
      );
      request.on("columnMetadata", (columns) => {
        names = (columns as { colName: string }[]).map((column) => column.colName);
      });
      request.on("row", (cells: { value: unknown }[]) => {
        rows.push(
          cells.map(({ value }) =>
            value instanceof Date ? value.toISOString().replace(/Z$/, "") : value,
          ),
        );
      });
      values.forEach((value, index) => {
        const [type, own, length] = bound(value, kinds?.[index]);
        request.addParameter(
          `p${index + 1}`,
          TYPES[type as keyof typeof TYPES],
          own,
          length === undefined ? {} : { length },
        );
      });
      if (values.length === 0) connection.execSqlBatch(request);
      else connection.execSql(request);
    });
  for (const [setting, value] of Object.entries(sqlserver.session.settings ?? {})) {
    await query(`SET ${setting} ${String(value)}`, []);
  }
  return {
    query,
    close: () =>
      new Promise((resolve) => {
        connection.on("end", () => resolve());
        connection.close();
      }),
  };
}

const ADDRESS = process.env.NOVI_TEST_SQLSERVER_URL;
const LIVE = ADDRESS !== undefined && ADDRESS !== "";

/**
 * SQL Server, in a schema of this process's own that is dropped when it
 * closes: a server when `NOVI_TEST_SQLSERVER_URL` names one, PGlite with
 * stand-ins otherwise.
 */
async function open(): Promise<Engine> {
  const session = LIVE ? await server(ADDRESS) : await standIn();
  const schema = name(OWN_SCHEMA);
  await session.query(`CREATE SCHEMA ${schema}`, []);
  // ISO 8601 with an offset is read by each of its types of time; a column with no zone takes
  // the reading alone.
  const instant = /^(\d{4}-\d\d-\d\dT[0-9:.]+)Z$/;
  return {
    id: "sqlserver",
    name: "sqlserver",
    dialect: sqlserver,
    descriptor: SQLSERVER,
    standIn: LIVE ? undefined : STAND_IN,
    inProcess: !LIVE,
    async create(table, columns, rows) {
      const full = `${schema}.${name(table)}`;
      declared.set(table, columns);
      await session.query(
        `CREATE TABLE ${full} (${columns.map(([column, type]) => `${name(column)} ${type} NULL`).join(", ")})`,
        [],
      );
      if (rows.length === 0) return;
      const zoneless = columns.map(([, type]) =>
        /^(?:datetime2?|smalldatetime)\b(?!offset)/i.test(type),
      );
      const doubles = columns.map(([, type]) => /^(?:float|real)$/i.test(type));
      const values = rows.map((row) =>
        row.map((value, index) =>
          value === null || value === undefined
            ? null
            : zoneless[index] && typeof value === "string"
              ? value.replace(instant, "$1")
              : doubles[index]
                ? heldDouble(SQLSERVER, Number(value))
                : typeof value === "number"
                  ? String(value)
                  : value,
        ),
      );
      // Each value as text its column's type reads; 2,096 values in a statement, 1,000 rows in a list.
      const most = Math.min(1_000, Math.floor(2_000 / columns.length));
      for (let from = 0; from < values.length; from += most) {
        const part = values.slice(from, from + most);
        const tuples = part.map(
          (_, row) =>
            `(${columns.map(([, type], index) => cell(type, row * columns.length + index + 1)).join(", ")})`,
        );
        // A double is bound as it is: text of seventeen digits may be read as the one beside it.
        const kinds = part.flatMap(() =>
          doubles.map((double): ParamKind => (double ? "number" : "text")),
        );
        await session.query(`INSERT INTO ${full} VALUES ${tuples.join(", ")}`, part.flat(), kinds);
      }
    },
    names: async (text, params = []) => (await session.query(text, params)).names,
    raw: async (text, params, kinds) => (await session.query(text, params, kinds)).rows,
    async close() {
      // Each whatever became of the others, and what is left is named.
      const left: string[] = [];
      // A test may make a table by a statement of its own, so the server says which there are.
      const made = LIVE
        ? await session.query("SELECT name FROM sys.tables WHERE schema_id = SCHEMA_ID(@p1)", [
            OWN_SCHEMA,
          ])
        : { rows: [] };
      const tables = made.rows.map(([table]) => `DROP TABLE ${schema}.${name(String(table))}`);
      for (const removal of LIVE ? [...tables, `DROP SCHEMA ${schema}`] : []) {
        await session.query(removal, []).catch(() => left.push(removal));
      }
      await session.close();
      if (left.length > 0) {
        throw new Error(`Still on the server, to be removed with: ${left.join("; ")}`);
      }
    },
  };
}

/** A bound value as a column of `type` takes it: a double's text has an exponent, which only `float` reads. */
function cell(type: string, index: number): string {
  const own = type.replace(/\s+collate\s+\w+$/i, "");
  return /^n?(?:var)?char/i.test(own) ? `@p${index}` : `CAST(@p${index} AS ${own})`;
}

/** The rows `from` to `to` by the digits of their places: `GENERATE_SERIES` came in 2022. */
function sequence(from: number, to: number): { from: string; n: string } {
  const count = to - from + 1;
  const places = Math.max(1, String(count - 1).length);
  const digits = "(VALUES (0), (1), (2), (3), (4), (5), (6), (7), (8), (9))";
  const tables = Array.from({ length: places }, (_, i) => `${digits} AS d${i}(d)`);
  const sum = Array.from({ length: places }, (_, i) => `d${i}.d * ${10 ** i}`).join(" + ");
  return {
    from: `(SELECT ${from} + ${sum} AS n FROM ${tables.join(" CROSS JOIN ")} WHERE ${sum} < ${count}) AS seq`,
    n: "n",
  };
}

/**
 * The plan the server ran a statement by, which it sends after its rows as
 * one text of XML (`SET STATISTICS XML`). What an aggregate keeps is
 * written there with counts of its own beside, so no states are read; no
 * value its columns hold is checked for what they cannot.
 */
async function serverPlan(engine: Engine, request: PlanRequest): Promise<PlanShape> {
  await engine.raw("SET STATISTICS XML ON", []);
  let plan: string;
  try {
    const sent = await engine.raw(request.text, request.params, request.kinds);
    plan = String(sent.at(-1)?.[0]);
  } finally {
    await engine.raw("SET STATISTICS XML OFF", []);
  }
  if (!plan.startsWith("<ShowPlanXML")) throw new Error("The server sent no plan.");
  // What an index lacks is looked up in the table it is of: no second read of it.
  const reads = plan.match(/<(?:IndexScan|TableScan)\b(?![^>]*\bLookup="1")/g) ?? [];
  const sought = plan.match(/<SeekPredicates>.*?<\/SeekPredicates>/gs) ?? [];
  const columns = sought.flatMap((seek) =>
    [...seek.matchAll(/<RangeColumns>(.*?)<\/RangeColumns>/gs)].flatMap(([, range = ""]) =>
      [...range.matchAll(/\bColumn="([^"]+)"/g)].map(([, column = ""]) => column),
    ),
  );
  return { scans: reads.length, narrowed: columns };
}

/** The stand-in's plan, without the aggregates that hold a value computed once (`Dialect.heldValue`): they keep no group's state. */
async function standInPlan(engine: Engine, request: PlanRequest): Promise<PlanShape> {
  const held = request.text.match(/\bMAX\(x\d+\.v\d+\) AS v\d+/g) ?? [];
  const shape = await postgresPlan(engine, request);
  return { ...shape, states: shape.states && shape.states - held.length };
}

/** Text under the collation most servers have, which ignores case. */
const COLLATION = "SQL_Latin1_General_CP1_CI_AS";
const TEXT = `nvarchar(255) collate ${COLLATION}`;

/** Why SQL Server's dialect offers no variance or standard deviation. */
const SPREAD =
  "SQL Server's VAR and STDEV promise no numerically stable computation, and a stable one cannot be written in one aggregate";
const PERCENTILES =
  "SQL Server's PERCENTILE_CONT is a window function: it has no aggregate for a median or a percentile";
const ZONES =
  "its zones' conversions are written out from tables of their changes, a lookup for each";

export const SQLSERVER: EngineDescriptor = {
  id: "sqlserver",
  dialect: sqlserver,
  languages: [sqlserver],
  schema: OWN_SCHEMA,
  instances: [{ name: "sqlserver", open }],
  keys: {
    blankCalendar:
      "Its days and times, of the years 1 to 9999, are all within the result calendar.",
    // Counts past the year 9999, the last its times have.
    blankEpoch: [300_000_000_000, 300_000_000_000_000],
    async catalog(engine, table) {
      if (engine.standIn !== undefined) return declared.get(table) ?? [];
      const rows = await engine.raw(
        `SELECT c.name, t.name, c.max_length, c.precision, c.scale, c.collation_name
FROM sys.columns AS c JOIN sys.types AS t ON t.user_type_id = c.user_type_id
WHERE c.object_id = OBJECT_ID(@p1)`,
        [`${name(OWN_SCHEMA)}.${name(table)}`],
      );
      return rows.map(([column, type, length, precision, scale, collation]) => [
        column,
        spelled(String(type), Number(length), Number(precision), Number(scale), collation),
      ]);
    },
    spellings: [
      ["integer", "integer", "tinyint", "smallint", "int", "bigint"],
      ["float", null, "real", "float"],
      ["decimal", "money", "smallmoney"],
      ["string", "text", "varchar(max)", "nvarchar(max) collate Latin1_General_100_BIN2"],
      ["string", null, "ntext", "text", "xml"],
      ["datetime", "datetime", "smalldatetime"],
      ["binary", null, "varbinary(16)", "rowversion"],
    ],
    strings: ["code"],
    other: { time: "time(7)", datetime: "datetime", binary: "varbinary(16)" },
    refused: ["binary"],
    text: (a, b, fieldType = TEXT, keyType = TEXT) => {
      const [field, key] = [read(a, fieldType), read(b, keyType)];
      const exact = `(${field} = ${key} AND DATALENGTH(${field}) = DATALENGTH(${key}))`;
      // An index serves the columns as stored, which one collation compares.
      return fieldType.split(" collate ")[1] === keyType.split(" collate ")[1]
        ? `(${a} = ${b} AND ${exact})`
        : exact;
    },
    numbers: "whole",
  },
  types: {
    integer: "int",
    bigint: "bigint",
    double: "float",
    text: TEXT,
    shortText: `varchar(20) collate ${COLLATION}`,
    tag: TEXT,
    boolean: "bit",
    date: "date",
    wideDate: "date",
    instant: "datetimeoffset(3)",
    commonInstant: "datetimeoffset(3)",
    local: "datetime2(3)",
    wideInstant: "datetimeoffset(3)",
  },
  asDouble: (v) => `CAST(${v} AS float)`,
  nullable: (type) => type,
  asText: (c) => `CAST(${c} AS nvarchar(400))`,
  decimals: { type: (p, s) => `decimal(${p},${s})`, most: 38, places: 38 },
  numberTypes: [
    int("tinyint", 8, false),
    int("smallint", 16, true),
    int("int", 32, true),
    int("bigint", 64, true),
    decimal("decimal(4,1)", 4, 1),
    decimal("decimal(38,10)", 38, 10),
    { sql: "money", kind: "decimal", min: "-922337203685477.5808", max: "922337203685477.5807" },
    float("real", FLOAT32),
    float("float", FLOAT64),
  ],
  nonFinite: {
    lacking:
      "SQL Server's float holds neither an infinity nor not a number: making one is an error",
  },
  sequence,
  textTypes: [
    {
      name: "uid",
      type: "uniqueidentifier",
      values: UUIDS,
      foreign: ["nope", LOUD_UUID],
      stored: true,
    },
    {
      name: "code",
      type: `char(4) collate ${COLLATION}`,
      values: ["ab", "abc", "b", null],
      // A char is padded with blanks, which its text is read without.
      foreign: ["AB", "abcde"],
      stored: true,
      // A result's column is described without its collation.
      native: { type: "char(4)", stored: false },
    },
  ],
  flagTypes: { lacking: "SQL Server keeps true and false in bit, which holds nothing but 0 and 1" },
  fineInstant: { type: "datetimeoffset(7)", storage: "instant", value: (iso) => iso },
  countedTimes: YEARS_1_TO_9999,
  fineLocal: { type: "datetime2(7)", storage: "local", value: (iso) => iso },
  times: {
    instant: (s) =>
      `CAST(DATEADD(second, ${s}, CAST('19700101' AS datetime2(0))) AS datetimeoffset(3))`,
    local: (s) => `DATEADD(second, ${s}, CAST('19700101' AS datetime2(0)))`,
    date: (d) => `CAST(DATEADD(day, ${d}, CAST('19700101' AS datetime2(0))) AS date)`,
    read: (c) => c,
    add: (c, days, hours) => `DATEADD(hour, ${hours}, DATEADD(day, ${days}, ${c}))`,
  },
  rangeIndex: (table, index, column) => `CREATE INDEX ${name(index)} ON ${table} (${name(column)})`,
  orderedTable: (table, columns) =>
    `CREATE TABLE ${table} (${columns.map(([column, type], index) => `${name(column)} ${type}${index === 0 ? " NOT NULL PRIMARY KEY" : " NULL"}`).join(", ")})`,
  ...(LIVE ? {} : { statistics: (table: string) => `ANALYZE ${table}` }),
  plan: LIVE ? serverPlan : standInPlan,
  differences: {
    costs: {
      "a wall-clock time moved a day": { text: 150, why: ZONES },
      "a wall-clock time moved 5 times": { text: 150, why: ZONES },
    },
    caseDiffers: {
      letters: /[\u{10000}-\u{10ffff}]/u,
      why: "TRANSLATE replaces the halves SQL Server keeps a character past U+FFFF in, which other characters share",
    },
    normalDoubles:
      "SQL Server's float is documented to hold 0 and numbers from 2.23E-308 up: one nearer zero is sent as 0, though it computes and stores one",
    longestName: { characters: 128, why: "a name is a sysname, an nvarchar(128)" },
    roundsShown: {
      significant: 15,
      why: "SQL Server reads a double as a decimal of 17 digits, not as its shortest one: it is cut to 15 significant figures first",
    },
    refusedNumbers: {
      by: {
        "x * x": ["decimal(38,10)", "money"],
        "x * 2": ["decimal(38,10)"],
      },
      why: "SQL Server cuts the places of a decimal product that needs more than 38 digits, without an error",
    },
    lacks: {
      variance: SPREAD,
      stddev: SPREAD,
      median: PERCENTILES,
      percentile: PERCENTILES,
      "approx-distinct": "APPROX_COUNT_DISTINCT came in SQL Server 2019, and Novi supports 2017",
    },
  },
};

/** A stored text column as a comparison reads it: as Unicode, without a `char`'s padding, by its characters. */
function read(column: string, type: string): string {
  const [own = "", size = ""] = type.split(/[()]/);
  const unicode = own.startsWith("n") ? column : `CAST(${column} AS nvarchar(${size}))`;
  const text = own.endsWith("varchar") ? unicode : `RTRIM(${unicode})`;
  return `(${text} COLLATE Latin1_General_100_BIN2)`;
}

/** A type as the connector's catalog query names it. */
function spelled(
  type: string,
  length: number,
  precision: number,
  scale: number,
  collation: unknown,
): string {
  const collated = typeof collation === "string" ? ` collate ${collation}` : "";
  if (/^n(?:var)?char$/.test(type)) {
    return `${type}(${length === -1 ? "max" : length / 2})${collated}`;
  }
  if (/^(?:var)?char$/.test(type)) return `${type}(${length === -1 ? "max" : length})${collated}`;
  if (/^(?:var)?binary$/.test(type)) return `${type}(${length === -1 ? "max" : length})`;
  if (type === "decimal" || type === "numeric") return `${type}(${precision},${scale})`;
  if (/^(?:time|datetime2|datetimeoffset)$/.test(type)) return `${type}(${scale})`;
  return type;
}
