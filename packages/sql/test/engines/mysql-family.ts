import mysql2 from "mysql2/promise";
import type { Dialect } from "../../src/index.ts";
import { explain, type PlanRequest, type PlanShape, texts } from "../plans.ts";
import { MOODS, OWN_SCHEMA } from "./common.ts";
import {
  decimal,
  type Engine,
  type EngineDescriptor,
  type FineTime,
  FLOAT32,
  FLOAT64,
  type FlagType,
  float,
  int,
  type NumberType,
  type TextType,
  type TimeSql,
} from "./descriptor.ts";

/** A name quoted as the MySQL family quotes one. */
const name = (identifier: string) => `\`${identifier.replaceAll("`", "``")}\``;

/**
 * An engine of the MySQL family in a database of this process's own,
 * dropped when it closes. Statements run as the drivers run them: prepared,
 * with the dialect's session settings, times and large numbers as text.
 * `extra` are settings of the test's own connection, for what the tests
 * make there (not what the driver sets).
 */
export async function openFamily(
  descriptor: EngineDescriptor,
  dialect: Dialect,
  server: mysql2.ConnectionOptions,
  extra: Readonly<Record<string, string | number>> = {},
): Promise<Engine> {
  const connection = await mysql2.createConnection({
    ...server,
    charset: "utf8mb4",
    dateStrings: true,
    supportBigNumbers: true,
    bigNumberStrings: true,
    decimalNumbers: false,
    jsonStrings: true,
    timezone: "Z",
    rowsAsArray: true,
    maxPreparedStatements: 64,
  });
  const settings = [...Object.entries(dialect.session?.settings ?? {}), ...Object.entries(extra)];
  await connection.query(
    `SET ${settings.map(([setting]) => `${setting} = ?`).join(", ")}`,
    settings.map(([, value]) => value),
  );
  await connection.query(`DROP DATABASE IF EXISTS ${name(OWN_SCHEMA)}`);
  await connection.query(`CREATE DATABASE ${name(OWN_SCHEMA)}`);
  // ISO 8601 instants as the server reads them: UTC readings, the session being in UTC.
  const instant = /^(\d{4}-\d\d-\d\d)T([0-9:.]+)Z$/;
  return {
    id: descriptor.id,
    name: descriptor.id,
    dialect,
    descriptor,
    inProcess: false,
    async create(table, columns, rows) {
      const full = `${name(OWN_SCHEMA)}.${name(table)}`;
      // NULL, or a TIMESTAMP would take the current time for a missing value.
      await connection.query(
        `CREATE TABLE ${full} (${columns.map(([c, t]) => `${name(c)} ${t} NULL`).join(", ")})`,
      );
      if (rows.length === 0) return;
      const tuples = rows.map(() => `(${columns.map(() => "?").join(", ")})`);
      const times = columns.map(([, type]) => /^(?:timestamp|datetime)/i.test(type));
      const values = rows.flatMap((row) =>
        row.map((value, index) =>
          typeof value === "string" && times[index] ? value.replace(instant, "$1 $2") : value,
        ),
      );
      await connection.query(`INSERT INTO ${full} VALUES ${tuples.join(", ")}`, values);
    },
    async names(text, params = []) {
      const [, fields] = await connection.execute({ sql: text, values: [...params] });
      return fields.map((field) => field.name);
    },
    async raw(text, params) {
      const [rows] = await connection.execute({
        sql: text,
        values: [...params],
        rowsAsArray: true,
      });
      return Array.isArray(rows) ? (rows as unknown[][]) : [];
    },
    async close() {
      await connection.query(`DROP DATABASE IF EXISTS ${name(OWN_SCHEMA)}`);
      await connection.end();
    },
  };
}

/** The family's column types: text in `utf8mb4`, under a collation that ignores case. */
export const FAMILY_TYPES: EngineDescriptor["types"] = {
  integer: "int",
  bigint: "bigint",
  double: "double",
  text: "varchar(255) character set utf8mb4 collate utf8mb4_unicode_ci",
  shortText: "varchar(20)",
  tag: "varchar(255) character set utf8mb4 collate utf8mb4_unicode_ci",
  boolean: "tinyint(1)",
  date: "date",
  wideDate: "date",
  instant: "timestamp(3)",
  commonInstant: "timestamp(3)",
  local: "datetime(3)",
  // Its TIMESTAMP ends in 2038: a DATETIME holds an instant's UTC reading to 9999.
  wideInstant: "datetime(3)",
};

