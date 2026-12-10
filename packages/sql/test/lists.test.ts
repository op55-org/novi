import type { ColumnInfo, Expr, RelationInfo, StructuredQuery } from "@novi/core";
import { call, col, isNoviError, lit, metadataFrom, parseTime } from "@novi/core";
import { resolve } from "@novi/query";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type CompiledQuery, compile, type SqlParam } from "../src/index.ts";
import { type Engine, openEngines } from "./engines.ts";
import { DATASOURCE, type EngineId, SCHEMAS } from "./fixtures.ts";

/**
 * A list of choices (`in`) matches a value equal to one of them, compared
 * exactly, the same on every engine. A choice that cannot be a value of
 * the column's type (a fraction against whole numbers, a number past the
 * type's range, more places than a decimal keeps) matches nothing, and the
 * rest of the list still applies. ClickHouse binds a list as one array in
 * the column's own type, so it is one parameter whatever its length.
 */

/**
 * A whole-number, a decimal, and a double column type of each engine.
 * InfluxDB stores no decimals: its `d` is a double, and the decimal cases
 * are not asked of it.
 */
const TYPES: Record<EngineId, { whole: string; decimal: string | null; double: string }> = {
  sqlite: { whole: "INTEGER", decimal: "DECIMAL(19,4)", double: "REAL" },
  duckdb: { whole: "BIGINT", decimal: "DECIMAL(19,4)", double: "DOUBLE" },
  postgres: { whole: "bigint", decimal: "numeric(19,4)", double: "double precision" },
  redshift: { whole: "bigint", decimal: "numeric(19,4)", double: "double precision" },
  clickhouse: { whole: "Int64", decimal: "Decimal(19, 4)", double: "Float64" },
  mariadb: { whole: "bigint", decimal: "decimal(19,4)", double: "double" },
  mysql: { whole: "bigint", decimal: "decimal(19,4)", double: "double" },
  influxdb: { whole: "Int64", decimal: null, double: "Float64" },
};

/** Rows: id, a whole number, a decimal, a double. */
const ROWS: SqlParam[][] = [
  [1, "9007199254740993", "1.0001", 0.1],
  [2, "9007199254740995", "2.5", 2],
  [3, "1", "123456789012345.6789", 9007199254740992],
  [4, "-1", "-0.0001", -1.5],
  [5, null, null, null],
];

/** An identifier's column type: ClickHouse's 32 bits, InfluxDB's 64. */
const idType = (engine: EngineId): string =>
  engine === "clickhouse" ? "Int32" : engine === "influxdb" ? "Int64" : "integer";

let engines: Engine[] = [];
beforeAll(async () => {
  engines = await openEngines();
  for (const engine of engines) {
    const { whole, decimal, double } = TYPES[engine.id];
    await engine.create(
      "choices",
      [
        ["id", idType(engine.id)],
        ["w", whole],
        ["d", decimal ?? double],
        ["f", double],
      ],
      ROWS.map((row): SqlParam[] =>
        decimal === null ? [row[0], row[1], row[3], row[3]].map((value) => value ?? null) : row,
      ),
    );
  }
}, 300_000);
afterAll(async () => {
  for (const engine of engines) await engine.close();
});

const column = (
  name: string,
  baseType: ColumnInfo["baseType"],
  databaseType: string,
  temporalStorage: ColumnInfo["temporalStorage"] = null,
): ColumnInfo => ({
  name,
  displayName: name,
  baseType,
  databaseType,
  semanticType: null,
  temporalStorage,
  primaryKey: name === "id",
  foreignKey: null,
  visibility: "visible",
  display: null,
  fingerprint: null,
});

function relation(engine: EngineId): RelationInfo {
  const { whole, decimal, double } = TYPES[engine];
  return {
    schema: SCHEMAS[engine],
    name: "choices",
    displayName: "choices",
    columns: [
      column("id", "integer", idType(engine)),
      column("w", "integer", whole),
      decimal === null ? column("d", "float", double) : column("d", "decimal", decimal),
      column("f", "float", double),
    ],
  };
}

/** A question on one table keeping the rows a filter keeps, by id. */
function filtered(engine: Engine, table: string, filter: Expr): StructuredQuery {
  return {
    type: "structured",
    version: 1,
    datasourceId: DATASOURCE,
    source: { type: "table", schema: SCHEMAS[engine.id], table },
    stages: [
      { filters: [filter], fields: [col("id")], orderBy: [{ by: col("id"), direction: "asc" }] },
    ],
  } as unknown as StructuredQuery;
}

