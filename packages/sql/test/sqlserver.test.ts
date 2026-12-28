import type { ColumnInfo, Expr, NativeQuery, QueryColumn, RelationInfo, Stage } from "@novi/core";
import {
  addUnits,
  call,
  clockChanges,
  clockStart,
  col,
  custom,
  formulasTooDeep,
  lit,
  metadataFrom,
  NoviError,
  parseIsoText,
  startOf,
  zonedParts,
  zonedToEpoch,
  zoneOffset,
} from "@novi/core";
import { resolve } from "@novi/query";
import { describe, expect, it } from "vitest";
import { type CompileOptions, compile, raw, render, sql, sqlserver } from "../src/index.ts";
import { isLacking } from "./engines/descriptor.ts";
import { SQLSERVER } from "./engines/sqlserver.ts";
import { brokenRules } from "./engines/sqlserver-rules.ts";
import { type Engine, forEachEngine, run } from "./engines.ts";
import { relations, tableQuery } from "./fixtures.ts";
import { planShape } from "./plans.ts";
import { mulberry32, pick } from "./random.ts";

/**
 * What must hold in SQL Server's statements themselves, beyond what the
 * suites every engine runs check on PostgreSQL with stand-ins: T-SQL's
 * shape (predicates, limits, and sort keys where it takes them), a stored
 * column compared as it is stored so that an index serves it, and its
 * zones, which are tables Novi writes and so are held to core's clock.
 */

const NY = "America/New_York";

const compiled = (table: string, stages: Stage[], options: Partial<CompileOptions> = {}) => {
  const [stage = {}] = stages;
  const query = { ...tableQuery("sqlserver", table, stage), stages };
  return compile(resolve(query, metadataFrom(relations("sqlserver"))), sqlserver, {
    reportTimeZone: NY,
    sourceTimeZone: NY,
    weekStart: 1,
    ...options,
  }).request;
};

const COUNT = [{ name: "n", expr: call("count", []) }];

const BASES: readonly [RegExp, ColumnInfo["baseType"]][] = [
  [/int$/, "integer"],
  [/^(?:decimal|numeric|small|money)/, "decimal"],
  [/^float/, "float"],
];

/** A table of columns of the types given, as the driver reports them. */
const relationOf = (
  name: string,
  columns: readonly [string, string][],
  temporal: Partial<ColumnInfo> = {},
): RelationInfo => ({
  schema: SQLSERVER.schema,
  name,
  displayName: name,
  columns: columns.map(([column, databaseType]) => ({
    name: column,
    displayName: column,
    databaseType,
    baseType: BASES.find(([type]) => type.test(databaseType))?.[1] ?? "string",
    temporalStorage: null,
    semanticType: null,
    primaryKey: false,
    foreignKey: null,
    visibility: "visible",
    display: null,
    fingerprint: null,
    ...temporal,
  })),
});

/** One step over a table of a test's own, compiled. */
const compiledOn = (table: RelationInfo, stage: Stage, reportTimeZone = "UTC") => {
  const query = { ...tableQuery("sqlserver", table.name, stage), stages: [stage] };
  const resolved = resolve(query, metadataFrom([table]));
  expect(resolved.diagnostics).toEqual([]);
  return compile(resolved, sqlserver, { reportTimeZone, weekStart: 1 }).request;
};

const whereOf = (table: string, filter: Expr) => {
  const { text, params } = compiled(table, [{ filters: [filter], fields: [col("id")] }]);
  return { where: text.split("\n").find((line) => line.startsWith("WHERE ")) ?? "", params };
};

