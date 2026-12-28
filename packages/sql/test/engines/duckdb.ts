import {
  type DuckDBConnection,
  DuckDBInstance,
  type DuckDBPreparedStatement,
} from "@duckdb/node-api";
import { duckdb, type SqlParam } from "../../src/index.ts";
import { compared, explain, type PlanShape, texts } from "../plans.ts";
import { infinities, LOUD_UUID, MOODS, quote, RESULT_CALENDAR, UUIDS } from "./common.ts";
import {
  decimal,
  type Engine,
  type EngineDescriptor,
  FLOAT32,
  FLOAT64,
  float,
  int,
} from "./descriptor.ts";

/** Binds values as the driver does: a whole double past 64 bits as the double it is. */
function bind(prepared: DuckDBPreparedStatement, params: readonly SqlParam[]): void {
  params.forEach((value, index) => {
    if (typeof value === "number" && (value >= 2 ** 63 || value < -(2 ** 63))) {
      prepared.bindDouble(index + 1, value);
    } else {
      prepared.bindValue(index + 1, value);
    }
  });
}

/** Another engine whose statements DuckDB runs, with stand-ins for its functions. */
export interface StandingIn {
  descriptor: EngineDescriptor;
  schema: string;
  /** Why the engine's cases run here (`Engine.standIn`). */
  why: string;
  /** Statements run once as it opens. */
  start: readonly string[];
  /** One of the engine's statements, or the name of one of its types, as DuckDB reads it. */
  written(text: string): string;
}

/** DuckDB, embedded, in UTC, for its own dialect or standing in for another engine. */
export async function openDuckdb(other?: StandingIn): Promise<Engine> {
  const instance = await DuckDBInstance.create(":memory:", { TimeZone: "UTC" });
  const connection: DuckDBConnection = await instance.connect();
  const descriptor = other?.descriptor ?? DUCKDB;
  const schema = other?.schema ?? "main";
  const written = other?.written ?? ((text: string) => text);
  for (const statement of other?.start ?? []) await connection.run(statement);
  return {
    id: descriptor.id,
    name: descriptor.id,
    dialect: descriptor.dialect,
    descriptor,
    standIn: other?.why,
    inProcess: true,
    async create(table, columns, rows) {
      const name = `${quote(schema)}.${quote(table)}`;
      await connection.run(
        `CREATE TABLE ${name} (${columns.map(([c, t]) => `${quote(c)} ${written(t)}`).join(", ")})`,
      );
      const values = columns
        .map(([, t], index) => `CAST($${index + 1} AS ${written(t).split(" COLLATE ")[0]})`)
        .join(", ");
      for (const row of rows) {
        const prepared = await connection.prepare(`INSERT INTO ${name} VALUES (${values})`);
        bind(prepared, row);
        await prepared.run();
        prepared.destroySync();
      }
    },
    async names(text, params = []) {
      const prepared = await connection.prepare(written(text));
      try {
        bind(prepared, params);
        return (await prepared.run()).columnNames();
      } finally {
        prepared.destroySync();
      }
    },
    async raw(text, params) {
      const prepared = await connection.prepare(written(text));
      bind(prepared, params);
      const reader = await prepared.runAndReadAll();
      prepared.destroySync();
      const kinds = reader.columnTypes().map((type) => String(type));
      // DuckDB can return a timestamp outside the JS Date range.
      // Read it as text as the source driver does, so the result reader
      // gets to decide whether the value is present.
      let rows: unknown[][];
      try {
        rows = reader.getRowsJS();
      } catch (error) {
        if (!(error instanceof Error && error.message.includes("out of range for JS Date")))
          throw error;
        rows = reader
          .getRows()
          .map((row) =>
            row.map((value) =>
              typeof value === "object" && value !== null ? String(value) : value,
            ),
          );
      }
      return rows.map((row) =>
        row.map((value, index) => {
          const kind = kinds[index] ?? "";
          if (value instanceof Date) {
            if (kind === "DATE") return value.toISOString().slice(0, 10);
            if (kind === "TIMESTAMP" || kind.startsWith("TIMESTAMP_"))
              return value.toISOString().slice(0, 23);
            return value.getTime();
          }
          return value;
        }),
      );
    },
    async close() {
      connection.closeSync();
      instance.closeSync();
    },
  };
}