/** The ids of the rows a filter keeps, on `engine`, and the statement that found them. */
async function kept(
  engine: Engine,
  relations: RelationInfo[],
  query: StructuredQuery,
): Promise<{ ids: number[]; compiled: CompiledQuery }> {
  const resolved = resolve(query, metadataFrom(relations));
  expect(resolved.diagnostics).toEqual([]);
  const compiled = compile(resolved, engine.dialect, { reportTimeZone: "UTC", weekStart: 1 });
  const { text, params, kinds } = compiled.request;
  const rows = await engine.raw(text, params, kinds);
  return { ids: rows.map((row) => Number(row[0])), compiled };
}

const exact = (text: string) => lit(text, "number");

/**
 * Lists of choices, and the rows each keeps on every engine. SQLite refuses
 * a number it cannot hold (a whole number past 64 bits, more digits with a
 * fraction than a double keeps) before it runs, whatever it is compared with.
 */
const CASES: { name: string; filter: Expr; ids: number[]; sqliteCannotHold?: true }[] = [
  {
    name: "two identifiers past 2^53, compared exactly",
    filter: call("in", [col("w"), exact("9007199254740993"), exact("9007199254740995")]),
    ids: [1, 2],
  },
  {
    name: "one identifier past 2^53 beside the double that rounds it",
    filter: call("in", [col("w"), exact("9007199254740995"), exact("9007199254740992")]),
    ids: [2],
  },
  {
    name: "a fraction against whole numbers, beside choices that match",
    filter: call("in", [col("w"), exact("1.5"), exact("1.000"), lit(-1), lit(0.5)]),
    ids: [3, 4],
  },
  {
    name: "numbers past the type against whole numbers, beside a choice that matches",
    filter: call("in", [
      col("w"),
      exact("99999999999999999999999"),
      exact("-99999999999999999999999"),
      exact("9223372036854775808"),
      exact("9007199254740993"),
    ]),
    ids: [1],
    sqliteCannotHold: true,
  },
  {
    name: "a missing choice against whole numbers",
    filter: call("in", [col("w"), lit(null), exact("9007199254740993"), exact("2.5")]),
    ids: [1, 5],
  },
  {
    name: "decimals: equal with trailing zeros, not with more places",
    filter: call("in", [col("d"), exact("1.00010"), exact("2.50001"), exact("-0.0001"), lit(2.5)]),
    ids: [1, 2, 4],
  },
  {
    name: "decimals: past the type, and with more digits than a double keeps",
    filter: call("in", [
      col("d"),
      exact("123456789012345.67890"),
      exact("1234567890123456789"),
      exact("1.00010"),
    ]),
    ids: [1, 3],
    sqliteCannotHold: true,
  },
  {
    name: "decimals: a whole number and doubles",
    filter: call("in", [col("d"), lit(0.1), exact("2"), lit(-0.0001)]),
    ids: [4],
  },
  {
    name: "doubles: exact choices as the doubles nearest them",
    filter: call("in", [col("f"), exact("0.1"), exact("9007199254740993"), exact("-1.5"), lit(2)]),
    ids: [1, 2, 3, 4],
  },
  {
    name: "doubles: one exact choice as the double nearest it",
    filter: call("=", [col("f"), exact("9007199254740993")]),
    ids: [3],
  },
  {
    name: "doubles: a double is not less than the double nearest a number",
    filter: call("<", [col("f"), exact("9007199254740993")]),
    ids: [1, 2, 4],
  },
];

describe("a list of choices", () => {
  for (const { name, filter, ids, sqliteCannotHold } of CASES) {
    it(`${name}, on every engine`, async () => {
      for (const engine of engines) {
        if (name.startsWith("decimals") && TYPES[engine.id].decimal === null) continue;
        const query = filtered(engine, "choices", filter);
        if (engine.id === "sqlite" && sqliteCannotHold) {
          await expect(kept(engine, [relation(engine.id)], query)).rejects.toThrow(
            /^SQLite cannot hold the number .* exactly/,
          );
          continue;
        }
        const { ids: found, compiled } = await kept(engine, [relation(engine.id)], query);
        expect({ engine: engine.id, ids: found }).toEqual({ engine: engine.id, ids });
        // ClickHouse binds a list as one value, whatever its length.
        if (engine.id === "clickhouse" && filter.type === "call" && filter.fn === "in") {
          expect(compiled.request.params.length).toBe(1);
        }
      }
    });
  }
});

