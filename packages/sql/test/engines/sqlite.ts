import { DatabaseSync } from "node:sqlite";
import { SQLITE_FUNCTIONS } from "@novi/core";
import { type SqlParam, sqlite } from "../../src/index.ts";
import { compared, explain, type PlanShape } from "../plans.ts";
import { quote } from "./common.ts";
import { type Engine, type EngineDescriptor, FLOAT64, float, int } from "./descriptor.ts";

/** SQLite, embedded through `node:sqlite`, with every function the driver registers. */
async function open(): Promise<Engine> {
  const db = new DatabaseSync(":memory:");
  // As the SQLite driver does: every function the dialect declares, integers as BigInts.
  const options = { deterministic: true, directOnly: true, useBigIntArguments: true };
  for (const [name, fn] of Object.entries(SQLITE_FUNCTIONS.scalar)) {
    db.function(name, options, fn as never);
  }
  for (const [name, aggregate] of Object.entries(SQLITE_FUNCTIONS.aggregate)) {
    db.aggregate(name, { ...options, ...aggregate } as never);
  }
  // SQLite stores true and false as 1 and 0.
  const stored = (value: SqlParam) => (typeof value === "boolean" ? (value ? 1 : 0) : value);
  return {
    id: "sqlite",
    name: "sqlite",
    dialect: sqlite,
    descriptor: SQLITE,
    inProcess: true,
    async names(text, params = []) {
      const statement = db.prepare(text);
      statement.all(...(params as never[]));
      return statement.columns().map((column) => column.name);
    },
    async raw(text, params, kinds) {
      const statement = db.prepare(text);
      statement.setReturnArrays(true);
      // Whole numbers as BigInts, as the driver reads and binds them.
      statement.setReadBigInts(true);
      const bound = params.map((value, index) =>
        kinds?.[index] === "integer" && typeof value === "number" && Number.isSafeInteger(value)
          ? BigInt(value)
          : value,
      );
      return statement.all(...(bound as never[])) as unknown as unknown[][];
    },
    async create(table, columns, rows) {
      const name = quote(table);
      db.exec(`CREATE TABLE ${name} (${columns.map(([c, t]) => `${quote(c)} ${t}`).join(", ")})`);
      const insert = db.prepare(
        `INSERT INTO ${name} VALUES (${columns.map(() => "?").join(", ")})`,
      );
      for (const row of rows) insert.run(...(row.map(stored) as never[]));
    },
    async close() {
      db.close();
    },
  };
}

const BLANKS =
  "SQLite keeps a blank as text in a column of numbers: each number read is compared with the empty text, so that a blank is missing";