/** The family's number types. */
export const FAMILY_NUMBERS: readonly NumberType[] = [
  int("tinyint", 8, true),
  int("smallint", 16, true),
  int("mediumint", 24, true),
  int("int", 32, true),
  int("bigint", 64, true),
  int("tinyint unsigned", 8, false),
  int("smallint unsigned", 16, false),
  int("mediumint unsigned", 24, false),
  int("int unsigned", 32, false),
  int("bigint unsigned", 64, false),
  decimal("decimal(4,1)", 4, 1),
  decimal("decimal(38,10)", 38, 10),
  decimal("decimal(65,30)", 65, 30),
  float("float", FLOAT32),
  float("double", FLOAT64),
];

/** Why a table of the family holds no double that is not finite. */
export const FINITE_DOUBLES =
  "DOUBLE holds neither an infinity nor not a number: inserting one is an error";

/**
 * The MySQL family's text columns: an `ENUM` and a `SET`, and text in older
 * character sets under collations that ignore case, accents, and trailing
 * spaces, all compared by code point. A driver names a table column's type
 * with its character set and collation; a native question's result column
 * has no such name, so a filter compares its text.
 */
export const FAMILY_TEXT_TYPES: TextType[] = [
  {
    name: "mood",
    type: "enum('z','a','m') character set utf8mb4 collate utf8mb4_unicode_ci",
    values: MOODS,
    foreign: ["q", "Z", "z "],
    stored: true,
    native: { type: "text", stored: false },
  },
  {
    name: "moods",
    type: "set('z','a','m') character set utf8mb4 collate utf8mb4_unicode_ci",
    values: MOODS,
    foreign: ["q", "A", "a,z"],
    stored: true,
    native: { type: "text", stored: false },
  },
  {
    name: "old",
    type: "varchar(20) character set latin1 collate latin1_swedish_ci",
    values: ["Ab", "ab", "?", null],
    // An emoji is "?" in latin1, and the collation ignores case and trailing spaces.
    foreign: ["\u{1F600}", "AB", "ab "],
    stored: true,
    native: { type: "text", stored: false },
  },
  {
    name: "three",
    type: "varchar(20) character set utf8mb3 collate utf8mb3_general_ci",
    values: ["\u00c9a", "\u00e9a", "e", null],
    foreign: ["ea", "\u{1F600}"],
    stored: true,
    native: { type: "text", stored: false },
  },
];

/**
 * The family's columns offered as true or false that hold numbers: a
 * `TINYINT(1)` any small whole number, a `BIT(1)` 0 or 1.
 */
export const FAMILY_FLAG_TYPES: FlagType[] = [
  { sql: "tinyint(1)", values: [0, 1, 2, -1, null] },
  { sql: "bit(1)", values: [0, 1, null] },
];

/**
 * What the family's dialects refuse before it runs, as a number past what
 * the server holds: the servers multiply and add decimals by their
 * declared digits, in nine words of nine digits, and drop digits where a
 * result needs more; and a result past 65 digits that a select passes on
 * becomes the type's largest value, without an error. So a `DECIMAL(38,
 * 10)` or a `DECIMAL(65, 30)` squared, and a `DECIMAL(65, 30)` doubled,
 * moved by one, or totalled, whatever its values, is not computed
 * (`dialects/mysql-exact.ts`). Everything else of theirs is exact.
 */
export const FAMILY_REFUSED_NUMBERS = {
  by: {
    "x * x": ["decimal(38,10)", "decimal(65,30)"],
    "x + 1": ["decimal(65,30)"],
    "x - 1": ["decimal(65,30)"],
    "x + x": ["decimal(65,30)"],
    "x * 2": ["decimal(65,30)"],
    sum: ["decimal(65,30)"],
  },
  why: "the servers drop digits of decimals they multiply or add past their declared digits, and a result past 65 digits becomes the type's largest value without an error",
};