/**
 * ClickHouse's column types, each with stored values (as text) and choices:
 * some equal to stored values written otherwise, and values that cannot be
 * the type's (fractions, more places, past either end) beside the stored
 * values ClickHouse would make of them by wrapping, cutting, or clamping,
 * which no choice names. A choice keeps the rows whose value equals it, and
 * nothing else.
 */
interface TypeCase {
  type: string;
  baseType: ColumnInfo["baseType"];
  storage?: ColumnInfo["temporalStorage"];
  stored: string[];
  /** The stored values as inserted, where that is not as `stored` writes them (a reading in the column's zone). */
  inserted?: string[];
  choices: string[];
  /** Choices as the constants of a question: a number, exact digits, a day, or an instant. */
  as: "number" | "exact" | "date" | "datetime";
}

const range = (bits: number, signed: boolean): [bigint, bigint] =>
  signed ? [-(2n ** BigInt(bits - 1)), 2n ** BigInt(bits - 1) - 1n] : [0n, 2n ** BigInt(bits) - 1n];

const WHOLE: TypeCase[] = [8, 16, 32, 64, 128, 256].flatMap((bits) =>
  [true, false].map((signed) => {
    const [low, high] = range(bits, signed);
    const stored = [low, high, 0n, 1n, 9007199254740993n].filter((v) => v >= low && v <= high);
    return {
      type: `${signed ? "" : "U"}Int${bits}`,
      baseType: "integer" as const,
      stored: stored.map(String),
      choices: [
        `${high + 1n}`,
        `${low - 1n}`,
        "1.5",
        "0.000",
        "9007199254740992",
        "9007199254740993.0",
        // A question's exact number has at most 38 digits.
      ].filter((choice) => choice.replace(/[-.]/g, "").length <= 38),
      as: "exact" as const,
    };
  }),
);

const DECIMALS: TypeCase[] = (
  [
    [9, 2],
    [18, 4],
    [38, 10],
    [76, 30],
  ] as const
).map(([precision, scale]) => {
  const largest = `${"9".repeat(precision - scale)}.${"9".repeat(scale)}`;
  const smallest = `0.${"0".repeat(scale - 1)}1`;
  return {
    type: `Decimal(${precision}, ${scale})`,
    baseType: "decimal" as const,
    stored: [largest, `-${largest}`, smallest, "1.5", "0", "2.25"],
    choices: [
      largest,
      `${smallest}000`,
      "2.250",
      `1${"9".repeat(precision - scale)}`,
      `-1${"9".repeat(precision - scale)}`,
      `0.${"0".repeat(scale)}1`,
      `1.5${"0".repeat(scale)}1`,
    ].filter((choice) => choice.replace(/[-.]/g, "").length <= 38),
    as: "exact" as const,
  };
});

const DOUBLES: TypeCase[] = ["Float32", "Float64"].map((type) => ({
  type,
  baseType: "float" as const,
  stored: ["0.1", "2", "-1.5", "16777217", "9007199254740992"],
  choices: ["0.1", "2", "-1.5", "16777217", "9007199254740993"],
  as: "exact" as const,
}));

const DATES: TypeCase[] = [
  {
    type: "Date",
    baseType: "date",
    storage: "date",
    stored: ["1970-01-01", "2149-06-06", "2024-02-29"],
    choices: ["1969-12-31", "2149-06-07", "2024-02-29", "1900-01-01"],
    as: "date",
  },
  {
    type: "Date32",
    baseType: "date",
    storage: "date",
    stored: ["1900-01-01", "2299-12-31", "2024-02-29"],
    choices: ["1899-12-31", "2300-01-01", "2024-02-29", "1800-01-01"],
    as: "date",
  },
];