export const SQLITE: EngineDescriptor = {
  id: "sqlite",
  dialect: sqlite,
  languages: [sqlite],
  schema: null,
  instances: [{ name: "sqlite", open }],
  // Times are text, as SQLite keeps them.
  keys: {
    blankCalendar: ["bad", "bad", "bad"],
    clockType: "DATETIME",
    blankEpoch: ["bad", "bad"],
    catalog: (engine, table) => engine.raw("SELECT name,type FROM pragma_table_info(?)", [table]),
    spellings: [
      ["integer", "integer", "BIGINT", "INT"],
      ["string", "text", "CLOB", "VARCHAR(20)"],
      ["boolean", "flag", "BOOLEAN", "BOOL"],
      ["float", "double", "FLOAT", "DOUBLE", "DOUBLE PRECISION"],
      ["datetime", "DATETIME", "TIMESTAMP"],
      ["date", "date", "DATE"],
      ["decimal", null, "NUMERIC", "DECIMAL(8,2)"],
      ["binary", null, "BLOB"],
    ],
    changedGroups: ["DATETIME", "DATE", "TEXT", "BOOLEAN", "BOOL", ["boolean", "INTEGER"]],
    probes: [
      ["date", "DATE", (n) => `date('2000-01-01',${n} || ' days')`],
      ["datetime", "DATETIME", (n) => `datetime('2000-01-01',${n} || ' seconds')`],
    ],
    index: { explain: "EXPLAIN QUERY PLAN", analyze: "ANALYZE", read: /SEARCH .*INDEX ix_key/ },
    doubles: true,
    numbers: "whole",
    text: (a, b) => `((${a} COLLATE BINARY = ${b}) AND (+${a} COLLATE BINARY = +${b}))`,
    binaryStorage: true,
    folded: "TEXT COLLATE NOCASE",
    other: { date: "DATE", json: "JSON" },
  },
  types: {
    integer: "INTEGER",
    bigint: "INTEGER",
    double: "REAL",
    text: "TEXT",
    shortText: "TEXT",
    tag: "TEXT",
    boolean: "INTEGER",
    date: "TEXT",
    wideDate: "TEXT",
    instant: "TEXT",
    commonInstant: "TEXT",
    local: "TEXT",
    wideInstant: "TEXT",
  },
  asDouble: (v) => `CAST(${v} AS REAL)`,
  nullable: (type) => type,
  asText: (c) => `CAST(${c} AS TEXT)`,
  decimals: {
    type: (p, s) => `DECIMAL(${p},${s})`,
    most: 15,
    places: 15,
    inexact:
      "SQLite keeps a DECIMAL column's values as whole numbers of 64 bits or as doubles (numeric affinity)",
  },
  numberTypes: [int("INTEGER", 64, true), float("REAL", FLOAT64)],
  nonFinite: {
    infinity: "9e999",
    negativeInfinity: "-9e999",
    nan: { lacking: "SQLite stores not a number as missing" },
  },
  sequence: (from, to) => ({
    with: `WITH RECURSIVE seq(n) AS (SELECT ${from} UNION ALL SELECT n + 1 FROM seq WHERE n < ${to})`,
    from: "seq",
    n: "n",
  }),
  textTypes: [
    // A name SQLite does not know has a number's affinity, which keeps "7" and "2.5" as numbers.
    {
      name: "label",
      type: "STRING",
      values: ["pear", "7", null, "2.5"],
      foreign: ["07", "7.0", " 7"],
      stored: false,
    },
  ],
  flagTypes: {
    lacking:
      "Not described for SQLite: it keeps true and false as the whole numbers 1 and 0, in a type of no kind of its own",
  },
  // Text, which its driver reports for a type named for times (`DATETIME`).
  fineInstant: { type: "DATETIME", storage: "iso-text", value: (iso) => iso },
  fineLocal: { lacking: "SQLite's times are text, which its driver reads one way (`fineInstant`)" },
  times: {
    instant: (s) => `STRFTIME('%Y-%m-%dT%H:%M:%fZ', ${s}, 'unixepoch')`,
    local: (s) => `STRFTIME('%Y-%m-%d %H:%M:%S', ${s}, 'unixepoch')`,
    date: (d) => `DATE(${d} * 86400, 'unixepoch')`,
    read: (c) => c,
    add: (c, days, hours) =>
      `STRFTIME('%Y-%m-%dT%H:%M:%fZ', ${c}, '+${days} days', '+${hours} hours')`,
  },
  rangeIndex: (table, name, column) => `CREATE INDEX ${quote(name)} ON ${table} (${quote(column)})`,
  orderedTable: (table, columns) =>
    `CREATE TABLE ${table} (${columns.map(([name, type], index) => `${quote(name)} ${type}${index === 0 ? " PRIMARY KEY" : ""}`).join(", ")})`,
  plan: async (engine, request) =>
    sqliteShape(
      await explain(engine, request, "EXPLAIN"),
      await explain(engine, request, "EXPLAIN QUERY PLAN"),
    ),
  differences: {
    costs: {
      "count by day": {
        states: 2,
        why: "a column of dates may hold text that names no day, which reads as blank: the days are grouped as stored, then each group read once and those that name none counted with the missing ones",
      },
      "ratio of two sums": { aim: 1.4, why: BLANKS },
      margin: { aim: 1.4, why: BLANKS },
      growth: { aim: 1.4, why: BLANKS },
      "weighted average": { aim: 1.45, why: BLANKS },
      "grouped sum": { aim: 1.8, why: BLANKS },
      "join on an integer": { aim: 1.5, why: BLANKS },
      "three days": {
        aim: 4,
        why: "SQLite can store unreadable text between two indexed dates. Each matching day must still pass a calendar check.",
      },
      "an hour a clock change repeats": {
        unnarrowed: "its instants are ISO text, read as R1 says, never as a range of the text",
        untimed:
          "its instants are ISO text, each read as R1 says: a filter on them reads every row",
        why: "SQLite keeps instants as ISO text",
      },
      "first rows by a double kept in order": {
        tables: 4,
        aim: 3.2,
        why: "SQLite reads the missing values as three ranges of its key; the first 100 rows of each branch sorted again take a few hundredths of a millisecond, against the first 100 of the key",
      },
      "first groups by a double kept in order": {
        tables: 6,
        aim: 3.6,
        why: "SQLite reads the missing values as three ranges of its key; the first groups' rows and the missing ones grouped and sorted again take a few hundredths of a millisecond, against the first 100 entries of the key",
      },
      "a wall-clock time moved a day": {
        aim: 4.5,
        why: "SQLite moves a time in a zone by two functions Novi gives it",
      },
      "a wall-clock time moved 5 times": {
        aim: 11,
        why: "SQLite moves a time in a zone by two functions Novi gives it",
      },
    },
    lacks: {
      median: "SQLite has no aggregate that sorts a group's values",
      percentile: "SQLite has no aggregate that sorts a group's values",
      "approx-distinct": "SQLite has no approximate count of distinct values",
    },
  },
};

