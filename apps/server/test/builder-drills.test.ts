import { DatabaseSync } from "node:sqlite";
import { PGlite } from "@electric-sql/pglite";
import {
  type BaseType,
  type ClickedValue,
  call,
  col,
  custom,
  lit,
  type MetadataProvider,
  metadataFrom,
  SQLITE_FUNCTIONS,
  type StructuredQuery,
  type TemporalStorage,
} from "@novi/core";
import { type Drill, drillChoices, drills, resolve } from "@novi/query";
import { compile, type Dialect, postgres, sqlite } from "@novi/sql";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

/**
 * Drills on the builder's question: Orders with Reviews joined by customer,
 * a column of one's own (Net, a formula), a filter on it, a summary by
 * formula grouped by month, and a filter on the result. Each drill a click
 * on its answer offers is compiled and run, on SQLite and on PGlite, and
 * the rows it gives are held against the counts the question itself gives
 * and against the rows worked out here.
 */

interface Order {
  id: number;
  customer: string;
  at: string;
  total: number;
  discount: number | null;
}

/**
 * Three months. Customer c1 has two reviews, so each of its orders is two
 * rows once Reviews is joined; c2 has none. Order 2's Net falls under the
 * filter and order 5's over it; order 4 was stored finer than the
 * millisecond.
 */
const ORDERS: Order[] = [
  { id: 1, customer: "c1", at: "2024-01-05T10:00:00Z", total: 100, discount: 10 },
  { id: 2, customer: "c2", at: "2024-01-20T12:00:00Z", total: 15, discount: null },
  { id: 3, customer: "c1", at: "2024-02-03T09:30:00Z", total: 200, discount: null },
  { id: 4, customer: "c3", at: "2024-02-14T18:00:00.123456Z", total: 80, discount: null },
  { id: 5, customer: "c2", at: "2024-02-27T23:59:59Z", total: 600, discount: null },
  { id: 6, customer: "c3", at: "2024-03-01T00:00:00Z", total: 50, discount: 5 },
];
const REVIEWS = [
  { id: 1, customer: "c1", rating: 5 },
  { id: 2, customer: "c1", rating: 3 },
  { id: 3, customer: "c3", rating: 4 },
];

/** How an engine stores the order's time: the type its metadata names, and how values are kept. */
interface TimeStorage {
  databaseType: string;
  temporalStorage: TemporalStorage;
}

const column = (
  name: string,
  baseType: BaseType,
  time: TimeStorage = { databaseType: "TEXT", temporalStorage: "iso-text" },
) => ({
  name,
  displayName: name.replace(/^./, (first) => first.toUpperCase()),
  baseType,
  databaseType: baseType === "datetime" ? time.databaseType : baseType === "string" ? "TEXT" : null,
  semanticType: null,
  temporalStorage: baseType === "datetime" ? time.temporalStorage : null,
  primaryKey: name === "id",
  foreignKey: null,
  visibility: "visible" as const,
  display: null,
  fingerprint: null,
});

/** The tables' metadata as an engine's would read: the time's type as that engine names it. */
const metadataOf = (time: TimeStorage) =>
  metadataFrom([
    {
      schema: null,
      name: "orders",
      displayName: "Orders",
      columns: [
        column("id", "integer"),
        column("customer", "string"),
        column("at", "datetime", time),
        column("total", "float"),
        column("discount", "float"),
      ],
    },
    {
      schema: null,
      name: "reviews",
      displayName: "Reviews",
      columns: [column("id", "integer"), column("customer", "string"), column("rating", "integer")],
    },
  ]);

/** What a click is read with: the clicks do not depend on how an engine stores its times. */
const metadata = metadataOf({ databaseType: "DATETIME", temporalStorage: "iso-text" });

const OPTIONS = { reportTimeZone: "UTC", weekStart: 1, maxRows: 10_000 } as const;

/** An engine the drills run on: its dialect, and its rows for a statement as plain values. */
interface Engine {
  name: string;
  dialect: Dialect;
  metadata: MetadataProvider;
  rows(text: string, params: readonly unknown[]): Promise<unknown[][]>;
}