const TIMES: TypeCase[] = [
  {
    type: "DateTime('UTC')",
    stored: [
      "1970-01-01T00:00:00Z",
      "2106-02-07T06:28:15Z",
      "2024-01-01T12:00:00Z",
      "2000-01-01T00:00:00Z",
    ],
    choices: [
      "1969-12-31T23:59:59Z",
      "2106-02-07T06:28:16Z",
      "2024-01-01T12:00:00.500Z",
      "2000-01-01T00:00:00Z",
    ],
  },
  {
    type: "DateTime('Asia/Tokyo')",
    stored: ["2024-01-01T12:00:00Z", "2024-01-01T21:00:00Z"],
    // Readings in Tokyo, nine hours ahead.
    inserted: ["2024-01-01 21:00:00", "2024-01-02 06:00:00"],
    choices: ["2024-01-01T12:00:00Z"],
  },
  {
    type: "DateTime64(3)",
    stored: ["1900-01-01T00:00:00Z", "2024-01-01T12:00:00.500Z", "2299-12-31T23:59:59.999Z"],
    choices: [
      "1899-12-31T23:59:59.999Z",
      "2024-01-01T12:00:00.500Z",
      "2024-01-01T12:00:00Z",
      "2300-01-01T00:00:00Z",
    ],
  },
  {
    type: "DateTime64(6, 'UTC')",
    stored: ["2024-01-01T12:00:00.000500Z", "2024-01-01T12:00:00.001Z"],
    choices: ["2024-01-01T12:00:00Z", "2024-01-01T12:00:00.001Z"],
  },
].map((each) => ({
  ...each,
  baseType: "datetime" as const,
  storage: "instant" as const,
  as: "datetime" as const,
}));

/** Whether a stored value (text) equals a choice, exactly: numbers by their digits, times by their instant. */
function equal(stored: string, choice: string, each: TypeCase): boolean {
  switch (each.as) {
    case "date":
      return stored === choice;
    case "datetime":
      // Microseconds are past what a choice holds: such a value equals no choice.
      return /\.\d{4,}/.test(stored) && !/\.\d{3}0+Z$/.test(stored)
        ? false
        : parseTime(stored, "UTC") === parseTime(choice, "UTC");
    default: {
      if (each.baseType === "float") {
        const value = each.type === "Float32" ? Math.fround(Number(stored)) : Number(stored);
        return value === Number(choice);
      }
      const canonical = (text: string) => {
        const [whole = "", places = ""] = text.replace(/^-/, "").split(".");
        const digits = `${whole.replace(/^0+/, "") || "0"}.${places.replace(/0+$/, "")}`;
        return digits === "0." ? digits : `${text.startsWith("-") ? "-" : ""}${digits}`;
      };
      return canonical(stored) === canonical(choice);
    }
  }
}

const clickhouseOnly = () => engines.find((engine) => engine.id === "clickhouse");