/**
 * SQLite's bytecode: the rows are read in the loop from its first `Rewind`
 * (or `SorterSort`, for groups) to the last `AggStep`; what follows it runs
 * once for each group. A check is `NULLIF` of a value and an infinity, or a
 * comparison with one.
 */
function sqliteShape(program: unknown[][], plan: unknown[][]): PlanShape {
  const ops = program.map((row) => ({
    address: Number(row[0]),
    opcode: String(row[1]),
    p1: Number(row[2]),
    p2: Number(row[3]),
    p3: Number(row[4]),
    p4: row[5] === null ? "" : String(row[5]),
  }));
  const infinities = new Set(
    ops.filter((op) => op.opcode === "Real" && /^-?inf$/i.test(op.p4)).map((op) => op.p2),
  );
  const isCheck = (op: (typeof ops)[number]) =>
    (op.opcode === "Function" && /^nullif\(/i.test(op.p4) && infinities.has(op.p2 + 1)) ||
    (/^(Eq|Ne|Lt|Le|Gt|Ge)$/.test(op.opcode) && (infinities.has(op.p1) || infinities.has(op.p3)));
  const steps = ops.filter((op) => op.opcode === "AggStep");
  const first = ops.find((op) => op.opcode === "Rewind" || op.opcode === "SorterSort");
  const last = steps.at(-1)?.address ?? -1;
  const perRow = ops
    .filter((op) => first !== undefined && op.address > first.address && op.address < last)
    .filter(isCheck)
    .map((op) => `${op.opcode} ${op.p4}`.trim());
  const states = new Set(steps.map((op) => op.p3)).size;
  // A subquery's rows read again (`SCAN b3` of `CO-ROUTINE b3`) are no table's.
  const subqueries = new Set(
    plan.map((row) => /^(?:CO-ROUTINE|MATERIALIZE) (\S+)/.exec(String(row[3]))?.[1]),
  );
  const scans = plan.filter((row) => {
    const read = /^(?:SCAN|SEARCH) (\S+)/.exec(String(row[3]));
    return read !== null && !subqueries.has(read[1]);
  }).length;
  // `SEARCH facts USING INDEX facts_at (at>? AND at<?)`: what the index is read by.
  const narrowed = plan
    .map((row) => /^SEARCH .* INDEX \w+ \((.*)\)$/.exec(String(row[3]))?.[1] ?? "")
    .flatMap(compared);
  return { scans, states, perRow, narrowed };
}