/**
 * MariaDB and MySQL map case by the tables of a collation fixed by name:
 * MariaDB by Unicode 5.2's, MySQL by 9.0's, the newest each has on every
 * version Novi supports. A letter Unicode gave a case later, or whose other
 * case is one, keeps its case there: MariaDB leaves `Ɦ` (Unicode 6.1) as it
 * is, so `contains("Ɦ", "ɦ")` ignoring case is false; MySQL leaves
 * Georgian's `ა` as it is (its capital arrived in Unicode 11). MariaDB's
 * list is what a MariaDB 10.6 server gives; MySQL's is worked out from the
 * Unicode versions each letter's case arrived in, and checked only on a
 * MySQL server. A newer Node, with newer tables, adds letters to both.
 */
export const MARIADB_CASE = {
  letters:
    /[\u019b\u025c\u0261\u0264-\u0266\u026a\u026c\u0282\u0287\u029d\u029e\u037f\u03f3\u0526-\u052f\u10c7\u10cd\u10d0-\u10fa\u10fd-\u10ff\u13a0-\u13f5\u13f8-\u13fd\u1c80-\u1c8a\u1c90-\u1cba\u1cbd-\u1cbf\u1d8e\u2c2f\u2c5f\u2cf2\u2cf3\u2d27\u2d2d\ua660\ua661\ua698-\ua69b\ua78d\ua790-\ua794\ua796-\ua7ae\ua7b0-\ua7dc\ua7f5\ua7f6\uab53\uab70-\uabbf\u{104b0}-\u{104d3}\u{104d8}-\u{104fb}\u{10570}-\u{105bc}\u{10c80}-\u{10cb2}\u{10cc0}-\u{10cf2}\u{10d50}-\u{10d85}\u{118a0}-\u{118df}\u{16e40}-\u{16e7f}\u{16ea0}-\u{16ed3}\u{1e900}-\u{1e943}]/u,
  why: "MariaDB maps case by Unicode 5.2's tables (the utf8mb4_unicode_520_ci collation)",
};

/** MySQL's letters, as `MARIADB_CASE` says. */
export const MYSQL_CASE = {
  letters:
    /[\u019b\u0264\u0282\u10d0-\u10fa\u10fd-\u10ff\u1c89\u1c8a\u1c90-\u1cba\u1cbd-\u1cbf\u1d8e\u2c2f\u2c5f\ua794\ua7b8-\ua7dc\ua7f5\ua7f6\u{10570}-\u{105bc}\u{10d50}-\u{10d85}\u{16e40}-\u{16e7f}\u{16ea0}-\u{16ed3}]/u,
  why: "MySQL maps case by Unicode 9.0's tables (the utf8mb4_0900_bin collation)",
};

/** A family engine's wall-clock readings to the microsecond. */
export const FAMILY_FINE_LOCAL: FineTime = {
  type: "datetime(6)",
  storage: "local",
  value: (iso) => iso,
};

/** A family engine's instants to the microsecond. */
export const FAMILY_FINE_INSTANT: FineTime = {
  type: "timestamp(6)",
  storage: "instant",
  value: (iso) => iso,
};

/** The family's SQL for times; its sessions' zone is UTC. */
export const FAMILY_TIMES: TimeSql = {
  instant: (s) => `FROM_UNIXTIME(${s})`,
  local: (s) => `FROM_UNIXTIME(${s})`,
  date: (d) => `DATE '1970-01-01' + INTERVAL ${d} DAY`,
  read: (c) => c,
  add: (c, days, hours) => `${c} + INTERVAL ${days} DAY + INTERVAL ${hours} HOUR`,
};

/** The family's index of a column. */
export const familyIndex = (table: string, index: string, column: string): string =>
  `CREATE INDEX ${name(index)} ON ${table} (${name(column)})`;

/** The family's table kept in its key's order. */
export const familyOrderedTable = (table: string, columns: readonly [string, string][]): string =>
  `CREATE TABLE ${table} (${columns.map(([column, type], index) => `${name(column)} ${type}${index === 0 ? " PRIMARY KEY" : ""}`).join(", ")})`;

/** The family's plan. */
export const familyPlan = async (engine: Engine, request: PlanRequest): Promise<PlanShape> =>
  mysqlShape(await explain(engine, request, "EXPLAIN FORMAT=JSON"));

/**
 * Why a time moved in a zone costs the family what it does: it converts
 * from UTC alone, checking the offsets either side of each reading, and
 * computes each copy of a repeated part.
 */