function onSqlite(): Engine {
  const db = new DatabaseSync(":memory:");
  const own = { deterministic: true, directOnly: true, useBigIntArguments: true };
  for (const [name, fn] of Object.entries(SQLITE_FUNCTIONS.scalar)) {
    db.function(name, own, fn as never);
  }
  for (const [name, aggregate] of Object.entries(SQLITE_FUNCTIONS.aggregate)) {
    db.aggregate(name, { ...own, ...aggregate } as never);
  }
  db.exec(
    "CREATE TABLE orders (id INTEGER, customer TEXT, at TEXT, total REAL, discount REAL);" +
      "CREATE TABLE reviews (id INTEGER, customer TEXT, rating INTEGER);",
  );
  const order = db.prepare("INSERT INTO orders VALUES (?, ?, ?, ?, ?)");
  for (const row of ORDERS) order.run(row.id, row.customer, row.at, row.total, row.discount);
  const review = db.prepare("INSERT INTO reviews VALUES (?, ?, ?)");
  for (const row of REVIEWS) review.run(row.id, row.customer, row.rating);
  return {
    name: "SQLite",
    dialect: sqlite,
    metadata: metadataOf({ databaseType: "DATETIME", temporalStorage: "iso-text" }),
    rows: async (text, params) => {
      const statement = db.prepare(text);
      statement.setReturnArrays(true);
      return statement.all(...(params as never[])) as unknown as unknown[][];
    },
  };
}

let pglite: PGlite;

async function onPglite(): Promise<Engine> {
  pglite = await PGlite.create();
  await pglite.exec(
    "CREATE TABLE orders (id integer, customer text, at timestamptz(6), total double precision, discount double precision);" +
      "CREATE TABLE reviews (id integer, customer text, rating integer);",
  );
  for (const row of ORDERS) {
    await pglite.query("INSERT INTO orders VALUES ($1, $2, $3, $4, $5)", [
      row.id,
      row.customer,
      row.at,
      row.total,
      row.discount,
    ]);
  }
  for (const row of REVIEWS) {
    await pglite.query("INSERT INTO reviews VALUES ($1, $2, $3)", [
      row.id,
      row.customer,
      row.rating,
    ]);
  }
  return {
    name: "PGlite",
    dialect: postgres,
    metadata: metadataOf({ databaseType: "timestamp with time zone", temporalStorage: "instant" }),
    rows: async (text, params) =>
      (await pglite.query<unknown[]>(text, params as unknown[], { rowMode: "array" })).rows,
  };
}

const engines: Engine[] = [];
beforeAll(async () => {
  engines.push(onSqlite(), await onPglite());
});
afterAll(async () => {
  await pglite?.close();
});

/** A question's rows on an engine, by column name: numbers as numbers, times as epoch milliseconds. */
async function run(engine: Engine, query: StructuredQuery) {
  const resolved = resolve(query, engine.metadata);
  const compiled = compile(resolved, engine.dialect, OPTIONS);
  const rows = await engine.rows(compiled.request.text, compiled.request.params);
  return rows.map((row) => {
    const named: Record<string, number | string | null> = {};
    compiled.columns.forEach((output, index) => {
      const value = row[index];
      named[output.name] =
        value === null || value === undefined
          ? null
          : value instanceof Date
            ? value.getTime()
            : typeof value === "bigint"
              ? Number(value)
              : output.baseType === "datetime" && typeof value === "string"
                ? Date.parse(value)
                : typeof value === "string" && /^-?\d+(\.\d+)?$/.test(value)
                  ? Number(value)
                  : (value as number | string);
    });
    return named;
  });
}

const net = call("-", [col("total"), call("coalesce", [col("discount"), lit(0)])]);
const month = call("time-bucket", [col("at")], { unit: "month" });
const JAN = Date.UTC(2024, 0, 1);
const FEB = Date.UTC(2024, 1, 1);
const MAR = Date.UTC(2024, 2, 1);

/** Orders with Reviews by customer, adding Net, where Net is between 20 and 500. */
const rowsStage = {
  joins: [
    {
      alias: "reviews",
      source: { type: "table" as const, schema: null, table: "reviews" },
      strategy: "left" as const,
      on: call("=", [col("customer"), col("customer", { join: "reviews" })]),
    },
  ],
  custom: [{ name: "net", expr: net, displayName: "Net" }],
  filters: [call("between", [custom("net"), lit(20), lit(500)])],
};

/** The builder's question: Sum of Net ÷ Count (and the count) by month, keeping months over 50. */
const QUESTION: StructuredQuery = {
  type: "structured",
  version: 1,
  datasourceId: "0193a000-0000-7000-8000-000000000001",
  source: { type: "table", schema: null, table: "orders" },
  stages: [
    {
      ...rowsStage,
      breakouts: [{ name: "month", expr: month }],
      aggregations: [
        {
          name: "ratio",
          expr: call("/", [call("sum", [custom("net")]), call("count", [])]),
        },
        { name: "rows", expr: call("count", []) },
      ],
    },
    { filters: [call(">", [col("ratio"), lit(50)])] },
  ],
};