describe("ClickHouse binds a list as one array in the column's type", () => {
  const cases = [...WHOLE, ...DECIMALS, ...DOUBLES, ...DATES, ...TIMES];
  for (const [index, each] of cases.entries()) {
    it(`against ${each.type}: exact, missing values kept, other choices match nothing`, async () => {
      const engine = clickhouseOnly();
      if (engine === undefined) return;
      const table = `list_type_${index}`;
      const rows: SqlParam[][] = (each.inserted ?? each.stored).map((value, row) => [
        row + 1,
        value,
      ]);
      rows.push([rows.length + 1, null]);
      await engine.create(
        table,
        [
          ["id", "Int32"],
          ["x", each.type],
        ],
        rows,
      );
      const relations: RelationInfo[] = [
        {
          schema: SCHEMAS.clickhouse,
          name: table,
          displayName: table,
          columns: [
            column("id", "integer", "Int32"),
            column("x", each.baseType, `Nullable(${each.type})`, each.storage ?? null),
          ],
        },
      ];
      const constant = (text: string) =>
        each.as === "date" || each.as === "datetime" ? lit(text, each.as) : exact(text);
      // Padded past the 1,000 values a request may carry with choices no row holds.
      const padding = Array.from({ length: 1001 }, (_, n) =>
        each.as === "date"
          ? lit(new Date(Date.UTC(2000, 0, 1 + n)).toISOString().slice(0, 10), "date")
          : each.as === "datetime"
            ? lit(new Date(Date.UTC(2000, 0, 1, 0, 0, n)).toISOString(), "datetime")
            : exact(`${n + 2}.25`),
      );
      for (const missing of [false, true]) {
        const choices = [
          ...each.choices.map(constant),
          ...(missing ? [lit(null)] : []),
          ...padding,
        ];
        const { ids, compiled } = await kept(
          engine,
          relations,
          filtered(engine, table, call("in", [col("x"), ...choices])),
        );
        const want = each.stored.flatMap((value, row) =>
          each.choices.some((choice) => equal(value, choice, each)) ? [row + 1] : [],
        );
        if (missing) want.push(each.stored.length + 1);
        expect({ type: each.type, missing, ids }).toEqual({ type: each.type, missing, ids: want });
        expect(compiled.request.params.length).toBe(1);
        expect(compiled.request.text).toMatch(/`x` IN \{p1:Array\(/);
      }
    });
  }

  it("keeps the index: a list of a sort key's own type reads only the granules holding its choices", async () => {
    const engine = clickhouseOnly();
    if (engine === undefined) return;
    const schema = SCHEMAS.clickhouse as string;
    const sorted: [string, ColumnInfo, Expr[], string][] = [
      [
        "UInt64",
        column("x", "integer", "UInt64"),
        [exact("9007199254740993000"), exact("5000000"), exact("1.5")],
        "toUInt64(number) * 1000",
      ],
      [
        "Decimal(19, 4)",
        column("x", "decimal", "Decimal(19, 4)"),
        [exact("50.0001"), exact("70.5"), exact("70.50001")],
        "toDecimal64(number, 4) / 10000",
      ],
      [
        "Date",
        column("x", "date", "Date", "date"),
        [lit("1990-01-01", "date"), lit("2000-06-01", "date")],
        "toDate('1970-01-01') + toIntervalDay(intDiv(number, 100))",
      ],
      [
        "DateTime64(3, 'UTC')",
        column("x", "datetime", "DateTime64(3, 'UTC')", "instant"),
        [lit("2000-01-01T00:00:00Z", "datetime"), lit("2000-01-01T00:00:01.500Z", "datetime")],
        "toDateTime64('1999-12-31 23:00:00', 3, 'UTC') + toIntervalMillisecond(number * 10)",
      ],
    ];
    for (const [index, [type, info, choices, values]] of sorted.entries()) {
      const table = `list_index_${index}`;
      const name = `\`${schema}\`.\`${table}\``;
      await engine.raw(
        `CREATE TABLE ${name} (id Int32, x ${type}) ENGINE = MergeTree ORDER BY x SETTINGS index_granularity = 8192`,
        [],
      );
      await engine.raw(
        `INSERT INTO ${name} SELECT toInt32(number), ${values} FROM numbers(1000000)`,
        [],
      );
      const relations: RelationInfo[] = [
        {
          schema,
          name: table,
          displayName: table,
          columns: [column("id", "integer", "Int32"), info],
        },
      ];
      const query = filtered(engine, table, call("in", [col("x"), ...choices]));
      const resolved = resolve(query, metadataFrom(relations));
      const compiled = compile(resolved, engine.dialect, { reportTimeZone: "UTC", weekStart: 1 });
      const { text, params, kinds } = compiled.request;
      const plan = (await engine.raw(`EXPLAIN indexes = 1 ${text}`, params, kinds))
        .map((row) => String(row[0]))
        .join("\n");
      const granules = /PrimaryKey[\s\S]*?Granules: (\d+)\/(\d+)/.exec(plan);
      expect({ type, plan: granules === null ? plan : "read" }).toEqual({ type, plan: "read" });
      const [read, all] = [Number(granules?.[1]), Number(granules?.[2])];
      expect({ type, read, all }).toEqual({
        type,
        read: expect.any(Number),
        all: expect.any(Number),
      });
      expect(read).toBeGreaterThan(0);
      expect(read).toBeLessThanOrEqual(choices.length);
      expect(all).toBeGreaterThan(100);
    }
  });

  it("refuses a list longer than one value holds, before sending, in the person's words", () => {
    const engine = clickhouseOnly();
    if (engine === undefined) return;
    const relations = [relation("clickhouse")];
    const query = filtered(
      engine,
      "choices",
      call("in", [
        col("w"),
        ...Array.from({ length: 10_000 }, (_, n) => exact(`${10n ** 18n + BigInt(n)}`)),
      ]),
    );
    const resolved = resolve(query, metadataFrom(relations));
    try {
      compile(resolved, engine.dialect, { reportTimeZone: "UTC", weekStart: 1 });
      expect.unreachable();
    } catch (error) {
      expect(isNoviError(error) && error.message).toBe(
        "This question compares a value with 10000 choices, more than ClickHouse takes in one list (128 KiB of text). Use fewer choices, or shorter ones.",
      );
    }
  });
});