export const FAMILY_ZONES =
  "it converts from UTC alone, checking the offsets either side of each reading, and computes each copy of a repeated part";

/** MariaDB's and MySQL's plan: the tables read, the parts of an index read by a range, and nothing of expressions. */
function mysqlShape(rows: unknown[][]): PlanShape {
  let scans = 0;
  const narrowed: string[] = [];
  const walk = (value: unknown) => {
    if (Array.isArray(value)) value.forEach(walk);
    else if (value !== null && typeof value === "object") {
      const table = value as {
        table_name?: unknown;
        access_type?: unknown;
        materialized_from_subquery?: unknown;
        used_key_parts?: unknown;
      };
      // MariaDB names what it materialized `<derived2>`; MySQL gives its alias, and the select beside it.
      const read = typeof table.table_name === "string" && !table.table_name.startsWith("<");
      if (read && table.materialized_from_subquery === undefined) scans++;
      if (table.access_type === "range") narrowed.push(...texts(table.used_key_parts));
      Object.values(value).forEach(walk);
    }
  };
  walk(JSON.parse(String(rows[0]?.[0])));
  return { scans, narrowed };
}

/** Exact comparisons expected on both products. */
export const FAMILY_KEYS: EngineDescriptor["keys"] = {
  blankCalendar: ["0000-00-00", "0000-00-00 00:00:00", "0000-00-00 00:00:00"],
  blankEpoch: [300_000_000_000, 300_000_000_000_000],
  async catalog(engine, table) {
    const rows = await engine.raw(
      "SELECT column_name,column_type,character_set_name,collation_name FROM information_schema.columns WHERE table_schema=? AND table_name=?",
      [OWN_SCHEMA, table],
    );
    return rows.map(([name, type, charset, collation]) => [
      name,
      charset ? `${type} character set ${charset} collate ${collation}` : type,
    ]);
  },
  spellings: [
    [
      "integer",
      "integer",
      "tinyint(4)",
      "smallint(6)",
      "mediumint(9)",
      "int(11)",
      "bigint(20)",
      "tinyint(3) unsigned",
      "smallint(5) unsigned",
      "mediumint(8) unsigned",
      "int(10) unsigned",
      "bigint(20) unsigned",
    ],
    ["integer", null, "year", "bit(2)"],
    ["string", null, "char", "enum", "set", "varchar"],
    ["binary", null, "varbinary", "blob", "binary"],
    [
      "string",
      "text",
      "text",
      "varchar(20) character set utf8mb4 collate utf8mb4_general_ci",
      "varchar(20) character set latin1 collate latin1_swedish_ci",
      "varchar(20) character set utf8mb4 collate utf8mb4_unicode_ci",
    ],
    ["datetime", "timestamp", "timestamp"],
    ["datetime", "datetime", "datetime"],
    ["time", "time", "time(6)"],
    ["json", null, "longtext character set utf8mb4 collate utf8mb4_bin"],
  ],
  changedGroups: ["tinyint(1)"],
  probes: [
    ["date", "date", (n) => `DATE_ADD('2000-01-01', INTERVAL ${n} DAY)`],
    ["time", "time", (n) => `SEC_TO_TIME(${n})`],
    ["datetime", "datetime(3)", (n) => `DATE_ADD('2000-01-01', INTERVAL ${n} SECOND)`],
    ["datetime", "timestamp(3)", (n) => `DATE_ADD('2000-01-01', INTERVAL ${n} SECOND)`],
    ["binary", "varbinary(16)", (n) => `CAST(${n} AS BINARY)`],
  ],
  index: { explain: "EXPLAIN", analyze: "ANALYZE TABLE", read: /[a-z_]*ref ix_key ix_key/i },
  numbers: "exact",
  text: (a, b, fieldType, keyType) => {
    const exact = `CAST(CONVERT(${a} USING utf8mb4) AS BINARY) = CAST(CONVERT(${b} USING utf8mb4) AS BINARY)`;
    return fieldType?.split(" character set ")[1] === keyType?.split(" character set ")[1] &&
      fieldType?.includes("character set utf8")
      ? `(${a} = ${b} AND ${exact})`
      : exact;
  },
  strings: ["old", "three"],
  other: { time: "time", binary: "varbinary(16)", json: "json" },
};