describe("SQL Server's statements", () => {
  it("bind every value, and give a number the digits it is written with", () => {
    const { text, params } = compiled("orders", [
      {
        filters: [
          call("=", [col("status"), lit("paid'); DROP TABLE orders; --")]),
          call(">", [col("total"), lit(10.5)]),
          call(">", [col("total"), lit(1e300)]),
          call(">=", [col("created_at"), lit("2026-01-15T10:00:00Z", "datetime")]),
          call("in", [col("quantity"), lit(1), lit(2)]),
        ],
        fields: [col("id")],
      },
    ]);
    expect(text).not.toContain("DROP TABLE");
    expect(text).toContain("t0.[total] > CAST(@p2 AS decimal(3, 1))");
    expect(text).toContain("t0.[total] > @p3");
    expect(text).toContain("t0.[created_at] >= CAST(@p4 AS datetime2(3))");
    expect(text).toContain("t0.[quantity] IN (@p5, @p6)");
    expect(params).toEqual([
      "paid'); DROP TABLE orders; --",
      "10.5",
      1e300,
      "2026-01-15T10:00:00.000",
      1,
      2,
    ]);
  });

  it("compare a period with the stored column, whatever way it stores a time", () => {
    const period = (at: Expr) =>
      call("time-range", [at, lit("2026-01-01", "date"), lit("2026-01-31", "date")]);
    for (const [table, column, bound, params] of [
      [
        "orders",
        "created_at",
        ["CAST(@p1 AS datetime2(3))", "CAST(@p2 AS datetime2(3))"],
        ["2026-01-01T05:00:00.000", "2026-01-31T05:00:00.000"],
      ],
      [
        "events",
        "at_local",
        ["CAST(@p1 AS datetime2(3))", "CAST(@p2 AS datetime2(3))"],
        ["2026-01-01T00:00:00.000", "2026-01-31T00:00:00.000"],
      ],
      ["events", "day", ["CAST(@p1 AS date)", "CAST(@p2 AS date)"], ["2026-01-01", "2026-01-31"]],
      ["events", "at_seconds", ["@p1", "@p2"], [1767243600, 1769835600]],
    ] as const) {
      // A count can be of a time past the years a datetime2 has, which shows blank.
      const reads =
        column === "at_seconds"
          ? " AND (t0.[at_seconds] >= -62135596800 AND t0.[at_seconds] < 253402300800)"
          : "";
      expect(whereOf(table, period(col(column)))).toEqual({
        where: `WHERE ((t0.[${column}] >= ${bound[0]}) AND (t0.[${column}] < ${bound[1]})${reads})`,
        params,
      });
    }
  });

  it("compare one value of text with the column as stored, and then by its characters", () => {
    const { where } = whereOf("orders", call("=", [col("status"), lit("paid")]));
    expect(where).toContain(
      "(t0.[status] = CAST((@p1 COLLATE SQL_Latin1_General_CP1_CI_AS) AS nvarchar(255)) AND ",
    );
    expect(where).toContain(
      "(t0.[status] COLLATE Latin1_General_100_BIN2) = (@p1 COLLATE Latin1_General_100_BIN2)",
    );
  });

  it("match text with every character its own", () => {
    const { where, params } = whereOf("orders", call("contains", [col("status"), lit("5%_[x]!")]));
    expect(where).toContain("LIKE (@p3 COLLATE Latin1_General_100_BIN2) ESCAPE '!'");
    expect(params.at(-1)).toBe("%5!%!_![x]!!%");
  });

  /** The `WHERE` of a filter on a column stored as `type`, and what it binds. */
  const filtered = (type: string, filter: (column: Expr) => Expr) => {
    const table = relationOf("t", [["x", type]]);
    const stage: Stage = { filters: [filter(col("x"))], aggregations: COUNT };
    return compiledOn(table, stage);
  };

  it.each([
    // A code page of its own, Unicode in a `varchar`, and Unicode.
    ["varchar(20) collate Cyrillic_General_CI_AS", "Привет"],
    ["varchar(20) collate Latin1_General_100_CI_AS_SC_UTF8", "東京"],
    ["nvarchar(20) collate Japanese_CI_AS", "東京"],
    ["char(4) collate Greek_CI_AS", "αβ"],
  ])("cut a value to a column of %s in that column's own code page", (type, value) => {
    const { text, params } = filtered(type, (x) => call("=", [x, lit(value)]));
    const [own, collation] = type.split(" collate ");
    expect(text).toContain(`(t0.[x] = CAST((@p1 COLLATE ${collation}) AS ${own}) AND `);
    expect(text).toContain(" = (@p1 COLLATE Latin1_General_100_BIN2))");
    expect(params).toEqual([value]);
  });

  it.each([
    ["xml", "CAST(t0.[x] AS nvarchar(max))"],
    ["ntext collate Greek_CI_AS", "CAST(t0.[x] AS nvarchar(max))"],
    ["text collate Greek_CI_AS", "CAST(CAST(t0.[x] AS varchar(max)) AS nvarchar(max))"],
  ])("read %s, which SQL Server compares with nothing, as Unicode text", (type, read) => {
    const exact = `(${read} COLLATE Latin1_General_100_BIN2)`;
    const equal = filtered(type, (x) => call("=", [x, lit("<a/>")]));
    expect(equal.text).toContain(`(${exact} = (@p1 COLLATE Latin1_General_100_BIN2))`);
    const grouped = compiledOn(relationOf("t", [["x", type]]), {
      breakouts: [{ name: "x", expr: col("x") }],
      aggregations: COUNT,
    });
    expect(grouped.text).toContain(`RTRIM(${exact}) AS `);
    expect(grouped.text).not.toMatch(/GROUP BY t0/);
  });

  it("name each value computed once by an aggregate, which the planner does not copy", () => {
    let moved: Expr = col("created_at");
    for (const unit of ["month", "hour", "week"])
      moved = call("time-add", [moved, lit(1)], { unit });
    const stage: Stage = { aggregations: [{ name: "last", expr: call("max", [moved]) }] };
    // The same question of a question in SQL.
    const { datasourceId } = tableQuery("sqlserver", "orders", stage);
    const text = "SELECT created_at FROM orders";
    const query: NativeQuery = {
      type: "native",
      version: 1,
      language: "sql",
      datasourceId,
      text,
      tags: [],
    };
    const column: QueryColumn = {
      name: "created_at",
      displayName: "Created",
      baseType: "datetime",
      databaseType: "datetime2(3)",
      kind: "raw",
      role: "dimension",
    };
    const read = compile(
      resolve(
        {
          type: "structured",
          version: 1,
          datasourceId,
          source: { type: "question", questionId: "q" },
          stages: [stage],
        },
        metadataFrom([], { q: { name: "Q", columns: [column] } }),
      ),
      sqlserver,
      {
        reportTimeZone: NY,
        sourceTimeZone: NY,
        weekStart: 1,
        questions: { q: { type: "native", query, values: {} } },
      },
    );
    for (const { text } of [compiled("orders", [stage]), read.request]) {
      const applied = text.match(/CROSS APPLY \(SELECT /g) ?? [];
      expect(applied.length).toBeGreaterThan(5);
      expect(text.match(/CROSS APPLY \(SELECT MAX\((x\d+)\.v0\) AS v0/g)).toHaveLength(
        applied.length,
      );
    }
  });

  it("write a part a rounding repeats once, though computing it may fail", () => {
    const rounded = [2, 1, 0].reduce<Expr>(
      (value, places) => call("round", [value, lit(places)]),
      call("/", [col("total"), lit(3)]),
    );
    const { text } = compiled("orders", [
      { aggregations: [{ name: "last", expr: call("max", [rounded]) }] },
    ]);
    expect(text.length).toBeLessThan(6_000);
  });

  it("refuse text longer than LIKE looks for, before it is sent", () => {
    const looking = (fn: string, text: string) => () =>
      filtered("nvarchar(max)", (x) => call(fn, [x, lit(text)]));
    expect(looking("contains", "a".repeat(3_998))().params.at(-1)).toHaveLength(4_000);
    // Each sign LIKE reads as its own is written as two characters.
    for (const text of ["a".repeat(3_999), "%".repeat(2_000), `${"[".repeat(1_999)}a`]) {
      expect(looking("contains", text)).toThrow(
        /at most 3,998 characters.*Look for a shorter part/s,
      );
    }
    expect(looking("starts-with", "%".repeat(2_000))).toThrow(/at most 3,998/);
  });

  it("limit at the head of a select, and skip rows at its end", () => {
    const stage: Stage = { fields: [col("id")] };
    expect(compiled("orders", [stage], { maxRows: 10 }).text).toMatch(/^SELECT TOP \(10\) /);
    const skipped = compiled("orders", [stage], { maxRows: 10, offset: 20 }).text;
    expect(skipped).not.toContain("TOP");
    expect(skipped).toMatch(/ORDER BY .*\nOFFSET 20 ROWS FETCH NEXT 10 ROWS ONLY$/);
  });

  it("write true and false as a condition where one is asked, and as a value elsewhere", () => {
    const active = col("active", { via: ["user_id"] });
    const { text } = compiled("orders", [{ filters: [active], fields: [col("id"), active] }]);
    expect(text).toContain("WHERE (t1.[active] = 1)");
    const { text: value } = compiled("orders", [
      { custom: [{ name: "big", expr: call(">", [col("total"), lit(10)]) }] },
    ]);
    expect(value).toMatch(/CAST\(CASE WHEN .* THEN 1 ELSE 0 END AS bit\)/);
  });

  it("group by a name given to a value, never by a constant or a place", () => {
    const { text } = compiled("orders", [
      {
        breakouts: [
          { name: "status", expr: col("status") },
          { name: "same", expr: lit("same") },
        ],
        aggregations: [{ name: "n", expr: call("count", []) }],
      },
    ]);
    expect(text).toMatch(
      /CROSS APPLY \(SELECT .* AS v0, .* AS v1\) AS g1\nGROUP BY g1\.v0, g1\.v1/,
    );
    expect(text).toContain("COUNT_BIG(*)");
  });

  it("send a zone's changes once, however many times a statement reads them", () => {
    const { params, kinds } = compiled("orders", [
      {
        breakouts: [
          { name: "month", expr: call("time-bucket", [col("created_at")], { unit: "month" }) },
          { name: "hour", expr: call("time-part", [col("created_at")], { part: "hour-of-day" }) },
        ],
      },
    ]);
    const tables = params.filter((_, index) => kinds[index] === "zone").map(String);
    expect(tables.length).toBeGreaterThan(0);
    expect(new Set(tables).size).toBe(tables.length);
    // A VARBINARY holds 8,000 bytes before it is a large object, and a table is their digits.
    for (const table of tables) expect(table).toMatch(/^(?:[0-9a-f]{2}){1,8000}$/);
  });

  it.each([
    "it's",
    "a]b",
    "x -- the rest",
    "/* x",
    "'; DROP TABLE orders; --",
    "a\u0000b",
    "@p1",
    "a\nGO\nb",
  ])("hold no text of a value, whatever it holds: %j", (value) => {
    const filters = [
      call("=", [col("status"), lit(value)]),
      call("in", [col("status"), lit(value), lit("other")]),
      call("contains", [col("status"), lit(value)]),
      call("=", [call("concat", [col("status"), lit(value)]), lit("x")]),
    ];
    const { text, params } = compiled("orders", [
      {
        filters,
        custom: [{ name: "c", expr: call("replace", [col("status"), lit(value), lit("y")]) }],
        fields: [{ type: "custom", name: "c" }],
      },
    ]);
    // The value reaches the server as it is, and its characters nowhere else.
    expect(params).toContain(value);
    const plain = compiled("orders", [
      {
        filters: [
          call("=", [col("status"), lit("v")]),
          call("in", [col("status"), lit("v"), lit("other")]),
          call("contains", [col("status"), lit("v")]),
          call("=", [call("concat", [col("status"), lit("v")]), lit("x")]),
        ],
        custom: [{ name: "c", expr: call("replace", [col("status"), lit("v"), lit("y")]) }],
        fields: [{ type: "custom", name: "c" }],
      },
    ]);
    expect(text).toBe(plain.text);
  });

  it("quote every name, one of the most characters and one with a line break too", () => {
    const names = ["a]b", "]", "x".repeat(128), "two\nlines", "SELECT", "it's", "[a]", "-- a", " "];
    for (const name of names) {
      const quoted = sqlserver.quoteIdentifier(name);
      expect(quoted).toBe(`[${name.replaceAll("]", "]]")}]`);
      // Read as T-SQL reads one: up to the first ] that is not doubled.
      expect(/^\[((?:[^\]]|\]\])*)\]$/.exec(quoted)?.[1]?.replaceAll("]]", "]")).toBe(name);
    }
  });

  it("quote a name by doubling what would close it", () => {
    expect(sqlserver.quoteIdentifier("a]; DROP TABLE t; --")).toBe("[a]]; DROP TABLE t; --]");
    expect(() => sqlserver.quoteIdentifier("a\u0000b")).toThrow(/cannot be written/);
  });

  it("answer for an error by its number, and never by what it says", () => {
    for (const [number, code] of [
      [229, "forbidden"],
      [230, "forbidden"],
      [8115, "query-failed"],
      [1033, "invalid-query"],
      [8156, "invalid-query"],
      [1222, "query-timeout"],
      [18456, "datasource-unavailable"],
      [40613, "datasource-unavailable"],
      [50000, "query-failed"],
    ] as const) {
      const error = Object.assign(new Error("Login failed for user 'x'."), { number });
      expect({ number, code: sqlserver.mapError(error).code }).toEqual({ number, code });
    }
  });
});