/** The same rows, not summarized, with each row's order id and Net. */
const ROWS: StructuredQuery = {
  ...QUESTION,
  stages: [{ ...rowsStage, fields: [col("id"), col("at"), custom("net")] }],
};

const offered = (found: readonly Drill[], label: string): StructuredQuery => {
  const choices = found.flatMap(drillChoices);
  const choice = choices.find((each) => each.label === label);
  if (!choice) {
    throw new Error(`No "${label}" among ${choices.map((each) => each.label).join(", ")}.`);
  }
  return choice.query;
};

/** The order ids of a question's rows, sorted. */
const ids = (rows: Record<string, unknown>[]) =>
  rows.map((row) => Number(row.id)).sort((a, b) => a - b);

describe("drills on the builder's question", () => {
  it("answers as worked out here: months over 50, with the rows a join repeats counted", async () => {
    for (const engine of engines) {
      const rows = await run(engine, QUESTION);
      expect(rows, engine.name).toEqual([
        { month: JAN, ratio: 90, rows: 2 },
        { month: FEB, ratio: 160, rows: 3 },
      ]);
    }
  });

  it("a bar's rows are those its count counts: the month's, joined, Net in range", async () => {
    const found = drills(
      QUESTION,
      [
        { column: "month", from: FEB, to: MAR },
        { column: "ratio", value: 160 },
      ],
      metadata,
    );
    const these = offered(found, "See these Orders");
    for (const engine of engines) {
      const rows = await run(engine, these);
      // Order 3 twice (two reviews of c1), order 4 once; order 5's Net is over 500.
      expect(ids(rows), engine.name).toEqual([3, 3, 4]);
    }
  });

  it("a filter by a bar's value keeps the month it was clicked on", async () => {
    const found = drills(QUESTION, [{ column: "ratio", value: 160 }], metadata);
    for (const engine of engines) {
      const rows = await run(engine, offered(found, "Sum of Net ÷ Count is 160"));
      expect(rows, engine.name).toEqual([{ month: FEB, ratio: 160, rows: 3 }]);
    }
  });

  it("a zoom on a month gives its weeks, whose counts add up to the month's", async () => {
    const found = drills(QUESTION, [{ column: "month", from: FEB, to: MAR }], metadata);
    for (const engine of engines) {
      const rows = await run(engine, offered(found, "See this month by week"));
      const weeks = rows.map((row) => Number(row.month));
      expect(
        weeks.every((week) => week >= FEB - 7 * 86_400_000 && week < MAR),
        engine.name,
      ).toBe(true);
      expect(
        rows.reduce((total, row) => total + Number(row.rows), 0),
        engine.name,
      ).toBe(3);
    }
  });

  it("a cell of Net, a formula with no inverse, filters Net itself", async () => {
    const found = drills(ROWS, [{ column: "net", value: 200 }], metadata);
    const filter = offered(found, "Net is 200");
    expect(filter.stages[0]?.filters?.at(-1)).toEqual(call("=", [custom("net"), lit(200)]));
    for (const engine of engines) {
      expect(ids(await run(engine, filter)), engine.name).toEqual([3, 3]);
    }
  });

  it("a cell of a time stored finer than the millisecond gives its row", async () => {
    const shown = Date.parse("2024-02-14T18:00:00.123Z");
    const found = drills(ROWS, [{ column: "at", value: shown }], metadata);
    for (const engine of engines) {
      expect(
        ids(await run(engine, offered(found, "At is on February 14, 2024 at 18:00:00.123"))),
        engine.name,
      ).toEqual([4]);
    }
  });
});

/** The summaries of the builder's question: Sum of Net ÷ Count, and the count of rows. */
const summaries = QUESTION.stages[0]?.aggregations ?? [];

/** Sum of Net, and the count, by month: what a later stage works a ratio out from. */
const byMonth = {
  ...rowsStage,
  breakouts: [{ name: "month", expr: month }],
  aggregations: [
    { name: "sum_net", expr: call("sum", [custom("net")]) },
    { name: "rows", expr: call("count", []) },
  ],
};
const ratio = {
  name: "ratio",
  expr: call("/", [col("sum_net"), col("rows")]),
  displayName: "Ratio",
};

/** The ratio worked out in a later stage, keeping months whose ratio is over 85. */
const LATER_RATIO: StructuredQuery = {
  ...QUESTION,
  stages: [byMonth, { custom: [ratio], filters: [call(">", [custom("ratio"), lit(85)])] }],
};