/** Why a time moved in a zone costs DuckDB what it does. */
const DUCKDB_ZONES =
  "its zones' conversions are ICU's, each costing several plain moves, and R2 takes two to show the stored reading as its instant does and two to show the moved one";

export const DUCKDB: EngineDescriptor = {
  id: "duckdb",
  dialect: duckdb,
  languages: [duckdb],
  schema: "main",
  instances: [{ name: "duckdb", open: () => openDuckdb() }],
  keys: {
    blankCalendar: ["300000-01-01", "290000-01-01 00:00:00", "290000-01-01 00:00:00+00"],
    blankEpoch: [8_700_000_000_000, 8_700_000_000_000_000],
    blankEnds: infinities([
      ["DATE", "date"],
      ["TIMESTAMP", "local"],
      ["TIMESTAMP_S", "local"],
      ["TIMESTAMP_MS", "local"],
      ["TIMESTAMP_NS", "local"],
      ["TIMESTAMPTZ", "instant"],
    ]),
    changedGroups: ["VARCHAR"],
    catalog: (engine, table) => engine.raw(`DESCRIBE ${engine.dialect.quoteIdentifier(table)}`, []),
    spellings: [
      ["datetime", "TIMESTAMPTZ", "TIMESTAMP WITH TIME ZONE"],
      ["datetime", "TIMESTAMP_NS", "TIMESTAMP_NS"],
      ["datetime", "TIMESTAMP_MS", "TIMESTAMP_MS"],
      ["datetime", "TIMESTAMP_S", "TIMESTAMP_S"],
      ["decimal", null, "DECIMAL"],
      ["string", null, "BIT", "ENUM"],
    ],
    probes: [
      ["date", "DATE", (n) => `DATE '2000-01-01' + CAST(${n} AS INTEGER)`],
      ["time", "TIME", (n) => `TIME '00:00:00' + ${n} * INTERVAL '1 second'`],
      ["datetime", "TIMESTAMP", (n) => `TIMESTAMP '2000-01-01' + ${n} * INTERVAL '1 second'`],
      [
        "datetime",
        "TIMESTAMPTZ",
        (n) => `TIMESTAMPTZ '2000-01-01 00:00:00+00' + ${n} * INTERVAL '1 second'`,
      ],
      ["string", "UUID", (n) => `CAST(MD5(CAST(${n} AS VARCHAR)) AS UUID)`],
      ["binary", "BLOB", (n) => `encode(CAST(${n} AS VARCHAR))`],
    ],
    index: { explain: "EXPLAIN ANALYZE", analyze: "ANALYZE", read: /Index Scan/ },
    doubles: true,
    numbers: "whole",
    separate: ["UHUGEINT"],
    text: (a, b) => `${a} COLLATE "binary" = ${b} COLLATE "binary"`,
    folded: "VARCHAR COLLATE NOCASE",
    other: { time: "TIME", binary: "BLOB", unknown: "INTERVAL", json: "JSON" },
  },
  types: {
    integer: "INTEGER",
    bigint: "BIGINT",
    double: "DOUBLE",
    text: "VARCHAR",
    shortText: "VARCHAR",
    tag: "VARCHAR",
    boolean: "BOOLEAN",
    date: "DATE",
    wideDate: "DATE",
    instant: "TIMESTAMPTZ",
    commonInstant: "TIMESTAMPTZ",
    local: "TIMESTAMP",
    wideInstant: "TIMESTAMPTZ",
  },
  asDouble: (v) => `CAST(${v} AS DOUBLE)`,
  nullable: (type) => type,
  asText: (c) => `CAST(${c} AS VARCHAR)`,
  decimals: { type: (p, s) => `DECIMAL(${p},${s})`, most: 38, places: 38 },
  numberTypes: [
    int("TINYINT", 8, true),
    int("SMALLINT", 16, true),
    int("INTEGER", 32, true),
    int("BIGINT", 64, true),
    int("HUGEINT", 128, true),
    int("UTINYINT", 8, false),
    int("USMALLINT", 16, false),
    int("UINTEGER", 32, false),
    int("UBIGINT", 64, false),
    int("UHUGEINT", 128, false),
    decimal("DECIMAL(4,1)", 4, 1),
    decimal("DECIMAL(38,10)", 38, 10),
    float("FLOAT", FLOAT32),
    float("DOUBLE", FLOAT64),
  ],
  nonFinite: {
    infinity: "CAST('Infinity' AS DOUBLE)",
    negativeInfinity: "CAST('-Infinity' AS DOUBLE)",
    nan: "CAST('NaN' AS DOUBLE)",
  },
  sequence: (from, to) => ({ from: `range(${from}, ${to + 1})`, n: "range" }),
  textTypes: [
    { name: "mood", type: "ENUM('z', 'a', 'm')", values: MOODS, foreign: ["q"], stored: true },
    { name: "uid", type: "UUID", values: UUIDS, foreign: ["nope", LOUD_UUID], stored: true },
  ],
  flagTypes: { lacking: "DuckDB keeps true and false in BOOLEAN, which holds nothing else" },
  fineInstant: { type: "TIMESTAMPTZ", storage: "instant", value: (iso) => iso },
  countedTimes: RESULT_CALENDAR,
  fineLocal: { type: "TIMESTAMP", storage: "local", value: (iso) => iso },
  times: {
    instant: (s) => `TIMESTAMPTZ '1970-01-01 00:00:00+00' + to_seconds(${s})`,
    local: (s) => `TIMESTAMP '1970-01-01 00:00:00' + to_seconds(${s})`,
    date: (d) => `DATE '1970-01-01' + CAST(${d} AS INTEGER)`,
    read: (c) => c,
    add: (c, days, hours) => `${c} + INTERVAL '${days} days' + INTERVAL '${hours} hours'`,
  },
  rangeIndex: (table, name, column) => `CREATE INDEX ${quote(name)} ON ${table} (${quote(column)})`,
  orderedTable: {
    lacking:
      "DuckDB keeps a table's rows in the order they came: a key is an index beside them, which no sort reads",
  },
  plan: async (engine, request) =>
    duckdbShape(await explain(engine, request, "EXPLAIN (FORMAT JSON)")),
  differences: {
    costs: {
      "count by day": {
        states: 2,
        why: "a date may be infinite, or lie past the last day a result shows, and reads as blank: the days are grouped as stored, then each group read once and those counted with the missing ones",
      },
      "first rows by a double kept in order": {
        aim: 1.6,
        why: "no order is kept: every row is sorted, by the double read as finite",
      },
      "a wall-clock time moved a day": { aim: 20, why: DUCKDB_ZONES },
      "a wall-clock time moved 5 times": { aim: 70, why: DUCKDB_ZONES },
    },
    quantileStep: {
      rule: "weighted",
      why: "DuckDB steps between two values as a · (1 - f) + b · f",
    },
    widerWhole: "DuckDB sums 64-bit whole numbers in HUGEINT",
  },
};

/** DuckDB's plan: a tree of operators, the aggregate's input below it. */
function duckdbShape(rows: unknown[][]): PlanShape {
  interface Node {
    name: string;
    children?: Node[];
    extra_info?: Record<string, unknown>;
  }
  const guard = /isfinite|isinf|isnan/i;
  const shape = { scans: 0, states: 0, perRow: [] as string[], narrowed: [] as string[] };
  const walk = (node: Node, below: boolean) => {
    const name = node.name.trim();
    const info = node.extra_info ?? {};
    if (/SCAN/.test(name)) {
      shape.scans++;
      // A scan's filters are checked against each row group's least and greatest values first.
      shape.narrowed.push(...texts(info.Filters).flatMap(compared));
    }
    const aggregate = /AGGREGATE|GROUP_BY/.test(name);
    if (aggregate) shape.states += texts(info.Aggregates).length;
    // An aggregate's own list reads each row: `sum(#0)` names a column of the input.
    if (below || aggregate) shape.perRow.push(...texts(info).filter((text) => guard.test(text)));
    for (const child of node.children ?? []) walk(child, below || aggregate);
  };
  for (const row of rows) {
    for (const node of JSON.parse(String(row[1])) as Node[]) walk(node, false);
  }
  return shape;
}