describe("SQL Server's rules of types", () => {
  const types = (_table: string, column: string) =>
    ({
      name: "nvarchar(20) collate Greek_CI_AS",
      other: "nvarchar(20) collate Latin1_General_CI_AS",
      wide: "decimal(38, 10)",
      price: "money",
    })[column];
  const EXACT = "Latin1_General_100_BIN2";

  // What the checker the stand-in's statements pass is for: each is a statement SQL Server
  // refuses, or answers with other rows or digits than were asked for.
  it.each([
    [`(t0.[name] COLLATE ${EXACT}) COLLATE Greek_CI_AS`, /COLLATE Greek_CI_AS on what is in/],
    [`LOWER((t0.[name] COLLATE ${EXACT})) COLLATE ${EXACT}`, /on what is in/],
    [`(t0.[name] COLLATE ${EXACT}) + (t0.[other] COLLATE Greek_CI_AS)`, /joins/],
    ["CASE WHEN t0.[name] = N'a' THEN 1 END", /takes other texts for equal/],
    ["CASE WHEN t0.[name] LIKE N'a%' THEN 1 END", /LIKE of text under Greek_CI_AS/],
    ["MIN(t0.[name])", /MIN of text under/],
    [
      `CASE WHEN t0.[name] = CAST((N'a' COLLATE ${EXACT}) AS varchar(20)) AND 1 = 1 THEN 1 END`,
      /a value cut by Latin1_General_100_BIN2 is compared with one in Greek_CI_AS/,
    ],
    ["t0.[wide] * t0.[wide]", /keeps 6 of 20 places/],
    ["SUM(t0.[wide]) + CAST(1 AS decimal(38, 0))", /keeps 0 of 10 places/],
    ["COALESCE(t0.[wide], CAST(1 AS decimal(30, 0)))", /keeps 8 of 10 places/],
    ["t0.[price] * 2", /of money/],
    ["COALESCE(FLOOR(t0.[wide]), t0.[wide])", /what FLOOR gives/],
  ])("are broken by %s", (expression, why) => {
    const broken = brokenRules(`SELECT ${expression} AS c0 FROM [s].[t] AS t0`, [], [], types);
    expect(broken.join("\n")).toMatch(why);
  });

  it.each([
    `(t0.[name] COLLATE ${EXACT}) + N'a'`,
    `CASE WHEN t0.[name] = N'a' AND (t0.[name] COLLATE ${EXACT}) = N'a' THEN 1 END`,
    `LEN((CAST(CAST((t0.[name] COLLATE ${EXACT}) AS varbinary(max)) AS nvarchar(max)) COLLATE Greek_CI_AS))`,
    // A carry past 38 digits is an error, and no place is lost.
    "SUM(t0.[wide]) + SUM(t0.[wide])",
    "CAST(t0.[price] AS decimal(19, 4)) * CAST(2 AS decimal(1, 0))",
    "COALESCE(LEN((t0.[name] COLLATE Latin1_General_100_BIN2)), FLOOR(t0.[wide]))",
  ])("are kept by %s", (expression) => {
    expect(brokenRules(`SELECT ${expression} AS c0 FROM [s].[t] AS t0`, [], [], types)).toEqual([]);
  });

  it("let a grouping hold a stored text beside the same text by its characters, and no other", () => {
    const grouped = (first: string, second: string) =>
      brokenRules(
        `SELECT g1.v0 AS c0, g1.v1 AS k0 FROM [s].[t] AS t0 CROSS APPLY (SELECT ${first} AS v0, ${second} AS v1) AS g1 GROUP BY g1.v0, g1.v1`,
        [],
        [],
        types,
      );
    expect(grouped(`(t0.[name] COLLATE ${EXACT})`, "t0.[name]")).toEqual([]);
    expect(grouped(`(RTRIM(t0.[name]) COLLATE ${EXACT})`, "t0.[name]")).toEqual([]);
    const under = ["GROUP of text under Greek_CI_AS"];
    expect(grouped(`(t0.[other] COLLATE ${EXACT})`, "t0.[name]")).toEqual(under);
    expect(grouped(`TRIM((t0.[name] COLLATE ${EXACT}))`, "t0.[name]")).toEqual(under);
  });

  /** Formulas over columns of every width of number, and of every type of text, some of each. */
  const COLUMNS: [string, string][] = [
    ["tinyint", "int", "bigint", "money", "smallmoney", "decimal(4,1)", "decimal(9,9)"],
    ["decimal(12,2)", "decimal(18,6)", "decimal(20,10)", "decimal(30,3)", "decimal(37,28)"],
    ["decimal(38,0)", "decimal(38,6)", "decimal(38,10)", "decimal(38,38)"],
  ]
    .flat()
    .map((type, index): [string, string] => [`d${index}`, type])
    .concat(
      [
        "nvarchar(50) collate Greek_CI_AS",
        "varchar(max) collate Latin1_General_CI_AS",
        "char(5) collate Cyrillic_General_CI_AS",
        "ntext collate Greek_CI_AS",
        "xml",
        "uniqueidentifier",
      ].map((type, index): [string, string] => [`s${index}`, type]),
    );

  it("are kept by every formula of numbers and text the dialect writes", () => {
    const random = mulberry32(20261225);
    const named = (first: string) => COLUMNS.filter(([name]) => name.startsWith(first));
    const one = <T>(choices: readonly T[]): T => pick(random, choices);
    const number = (depth: number): Expr =>
      depth === 0
        ? random() < 0.8
          ? col(one(named("d"))[0])
          : one([lit(3), lit(2.5), lit("0.123456789012345678", "number"), lit(null)])
        : one([
            () => call(one(["*", "+", "-"]), [number(depth - 1), number(depth - 1)]),
            () => call(one(["-", "abs", "floor", "ceil"]), [number(depth - 1)]),
            () => call("round", [number(depth - 1), lit(one([0, 2, 4]))]),
            () => call("coalesce", [number(depth - 1), number(depth - 1)]),
            () => call("case", [condition(), number(depth - 1), number(depth - 1)]),
            () => call("length", [text(depth - 1)]),
          ])();
    const text = (depth: number): Expr =>
      depth === 0
        ? random() < 0.8
          ? col(one(named("s"))[0])
          : lit(one(["", "it's 5%_[x]", "東京"]))
        : one([
            () => call(one(["lower", "upper", "trim"]), [text(depth - 1)]),
            () => call("concat", [text(depth - 1), one([text, number])(depth - 1)]),
            () => call("substring", [text(depth - 1), lit(2), lit(3)]),
            () => call("replace", [text(depth - 1), lit("a"), text(0)]),
            () => call("to-text", [one([text, number, () => condition()])(depth - 1)]),
            () => call("coalesce", [text(depth - 1), lit("none")]),
            () => call("case", [condition(), text(depth - 1), text(depth - 1)]),
          ])();
    const condition = (): Expr =>
      one([
        () => call(one(["=", "!=", "<", ">="]), [number(0), number(0)]),
        () => call(one(["=", "!=", "<", ">="]), [text(1), text(0)]),
        () => call(one(["contains", "starts-with", "ends-with"]), [text(1), text(0)]),
        () => call("in", [text(0), lit("a"), lit("東京")]),
        () => call("is-empty", [text(1)]),
      ])();
    const table = relationOf("t", COLUMNS);
    let kept = 0;
    const broken: unknown[] = [];
    for (let n = 0; n < 500; n++) {
      const value = one([number, text])(1 + Math.floor(random() * 3));
      const stage: Stage = one([
        (): Stage => ({ custom: [{ name: "v", expr: value }], fields: [] }),
        (): Stage => ({ filters: [condition()], breakouts: [{ name: "v", expr: value }] }),
        (): Stage => ({
          aggregations: [
            { name: "total", expr: call("sum", [number(one([0, 1]))]) },
            { name: "most", expr: call("max", [value]) },
            { name: "both", expr: call("+", [call("sum", [number(0)]), call("sum", [number(0)])]) },
          ],
        }),
      ])();
      let request: ReturnType<typeof compiledOn>;
      try {
        request = compiledOn(table, stage);
      } catch (error) {
        // A sum or a product whose places SQL Server would cut is refused.
        expect(error).toBeInstanceOf(NoviError);
        continue;
      }
      kept++;
      const why = brokenRules(
        request.text,
        request.params,
        request.kinds,
        (_, column) => COLUMNS.find(([name]) => name === column)?.[1],
      );
      if (why.length > 0) broken.push({ why, stage, text: request.text.slice(0, 2_000) });
    }
    expect(broken.slice(0, 3)).toEqual([]);
    expect(kept).toBeGreaterThan(250);
  });

  it.each([
    ["decimal(38,38)", "decimal(1, 1)"],
    ["decimal(38,0)", "decimal(1, 0)"],
  ])("have a missing value beside a %s take none of its digits", (type, missing) => {
    const { text, params, kinds } = compiledOn(relationOf("t", [["x", type]]), {
      custom: [
        { name: "v", expr: call("case", [call("is-null", [col("x")]), lit(null), col("x")]) },
      ],
      fields: [],
    });
    expect(text).toContain(`THEN CAST(NULL AS ${missing}) ELSE t0.[x] END`);
    expect(brokenRules(text, params, kinds, () => type)).toEqual([]);
  });

  it("have smallmoney computed in the digits it holds, so a product keeps all eight places", () => {
    const { text } = compiledOn(relationOf("t", [["fee", "smallmoney"]]), {
      custom: [{ name: "v", expr: call("*", [col("fee"), col("fee")]) }],
      fields: [],
    });
    expect(text).toContain("(CAST(t0.[fee] AS decimal(10, 4)) * CAST(t0.[fee] AS decimal(10, 4)))");
  });
});