/** The same, with the month's number beside the ratio: a later column that reads the month. */
const LATER_MONTH_NUMBER: StructuredQuery = {
  ...QUESTION,
  stages: [
    byMonth,
    {
      custom: [
        ratio,
        {
          name: "month_number",
          expr: call("time-part", [col("month")], { part: "month-of-year" }),
        },
      ],
      filters: [call(">", [custom("ratio"), lit(85)])],
    },
  ],
};

/**
 * Questions on the builder's stage whose groups a zoom or a split starts
 * again from, each with what it says of its groups beyond them.
 */
const REGROUPED: { name: string; query: StructuredQuery }[] = [
  { name: "a ratio worked out in a later stage, filtered on", query: LATER_RATIO },
  { name: "a later column that reads the month", query: LATER_MONTH_NUMBER },
  {
    // Over 85, which both months are and February's second week (80) is not.
    name: "a later filter on the summary",
    query: {
      ...QUESTION,
      stages: [
        { ...rowsStage, breakouts: [{ name: "month", expr: month }], aggregations: summaries },
        { filters: [call(">", [col("ratio"), lit(85)])] },
      ],
    },
  },
  {
    name: "a sort and a limit in the grouping stage",
    query: {
      ...QUESTION,
      stages: [
        {
          ...rowsStage,
          breakouts: [{ name: "month", expr: month }],
          aggregations: summaries,
          orderBy: [{ by: { type: "output", name: "rows" }, direction: "desc" }],
          limit: 1,
        },
      ],
    },
  },
  {
    name: "a later stage that adds a column",
    query: {
      ...QUESTION,
      stages: [
        { ...rowsStage, breakouts: [{ name: "month", expr: month }], aggregations: summaries },
        { custom: [{ name: "twice", expr: call("*", [col("ratio"), lit(2)]) }] },
      ],
    },
  },
  {
    name: "two groupings",
    query: {
      ...QUESTION,
      stages: [
        {
          ...rowsStage,
          breakouts: [
            { name: "month", expr: month },
            { name: "customer", expr: col("customer") },
          ],
          aggregations: summaries,
        },
      ],
    },
  },
];

/** The start of the month after the one `start` begins. */
const nextMonth = (start: number) => {
  const date = new Date(start);
  return Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1, 1);
};

describe("a drill that changes the groups, on the builder's stage", () => {
  for (const { name, query } of REGROUPED) {
    it(`${name}: a zoom's and every split's groups add up to the clicked group's rows`, async () => {
      for (const engine of engines) {
        const answer = await run(engine, query);
        expect(answer.length, engine.name).toBeGreaterThan(0);
        for (const row of answer) {
          // A bar's click: its month as the span it stands for, its other groups, its summary.
          const clicked: ClickedValue[] = [
            { column: "month", from: Number(row.month), to: nextMonth(Number(row.month)) },
            ...("customer" in row ? [{ column: "customer", value: row.customer ?? null }] : []),
            { column: "ratio", value: row.ratio ?? null },
          ];
          const found = drills(query, clicked, metadata);
          const regroupings = [
            ...found.filter((drill) => drill.kind === "zoom"),
            ...(found.find((drill) => drill.kind === "breakout")?.options ?? []),
          ];
          expect(
            found
              .map((drill) => drill.kind)
              .filter((kind) => kind === "zoom" || kind === "breakout"),
            engine.name,
          ).toEqual(["zoom", "breakout"]);
          for (const drill of regroupings) {
            if (!drill.query) throw new Error(`"${drill.label}" has no question`);
            const groups = await run(engine, drill.query);
            const held = groups.reduce((total, group) => total + Number(group.rows), 0);
            expect(held, `${engine.name}, ${drill.label}, at ${JSON.stringify(row)}`).toBe(
              row.rows,
            );
          }
        }
      }
    });
  }
});

/**
 * The rows the builder's stage summarizes, worked out here: each order
 * once for each review of its customer (once where it has none), where its
 * Net is between 20 and 500.
 */
const STAGE_ROWS = ORDERS.flatMap((order) => {
  const net = order.total - (order.discount ?? 0);
  if (net < 20 || net > 500) return [];
  const reviews = REVIEWS.filter((review) => review.customer === order.customer).length;
  return Array.from({ length: Math.max(1, reviews) }, () => ({
    at: Date.parse(order.at),
    customer: order.customer,
    net,
  }));
});

/** The Monday the week of `at` starts on, on UTC's clock. */
const weekOf = (at: number) => {
  const date = new Date(at);
  const day = Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate());
  return day - ((date.getUTCDay() + 6) % 7) * 86_400_000;
};

/** The count and Sum of Net ÷ Count of the stage's rows in the month `start` begins, by `key`, worked out here. */
function ratiosBy(start: number, key: (row: (typeof STAGE_ROWS)[number]) => string | number) {
  const groups = new Map<string | number, { rows: number; sum: number }>();
  for (const row of STAGE_ROWS) {
    if (row.at < start || row.at >= nextMonth(start)) continue;
    const group = groups.get(key(row)) ?? { rows: 0, sum: 0 };
    groups.set(key(row), { rows: group.rows + 1, sum: group.sum + row.net });
  }
  return [...groups]
    .map(([group, { rows, sum }]) => ({ group, rows, ratio: sum / rows }))
    .sort((a, b) => String(a.group).localeCompare(String(b.group)));
}

/** A drill's groups as `ratiosBy` gives them: each by `column`, with its count and ratio. */
const groupsOf = (rows: Record<string, number | string | null>[], column: string) =>
  rows
    .map((row) => ({
      group: row[column] ?? null,
      rows: Number(row.rows),
      ratio: Number(row.ratio),
    }))
    .sort((a, b) => String(a.group).localeCompare(String(b.group)));

describe("what later stages compute, carried by a zoom and a split", () => {
  it("a zoom on a bar of a later stage's ratio shows the ratio of each week, as its rows give it", async () => {
    for (const engine of engines) {
      const answer = await run(engine, LATER_RATIO);
      expect(answer.map((row) => row.month)).toEqual([JAN, FEB]);
      for (const row of answer) {
        const clicked: ClickedValue[] = [
          { column: "month", from: Number(row.month), to: nextMonth(Number(row.month)) },
          { column: "ratio", value: row.ratio ?? null },
        ];
        const zoom = offered(drills(LATER_RATIO, clicked, metadata), "See this month by week");
        // The ratio is carried; the filter on the months' ratios is not.
        expect(zoom.stages.slice(1)).toEqual([{ custom: [ratio] }]);
        const weeks = groupsOf(await run(engine, zoom), "month");
        const expected = ratiosBy(Number(row.month), (each) => weekOf(each.at));
        expect(
          weeks.map((week) => [week.group, week.rows]),
          engine.name,
        ).toEqual(expected.map((week) => [week.group, week.rows]));
        weeks.forEach((week, index) => {
          expect(week.ratio, `${engine.name}, the week of ${week.group}`).toBeCloseTo(
            expected[index]?.ratio ?? Number.NaN,
            9,
          );
        });
      }
      // February's second week is under 85, and shown: the filter was on the months.
      const february = await run(
        engine,
        offered(
          drills(
            LATER_RATIO,
            [
              { column: "month", from: FEB, to: MAR },
              { column: "ratio", value: 160 },
            ],
            metadata,
          ),
          "See this month by week",
        ),
      );
      expect(
        february.some((week) => Number(week.ratio) === 80),
        engine.name,
      ).toBe(true);
    }
  });

  it("a split carries the ratio where it resolves, and is the split without it where a later column read the month it replaces", async () => {
    const clicked: ClickedValue[] = [
      { column: "month", from: FEB, to: MAR },
      { column: "ratio", value: 160 },
    ];
    const split = (query: StructuredQuery) => {
      const choices = drills(query, clicked, metadata).find((drill) => drill.kind === "breakout");
      const choice = choices?.options?.find((option) => option.label === "Customer");
      if (!choice) throw new Error("No split by Customer is offered.");
      return choice.query;
    };
    const carried = split(LATER_RATIO);
    expect(carried.stages.slice(1)).toEqual([{ custom: [ratio] }]);
    // The month's number reads the month, which a split by customer replaces: the split is the cut one.
    const cut = split(LATER_MONTH_NUMBER);
    expect(cut.stages).toHaveLength(1);
    // A zoom keeps the month, so the month's number still resolves and is carried.
    const zoom = offered(drills(LATER_MONTH_NUMBER, clicked, metadata), "See this month by week");
    expect(zoom.stages[1]?.custom?.map((column) => column.name)).toEqual(["ratio", "month_number"]);
    for (const engine of engines) {
      const customers = groupsOf(await run(engine, carried), "customer");
      expect(customers, engine.name).toEqual(
        ratiosBy(FEB, (row) => row.customer).map((group) => ({
          ...group,
          ratio: expect.closeTo(group.ratio, 9),
        })),
      );
      const without = await run(engine, cut);
      expect(
        without.reduce((total, row) => total + Number(row.rows), 0),
        engine.name,
      ).toBe(3);
      expect(
        without.every((row) => !("ratio" in row)),
        engine.name,
      ).toBe(true);
    }
  });
});