const iso = (ms: number) => new Date(ms).toISOString().replace("Z", "");
const readingOf = (at: number, zone: string) => {
  const { year, month, day, hour, minute, second, millisecond } = zonedParts(at, zone);
  const reading = new Date(0);
  reading.setUTCFullYear(year, month - 1, day);
  return reading.setUTCHours(hour, minute, second, millisecond);
};
const read = (value: unknown) => Date.parse(`${String(value).replace(" ", "T")}Z`);
const unchanged = (at: number, zone: string) => at + zoneOffset(at - 7_200_000, zone);

/**
 * Holds the dialect's reading of `zone`'s clock to core's at `moments`, both
 * ways, and at the readings the clock would have shown had it not changed in
 * the two hours before: those it skips stand for later ones.
 */
async function held(engines: readonly Engine[], zone: string, moments: readonly number[]) {
  for (const engine of engines) {
    const table = `${SQLSERVER.schema}.clock`;
    await engine.create(
      "clock",
      [
        ["id", "int"],
        ["instant", "datetime2(3)"],
        ["reading", "datetime2(3)"],
        ["unchanged", "datetime2(3)"],
      ],
      moments.map((at, id) => [id, iso(at), iso(readingOf(at, zone)), iso(unchanged(at, zone))]),
    );
    const { toLocal, fromLocal, shownLocal = (reading) => reading } = sqlserver.time;
    const statement = render(
      sql`SELECT id, ${toLocal(raw("instant"), zone)}, ${fromLocal(raw("reading"), zone)}, ${shownLocal(raw("unchanged"), zone)}, ${fromLocal(raw("unchanged"), zone)} FROM ${raw(table)}`,
      sqlserver,
    );
    const rows = await engine
      .raw(statement.text, statement.params, statement.kinds)
      .finally(() => engine.raw(`DROP TABLE ${table}`, []));
    expect(rows).toHaveLength(moments.length);
    const wrong = rows.flatMap(([id, ...found]) => {
      const at = moments[Number(id)] as number;
      const reading = readingOf(at, zone);
      const stands = zonedToEpoch(zonedParts(unchanged(at, zone), "UTC"), zone);
      const wanted = [
        reading,
        clockStart(zonedParts(reading, "UTC"), zone),
        readingOf(stands, zone),
        stands,
      ];
      return found.every((value, index) => read(value) === wanted[index])
        ? []
        : [{ at: iso(at), found, wanted: wanted.map(iso) }];
    });
    expect(wrong.slice(0, 5)).toEqual([]);
  }
}

/** A table of the times that end a row, as the driver reports its columns. */
function noEnd(columns: readonly [string, string][]): RelationInfo {
  const kinds: Record<string, Pick<ColumnInfo, "baseType" | "temporalStorage">> = {
    id: { baseType: "integer", temporalStorage: null },
    day: { baseType: "date", temporalStorage: "date" },
    wall: { baseType: "datetime", temporalStorage: "local" },
    at: { baseType: "datetime", temporalStorage: "instant" },
    ticks: { baseType: "datetime", temporalStorage: "local" },
  };
  return {
    schema: SQLSERVER.schema,
    name: "no_end",
    displayName: "no_end",
    columns: columns.map(([name, databaseType]) => ({
      name,
      displayName: name,
      databaseType,
      semanticType: null,
      primaryKey: name === "id",
      foreignKey: null,
      visibility: "visible",
      display: null,
      fingerprint: null,
      ...(kinds[name] as Pick<ColumnInfo, "baseType" | "temporalStorage">),
    })),
  };
}

forEachEngine(
  ({ engines, it }) => {
    // A half-hour change, a day skipped, changes that go back before a year's end, an offset
    // changed for good, one of two hours, and years that skip readings twice, by two lengths.
    for (const zone of [
      NY,
      "Europe/London",
      "Australia/Lord_Howe",
      "Pacific/Apia",
      "Africa/Casablanca",
      "Asia/Pyongyang",
      "Antarctica/Troll",
      "Europe/Riga",
      "Asia/Hong_Kong",
      "America/Montevideo",
    ]) {
      it(`reads ${zone}'s clock as core does, both ways, around its changes and between them`, async () => {
        const moments: number[] = [];
        const end = Date.parse("2099-12-30T00:00:00Z");
        for (const { at } of clockChanges(zone)) {
          for (const from of [-1, 0, 1_800_000, 3_600_000]) {
            if (at + from < end) moments.push(at + from);
          }
        }
        // The first days a datetime2 holds, whose readings it holds too.
        for (const day of ["0001-01-01", "0001-01-02"])
          moments.push(Date.parse(`${day}T12:00:00Z`));
        for (let year = 2; year < 2100; year += 7) {
          moments.push(new Date(0).setUTCFullYear(year, 5, 15) + 43_200_000);
        }
        await held(engines, zone, moments);
      });
    }

    /** Days far off, with every kind of year, the end of February, and the years a leap day is left out of. */
    const FAR = (zone: string): number[] => {
      const days = [
        "2100-01-01",
        "2100-02-28",
        "2100-03-01",
        "2101-01-01",
        "2128-12-31",
        "2129-01-01",
        "2199-12-31",
        "2200-02-28",
        "2200-03-01",
        "2300-12-31",
        "2400-02-29",
        "2400-03-01",
        "2500-01-01",
        "9999-12-30",
      ].map((day) => Date.parse(`${day}T12:00:00Z`));
      const moments = days.flatMap((day) => [day - 43_200_000, day, day + 43_199_999]);
      for (let year = 2100; year < 10_000; year += year < 2128 ? 1 : 97) {
        // Around each change of the year, where the zone has any.
        for (let month = 0; month < 12; month++) {
          const from = Date.UTC(year, month, 1);
          const to = Math.min(Date.UTC(year, month + 1, 1), Date.UTC(9999, 11, 30));
          moments.push(from);
          if (zoneOffset(from, zone) === zoneOffset(to, zone)) continue;
          let [low, high] = [from, to];
          while (high - low > 1) {
            const middle = Math.floor((low + high) / 2);
            if (zoneOffset(middle, zone) === zoneOffset(from, zone)) low = middle;
            else high = middle;
          }
          moments.push(high - 3_600_000, low, high, high + 1_800_000, high + 3_600_000);
        }
      }
      return moments;
    };

    for (const zone of [NY, "Australia/Sydney", "Africa/Casablanca", "Asia/Kolkata", "Asia/Gaza"]) {
      it(`reads ${zone}'s clock as core does from 2100 to the end of 9999`, async () => {
        await held(engines, zone, FAR(zone));
      });
    }

    /** The day that ends a row which has no end. */
    const NO_END = "9999-12-31";
    for (const [source, report] of [
      // Where a day or a wall-clock time is read in its own zone, and where it is moved to another.
      [NY, NY],
      ["UTC", NY],
      ["UTC", "Australia/Sydney"],
      [NY, "Europe/Berlin"],
      ["Australia/Sydney", NY],
    ] as const) {
      it(`groups a row with no end under December 9999: stored in ${source}, shown in ${report}`, async () => {
        for (const engine of engines) {
          // Its last moment too, as a temporal table writes it: a stand-in holds microseconds.
          const last = `${NO_END} 23:59:59.${engine.standIn === undefined ? "9999999" : "999999"}`;
          const columns = [
            ["id", "int"],
            ["day", "date"],
            ["wall", "datetime2(7)"],
            ["at", "datetimeoffset(7)"],
            ["ticks", "datetime"],
          ] as [string, string][];
          await engine.create("no_end", columns, [
            [1, NO_END, NO_END, `${NO_END} 00:00:00 +00:00`, NO_END],
            [2, NO_END, last, `${last} +00:00`, `${NO_END} 23:59:59.997`],
          ]);
          const metadata = metadataFrom([noEnd(columns)]);
          const answers: unknown[] = [];
          for (const unit of ["month", "year"] as const) {
            const stage: Stage = {
              breakouts: ["day", "wall", "at", "ticks"].map((name) => ({
                name,
                expr: call("time-bucket", [col(name)], { unit }),
              })),
            };
            const query = { ...tableQuery("sqlserver", "no_end", stage), stages: [stage] };
            const resolved = resolve(query, metadata);
            expect(resolved.diagnostics).toEqual([]);
            const zones = { reportTimeZone: report, sourceTimeZone: source, weekStart: 1 as const };
            const { request, decoding } = compile(resolved, sqlserver, zones);
            answers.push(await run(engine, request, decoding, zones));
          }
          await engine.raw(`DROP TABLE ${SQLSERVER.schema}.no_end`, []);
          const starts = (["month", "year"] as const).map((unit) =>
            startOf(Date.UTC(9999, 11, 15), unit, report, 1),
          );
          expect(answers).toEqual(starts.map((start) => [[start, start, start, start]]));
        }
      });
    }

    /** Every way the grammar writes an offset, its ends, and what is no time. */
    const WRITTEN = [
      ...[
        "Z",
        "z",
        "+14",
        "+14:00",
        "+1400",
        "+14:30",
        "-14:59",
        "+1459",
        "-00:30",
        "-05",
        "+0530",
      ].flatMap((offset) =>
        ["2026-01-15T10:00", "2026-01-15 10:00:07", "2026-03-01T00:00:00.1239999"].map(
          (time) => `${time}${offset}`,
        ),
      ),
      ...["+15:00", "+10:60", "+1", "+14:3", "+", " Z", "Z ", "ZZ"].map(
        (end) => `2026-01-15T10:00:00${end}`,
      ),
      ...["2026-02-30T10:00:00Z", "2026-01-15T24:00:00Z", "2026-01-15Z", "2026-01-15+01:00"],
      ...["0001-01-01T00:00:00Z", "0001-01-01T14:59:00+14:59", "9999-12-31T23:59:59.999Z"],
      ...["2026-01-15", "2026-01-15T10:00:00", "", "Z", "-", "soon"],
    ];

    it("reads the times in text at every offset the grammar has, and nothing else", async () => {
      const columns: [string, string][] = [
        ["id", "int"],
        ["at", "nvarchar(60) collate SQL_Latin1_General_CP1_CI_AS"],
      ];
      const metadata = metadataFrom([
        {
          ...relationOf("written", columns),
          columns: [
            ...relationOf("written", columns.slice(0, 1)).columns,
            ...relationOf("written", columns.slice(1), {
              baseType: "datetime",
              temporalStorage: "iso-text",
            }).columns,
          ],
        },
      ]);
      const stage: Stage = {
        fields: [col("id"), col("at")],
        orderBy: [{ by: col("id"), direction: "asc" }],
      };
      const zones = { reportTimeZone: "UTC", sourceTimeZone: "UTC", weekStart: 1 as const };
      const query = { ...tableQuery("sqlserver", "written", stage), stages: [stage] };
      const { request, decoding } = compile(resolve(query, metadata), sqlserver, zones);
      for (const engine of engines) {
        await engine.create(
          "written",
          columns,
          WRITTEN.map((text, id) => [id, text]),
        );
        const rows = await run(engine, request, decoding, zones);
        await engine.raw(`DROP TABLE ${SQLSERVER.schema}.written`, []);
        expect(rows.map(([id, at]) => [WRITTEN[Number(id)], at])).toEqual(
          WRITTEN.map((text) => [text, parseIsoText(text, "UTC")]),
        );
      }
    });

    // Each type a column may be filtered on by its index, and what its row `n` holds.
    const STARTS = "'20200101'";
    const wall = (type: string) => `CAST(DATEADD(minute, n * 7, ${STARTS}) AS ${type})`;
    const zoned = (type: string) =>
      `CAST(DATEADD(minute, n * 7, CAST(${STARTS} AS datetime2(0))) AS ${type})`;
    const day = (x: Expr) => [
      call(">=", [x, lit("2020-02-01T05:00:00Z", "datetime")]),
      call("<", [x, lit("2020-02-02T05:00:00Z", "datetime")]),
    ];
    const amount = (x: Expr) => [call(">=", [x, lit(20)]), call("<", [x, lit(21.5)])];
    const key = (x: Expr) => [call("=", [x, lit("k77")])];
    const instants = (storage: "local" | "instant" | "epoch-seconds"): Partial<ColumnInfo> => ({
      baseType: "datetime",
      temporalStorage: storage,
    });
    const date = (x: Expr) => [
      call(">=", [x, lit("2020-02-01", "date")]),
      call("<", [x, lit("2020-02-02", "date")]),
    ];
    const id = "00000000-0000-0000-0000-";
    const SOUGHT: readonly [string, string, (x: Expr) => Expr[], Partial<ColumnInfo>?][] = [
      ["datetime", wall("datetime"), day, instants("local")],
      ["smalldatetime", wall("smalldatetime"), day, instants("local")],
      ["datetime2(0)", wall("datetime2(0)"), day, instants("local")],
      ["datetime2(7)", wall("datetime2(7)"), day, instants("local")],
      ["datetimeoffset(0)", zoned("datetimeoffset(0)"), day, instants("instant")],
      ["datetimeoffset(7)", zoned("datetimeoffset(7)"), day, instants("instant")],
      ["int", "1577836800 + n * 420", day, instants("epoch-seconds")],
      [
        "date",
        `CAST(DATEADD(day, n, ${STARTS}) AS date)`,
        date,
        { baseType: "date", temporalStorage: "date" },
      ],
      [
        "uniqueidentifier",
        `CAST(CONCAT('${id}', RIGHT(CONCAT('00000000000', n), 12)) AS uniqueidentifier)`,
        (x) => [call("=", [x, lit(`${id}000000000077`)])],
      ],
      ["money", "CAST(n AS money) / 100", amount],
      ["smallmoney", "CAST(n AS smallmoney) / 100", amount],
      ["decimal(12,2)", "CAST(n AS decimal(12, 2)) / 100", amount],
      ["float", "n / 8e0", amount],
      ["varchar(20) collate SQL_Latin1_General_CP1_CI_AS", "CONCAT('k', n)", key],
      ["varchar(20) collate Latin1_General_100_CI_AS", "CONCAT('k', n)", key],
      ["char(20) collate Latin1_General_100_CI_AS", "CONCAT('k', n)", key],
      ["nvarchar(20) collate SQL_Latin1_General_CP1_CI_AS", "CONCAT(N'k', n)", key],
      ["nvarchar(20) collate Japanese_CI_AS", "CONCAT(N'k', n)", key],
    ];
    it("reads the index of a column by a filter on it, whatever its type of time, amount, or text", async (context) => {
      for (const engine of engines) {
        if (engine.standIn !== undefined) {
          context.skip("Which index a filter reads is for SQL Server's own planner to say.");
          return;
        }
        for (const [type, value, filters, info] of SOUGHT) {
          await engine.create(
            "sought",
            [
              ["id", "int"],
              ["x", type],
            ],
            [],
          );
          const name = `${SQLSERVER.schema}.sought`;
          if (isLacking(SQLSERVER.sequence)) throw new Error(SQLSERVER.sequence.lacking);
          const { from } = SQLSERVER.sequence(1, 5000);
          await engine.raw(`INSERT INTO ${name} SELECT n, ${value} FROM ${from}`, []);
          await engine.raw(`CREATE INDEX sought_x ON ${name} (x)`, []);
          const request = compiledOn(relationOf("sought", [["x", type]], info), {
            filters: filters(col("x")),
            aggregations: COUNT,
          });
          const shape = await planShape(engine, request);
          await engine.raw(`DROP TABLE ${name}`, []);
          expect(shape?.scans, type).toBe(1);
          expect(new Set(shape?.narrowed), type).toEqual(new Set(["x"]));
        }
      }
    });

    // Custom columns, each made of the one before: how, how many, and what the last is of order 1,
    // or who refuses it.
    type Refused = "by Novi" | "by the server";
    const plus = (before: Expr) => call("+", [before, lit(1)]);
    const present = (before: Expr) => call("coalesce", [before, lit(0)]);
    const CHAINS: readonly [string, (before: Expr) => Expr, number, number | Refused][] = [
      ["read once", plus, 100, 100],
      ["read once", plus, 150, "by the server"],
      ["read twice", (before) => call("+", [before, before]), 40, "by Novi"],
      ["read once by a choice SQL Server reads it twice for", present, 8, 1],
      ["read once by a choice SQL Server reads it twice for", present, 40, "by Novi"],
      ["joined to the next", (before) => call("concat", [before, lit("")]), 40, 1],
    ];
    for (const [name, step, count, answer] of CHAINS) {
      const outcome = typeof answer === "number" ? "computes" : `is refused ${answer} for`;
      it(`${outcome} ${count} custom columns, each ${name}`, async (context) => {
        const chain = Array.from({ length: count }, (_, index) => ({
          name: `c${index}`,
          expr: index === 0 ? col("id") : step(custom(`c${index - 1}`)),
        }));
        const asked = () =>
          compiled("orders", [
            {
              custom: chain,
              filters: [call("=", [col("id"), lit(1)])],
              aggregations: [{ name: "last", expr: call("max", [custom(`c${count - 1}`)]) }],
            },
          ]);
        if (answer === "by Novi") {
          expect(asked).toThrow(formulasTooDeep("SQL Server"));
          return;
        }
        for (const engine of engines) {
          const { text, params, kinds } = asked();
          if (typeof answer === "number") {
            expect((await engine.raw(text, params, kinds)).map(([last]) => Number(last))).toEqual([
              answer,
            ]);
            continue;
          }
          if (engine.standIn !== undefined) {
            context.skip("How deep a statement may nest is for SQL Server to say.");
            return;
          }
          const failed = await engine.raw(text, params, kinds).then(
            () => undefined,
            (error: unknown) => sqlserver.mapError(error),
          );
          expect(failed?.message).toBe(formulasTooDeep("SQL Server"));
        }
      });
    }

    // Every order's `due` is past what a `bigint` holds, and no order's id is below zero.
    const past = call("+", [col("id"), lit("9223372036854775807", "number")]);
    const due = call("time-add", [col("created_at"), past], { unit: "day" });
    const later = call("time-add", [custom("due"), lit(1)], { unit: "month" });
    const year = (time: Expr) =>
      call("case", [
        call("<", [col("id"), lit(0)]),
        call("time-part", [time], { part: "year" }),
        lit(0),
      ]);
    const first: Stage = { custom: [{ name: "due", expr: due }] };
    const read = (time: Expr) => [{ name: "year", expr: call("sum", [year(time)]) }];
    for (const [name, stages] of [
      ["in the same step", [{ ...first, aggregations: read(later) }]],
      [
        "in a later step",
        [
          { ...first, fields: [col("id"), custom("due")] },
          {
            aggregations: read(call("time-add", [col("due"), lit(1)], { unit: "month" })),
          },
        ],
      ],
    ] as const satisfies readonly [string, Stage[]][]) {
      it(`moves no time that a condition keeps from the row it fails for: one made ${name}`, async () => {
        const { text, params, kinds } = compiled("orders", [...stages]);
        for (const engine of engines) {
          const rows = await engine.raw(text, params, kinds);
          expect(rows.map(([sum]) => Number(sum))).toEqual([0]);
        }
      });
    }

    it("gives no time for a move by more than any time is from another, and fails no question", async () => {
      const columns: [string, string][] = [
        ["id", "int"],
        ["x", "bigint"],
      ];
      const amounts = [col("x"), call("coalesce", [col("x"), lit(1)])];
      const units = ["minute", "week", "year"] as const;
      const years = amounts.flatMap((amount) =>
        units.map((unit) => {
          const from = lit("2024-04-05T12:00:00Z", "datetime");
          return call("time-part", [call("time-add", [from, amount], { unit })], { part: "year" });
        }),
      );
      const { text, params, kinds } = compiledOn(
        relationOf("moves", columns),
        {
          aggregations: years.flatMap((year, index) => [
            {
              name: `n${index}`,
              expr: call("sum", [call("case", [call("is-null", [year]), lit(1), lit(0)])]),
            },
            { name: `y${index}`, expr: call("max", [year]) },
          ]),
        },
        NY,
      );
      for (const engine of engines) {
        await engine.create("moves", columns, [
          [1, "9223372036854775807"],
          [2, "-9223372036854775808"],
          [3, 1],
        ]);
        const [row = []] = await engine.raw(text, params, kinds);
        expect(row.map(Number)).toEqual([2, 2024, 2, 2024, 2, 2025, 2, 2024, 2, 2024, 2, 2025]);
      }
    });

    it("computes nothing apart for custom columns that are another's value, however many", async () => {
      const names = Array.from({ length: 100 }, (_, index) => `c${index}`);
      const { text, params, kinds } = compiled("orders", [
        {
          custom: names.map((name, index) => ({
            name,
            expr: index === 0 ? col("id") : custom(`c${index - 1}`),
          })),
          filters: [call("=", [col("id"), lit(1)])],
          aggregations: names.map((name) => ({ name, expr: call("max", [custom(name)]) })),
        },
      ]);
      expect(text).not.toContain("CROSS APPLY");
      for (const engine of engines) {
        const [row = []] = await engine.raw(text, params, kinds);
        expect(row.map(Number)).toEqual(names.map(() => 1));
      }
    });

    it("moves a time 40 times, each move a custom column made of the one before", async () => {
      const units = Array.from(
        { length: 40 },
        (_, n) => (["day", "hour", "month"] as const)[n % 3],
      );
      const zones = { reportTimeZone: NY, sourceTimeZone: NY, weekStart: 1 as const };
      const after = (count: number) => {
        const query = tableQuery("sqlserver", "orders", {
          custom: [undefined, ...units.slice(0, count)].map((unit, n) => ({
            name: `c${n}`,
            expr: unit
              ? call("time-add", [custom(`c${n - 1}`), lit(1)], { unit })
              : col("created_at"),
          })),
          filters: [call("=", [col("id"), lit(1)])],
          aggregations: [{ name: "last", expr: call("max", [custom(`c${count}`)]) }],
        });
        return compile(resolve(query, metadataFrom(relations("sqlserver"))), sqlserver, zones);
      };
      for (const engine of engines) {
        const latest = async (count: number) => {
          const { request, decoding } = after(count);
          return Number((await run(engine, request, decoding, zones))[0]?.[0]);
        };
        const start = await latest(0);
        expect(await latest(40)).toBe(
          units.reduce((at, unit = "day") => addUnits(at, 1, unit, NY), start),
        );
      }
    });

    it("finds no identifier that is a text longer than a cast takes", async () => {
      const columns: [string, string][] = [["u", "uniqueidentifier"]];
      const id = "00000000-0000-0000-0000-000000000001";
      for (const engine of engines) {
        await engine.create("ids", columns, [[id]]);
        for (const [text, found] of [
          [id, 1],
          [id.padEnd(9_000, "0"), 0],
        ] as const) {
          const asked = compiledOn(relationOf("ids", columns), {
            filters: [call("=", [col("u"), lit(text)])],
            aggregations: COUNT,
          });
          const rows = await engine.raw(asked.text, asked.params, asked.kinds);
          expect(rows.map(([count]) => Number(count))).toEqual([found]);
        }
      }
    });

    it("reads text longer than a cast to a number takes as no number", async () => {
      const columns: [string, string][] = [
        ["id", "int"],
        ["t", "nvarchar(max)"],
      ];
      const { text, params, kinds } = compiledOn(relationOf("long", columns), {
        custom: [{ name: "number", expr: call("to-number", [col("t")]) }],
        fields: [custom("number")],
        orderBy: [{ by: col("id"), direction: "asc" }],
      });
      const texts = ["7", `${"0".repeat(3_999)}7`, `${"0".repeat(4_000)}7`, " 7 "];
      for (const engine of engines) {
        await engine.create(
          "long",
          columns,
          texts.map((each, index) => [index + 1, each]),
        );
        const rows = await engine.raw(text, params, kinds);
        expect(rows.map(([number]) => number && Number(number))).toEqual([7, 7, null, 7]);
      }
    });

    it("computes and stores a double nearer zero than one that is sent, and gives none for a group", async () => {
      const columns: [string, string][] = [
        ["x", "float"],
        ["y", "float"],
      ];
      const asked = (name: string, stage: Stage) => compiledOn(relationOf(name, columns), stage);
      const quotient = call("/", [col("x"), col("y")]);
      const total = (value: Expr): Stage => ({
        filters: [call(">", [value, lit(0)])],
        aggregations: [{ name: "sum", expr: call("sum", [value]) }],
      });
      const group = call("/", [call("max", [col("x")]), call("max", [col("y")])]);
      for (const engine of engines) {
        await engine.create("least", columns, [[1, 1e308]]);
        const schema = SQLSERVER.schema;
        await engine.raw(`SELECT x / y AS x, y INTO ${schema}.stored FROM ${schema}.least`, []);
        for (const [{ text, params, kinds }, value] of [
          [asked("least", total(quotient)), 1e-308],
          [asked("stored", total(col("x"))), 1e-308],
          [asked("least", { aggregations: [{ name: "ratio", expr: group }] }), 0],
        ] as const) {
          const rows = await engine.raw(text, params, kinds);
          expect(rows.map(([number]) => number && Number(number))).toEqual([value]);
        }
      }
    });

    it("shows a group of texts that differ by the blanks at their end without them, and finds all its rows", async () => {
      const table = relationOf("blanks", [
        ["id", "int"],
        ["t", "nvarchar(20) collate SQL_Latin1_General_CP1_CI_AS"],
      ]);
      const texts = ["a", "a ", "a  ", "b ", "A", " a"];
      const zones = { reportTimeZone: "UTC", sourceTimeZone: "UTC" };
      for (const engine of engines) {
        await engine.create(
          "blanks",
          table.columns.map(({ name, databaseType }) => [name, databaseType ?? ""]),
          texts.map((text, index) => [index + 1, text]),
        );
        const { text, params, kinds } = compiledOn(table, {
          breakouts: [{ name: "t", expr: col("t") }],
          aggregations: COUNT,
        });
        const groups = (await engine.raw(text, params, kinds)).map(([t, n]) => [t, Number(n)]);
        expect(groups).toEqual([
          [" a", 1],
          ["A", 1],
          ["a", 3],
          ["b", 1],
        ]);
        // The stand-in tells the blanks apart in a comparison, which SQL Server does not.
        if (engine.standIn !== undefined) continue;
        for (const [name, count] of groups) {
          const query = tableQuery("sqlserver", "blanks", {
            filters: [call("=", [col("t"), lit(String(name))])],
            aggregations: COUNT,
          });
          const found = compile(resolve(query, metadataFrom([table])), sqlserver, {
            ...zones,
            weekStart: 1,
          });
          const rows = await run(engine, found.request, found.decoding, zones);
          expect({ name, rows }).toEqual({ name, rows: [[count]] });
        }
      }
    });

    /** `number` times 1 or 1000 as plain digits: SQL Server reads no exponent as a decimal. */
    const times = (number: string, scale: 1 | 1000): string =>
      scale === 1 ? number : (Number(number) * scale).toFixed(9);

    it("groups seconds and milliseconds of any fraction where a filter finds them", async () => {
      const SECONDS = ["59.9999999", "60", "-0.0000001", "0", "1700000000.9999997", "119.99999951"];
      for (const [type, storage, scale] of [
        ["float", "epoch-seconds", 1],
        ["decimal(28,9)", "epoch-seconds", 1],
        ["float", "epoch-ms", 1000],
        ["decimal(28,9)", "epoch-ms", 1000],
      ] as const) {
        const table = relationOf("ticks", [["at", type]], {
          baseType: "datetime",
          temporalStorage: storage,
        });
        const zones = { reportTimeZone: "UTC", sourceTimeZone: "UTC", weekStart: 1 as const };
        const asked = (stage: Stage) => {
          const query = { ...tableQuery("sqlserver", "ticks", stage), stages: [stage] };
          return compile(resolve(query, metadataFrom([table])), sqlserver, zones);
        };
        for (const engine of engines) {
          await engine.create(
            "ticks",
            [["at", type]],
            SECONDS.map((seconds) => [times(seconds, scale)]),
          );
          const minute = call("time-bucket", [col("at")], { unit: "minute" });
          const grouped = asked({
            breakouts: [{ name: "minute", expr: minute }],
            aggregations: COUNT,
          });
          const groups = await run(engine, grouped.request, grouped.decoding, zones);
          expect(groups.length).toBeGreaterThan(3);
          for (const [start, count] of groups) {
            const from = new Date(Number(start));
            const to = new Date(Number(start) + 60_000);
            const found = asked({
              filters: [
                call(">=", [col("at"), lit(from.toISOString(), "datetime")]),
                call("<", [col("at"), lit(to.toISOString(), "datetime")]),
              ],
              aggregations: COUNT,
            });
            const [[same] = []] = await run(engine, found.request, found.decoding, zones);
            expect({ type, storage, from, count: same }).toEqual({ type, storage, from, count });
          }
          await engine.raw(`DROP TABLE ${SQLSERVER.schema}.ticks`, []);
        }
      }
    });

    it("computes with the least amount smallmoney holds, and with totals, exactly", async () => {
      for (const engine of engines) {
        await engine.create(
          "fees",
          [
            ["fee", "smallmoney"],
            ["wide", "decimal(38,4)"],
          ],
          [
            ["0.0001", "9999999999999999999999999999999999.9998"],
            ["-214748.3648", "0.0001"],
          ],
        );
        const table = relationOf("fees", [
          ["fee", "smallmoney"],
          ["wide", "decimal(38,4)"],
        ]);
        const value = async (stage: Stage) => {
          // As text: a client may read a decimal into a double.
          const { text, params, kinds } = compiledOn(table, stage);
          const written = `SELECT ${engine.descriptor.asText("c0")} FROM (${text}) AS amounts`;
          return (await engine.raw(written, params, kinds)).map(([only]) => String(only));
        };
        const squares = await value({
          custom: [{ name: "v", expr: call("*", [col("fee"), col("fee")]) }],
          fields: [{ type: "custom", name: "v" }],
          orderBy: [{ by: col("fee"), direction: "desc" }],
          limit: 2,
        });
        const total = await value({
          aggregations: [{ name: "v", expr: call("sum", [col("wide")]) }],
        });
        const twice = {
          name: "v",
          expr: call("+", [call("sum", [col("wide")]), lit("0.5", "number")]),
        };
        // One digit more than 38 is an error, and never a total without its places.
        const carried = await value({ aggregations: [twice] }).catch(() => "too large");
        await engine.raw(`DROP TABLE ${SQLSERVER.schema}.fees`, []);
        expect(squares).toEqual(["0.00000001", "46116860184.27387904"]);
        expect(total).toEqual(["9999999999999999999999999999999999.9999"]);
        expect(["too large", "10000000000000000000000000000000000.4999"]).toContain(
          Array.isArray(carried) ? carried[0] : carried,
        );
      }
    });

    it("moves no time past the end of 9999", async () => {
      const statement = render(
        sql`SELECT ${sqlserver.time.addLocal(raw("CAST('9999-12-31' AS datetime2(3))"), raw("1"), "day")}, ${sqlserver.time.addMinutes(raw("CAST('9999-12-31T23:59:00' AS datetime2(3))"), raw("1"))}`,
        sqlserver,
      );
      for (const engine of engines) {
        const [row] = await engine.raw(statement.text, statement.params, statement.kinds);
        expect(row).toEqual([null, null]);
      }
    });
  },
  { of: [SQLSERVER] },
);
