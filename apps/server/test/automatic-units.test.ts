import { DatabaseSync } from "node:sqlite";
import {
  AUTOMATIC_UNIT,
  call,
  col,
  dashboardRoutes,
  type Expr,
  lit,
  newId,
  type ParameterValue,
  type Query,
  querySchema,
  questionRoutes,
  type ResultSet,
  type RunEvent,
  runRoutes,
  type Stage,
  type StructuredQuery,
  TABLE_VIEW_VERSION,
} from "@novi/core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { checkQuery } from "../src/agents/tools/check-query.ts";
import { queueSync } from "../src/datasources/sync.ts";
import { connect, makeToken, structured, turnOnAgents } from "./support/agents.ts";
import { buildCombinedWorld, type CombinedWorld, rowsOf } from "./support/combined-world.ts";
import { profiled, profiledOver } from "./support/profiles.ts";
import {
  buildSampleWorld,
  rawRequest,
  runEvents,
  runResult,
  type SampleWorld,
} from "./support/sample-world.ts";
import type { TestClient } from "./support/server.ts";

/**
 * Time groupings that leave their unit to Novi, through the pipeline: the
 * unit is decided as a run is prepared, from what the filters hold the
 * column to, and everything after it (the statement, the answer's columns,
 * what is kept) knows that unit alone.
 */

const automatic = (time: Expr = col("created_at")) =>
  call("time-bucket", [time], { unit: AUTOMATIC_UNIT });
const by = (unit: string, time: Expr = col("created_at")) => call("time-bucket", [time], { unit });
const count = { name: "count", expr: call("count", []) };
const within = (from: string, to: string, time: Expr = col("created_at")) =>
  call("time-range", [time, lit(from, "date"), lit(to, "date")]);
const inTheLast = (amount: number, unit: string) =>
  call("time-relative", [col("created_at")], {
    direction: "last",
    amount,
    unit,
    includeCurrent: false,
  });

/** What an answer says of its grouping by time. */
const cut = (result: ResultSet) => {
  const { unit, displayName } = result.columns[0] ?? {};
  return [unit, displayName];
};

/** Puts back what a test changed. */
type Undo = () => Promise<void>;

let world: SampleWorld;
/** The statements compiled and executed since `watch` was called. */
let statements: { compiled: string[]; executed: number };
const watch = () => {
  statements = { compiled: [], executed: 0 };
};

beforeAll(async () => {
  world = await buildSampleWorld();
  watch();
  const { hooks } = world.server.services.pipeline;
  hooks.add("afterCompile", (view) => {
    statements.compiled.push(view.statement.text);
    return undefined;
  });
  hooks.add("afterExecute", (view) => {
    if (!view.cacheHit) statements.executed++;
    return undefined;
  });
}, 120_000);
afterAll(() => world?.stop());

const overOrders = (expr: Expr, stage: Stage = {}): StructuredQuery => ({
  ...world.table("orders"),
  stages: [{ ...stage, breakouts: [{ name: "at", expr }], aggregations: [count] }],
});
const run = (query: Query) => runResult(world.clients.admin, runRoutes.adHoc, { body: { query } });
const save = async (name: string, query: Query) =>
  (
    await world.clients.admin.ok(questionRoutes.create, {
      body: { name, collectionId: world.ids.shared, query },
    })
  ).id;

describe("the unit a run takes", () => {
  it("is the one its period fits, and what is compiled is that unit's own statement", async () => {
    for (const [filter, unit] of [
      [within("2026-02-10", "2026-02-11"), "hour"],
      [within("2026-02-01", "2026-03-01"), "day"],
      [within("2025-01-01", "2026-01-01"), "week"],
      [inTheLast(30, "day"), "day"],
      [inTheLast(3, "year"), "month"],
    ] as const) {
      watch();
      const answer = await run(overOrders(automatic(), { filters: [filter] }));
      // One statement, the question's own: none is run to learn how far the column goes.
      expect(statements.executed).toBe(1);
      const [statement] = statements.compiled;
      watch();
      const named = await run(overOrders(by(unit), { filters: [filter] }));
      expect(statements.compiled).toEqual([statement]);
      expect(cut(answer)).toEqual([unit, `Created at: ${unit[0]?.toUpperCase()}${unit.slice(1)}`]);
      expect(answer.columns).toEqual(named.columns);
      expect(rowsOf(answer)).toEqual(rowsOf(named));
      expect(answer.rowCount).toBeGreaterThan(1);
      expect(answer.rowCount).toBeLessThanOrEqual(100);
    }
  });

  describe("is the same for filters that keep the same rows", () => {
    const same = async (one: StructuredQuery, other: StructuredQuery) => {
      const [first, second] = [await run(one), await run(other)];
      expect(cut(first)[0]).toBe("day");
      expect(cut(second)).toEqual(cut(first));
      expect(rowsOf(second)).toEqual(rowsOf(first));
      expect(first.rowCount).toBeGreaterThan(1);
    };

    it("one period, and a shorter one or it", async () => {
      const month = inTheLast(30, "day");
      await same(
        overOrders(automatic(), { filters: [month] }),
        overOrders(automatic(), { filters: [call("or", [inTheLast(7, "day"), month])] }),
      );
    });

    it("a day compared with a day, and with an instant, which is compared by its day", async () => {
      const signedUp = col("signup_date");
      // A hundred days.
      const since = (at: (day: string) => Expr) => ({
        ...overOrders(automatic(signedUp), {
          filters: [
            call(">", [signedUp, at("2025-01-01")]),
            call("<=", [signedUp, at("2025-04-11")]),
          ],
        }),
        source: world.table("customers").source,
      });
      await same(
        since((day) => lit(day, "date")),
        since((day) => lit(`${day}T12:00:00Z`, "datetime")),
      );
    });
  });

  it("is counted on the clock and the week of the report", async () => {
    // A hundred days in New York touch a hundred and one of UTC's.
    const days = (options: StructuredQuery["options"]) => ({
      ...overOrders(automatic(), {
        filters: [
          call("time-range", [
            col("created_at"),
            lit("2025-01-01T05:00:00Z", "datetime"),
            lit("2025-04-11T04:00:00Z", "datetime"),
          ]),
        ],
      }),
      options,
    });
    expect(cut(await run(days({ timeZone: "America/New_York" })))[0]).toBe("day");
    expect(cut(await run(days({ timeZone: "UTC" })))[0]).toBe("week");
  });

  it("does not change as the clock moves inside a relative period, or past its ends", async () => {
    const month = overOrders(automatic(), { filters: [inTheLast(1, "month")] });
    const start = world.server.clock.now();
    const units = new Set<unknown>();
    const compiled = new Set<string>();
    try {
      for (let hours = 0; hours <= 60; hours += 12) {
        world.server.clock.set(new Date(start.getTime() + hours * 3_600_000));
        watch();
        units.add(cut(await run(month))[0]);
        for (const text of statements.compiled) compiled.add(text);
      }
    } finally {
      world.server.clock.set(start);
    }
    expect([...units]).toEqual(["day"]);
    expect(compiled.size).toBe(1);
  });

  it("comes from the column's own range only where its profile read the whole table", async () => {
    // Forty days, few enough rows to be read whole; the orders are more than a profile reads.
    const writer = new DatabaseSync(world.samplePath);
    try {
      writer.exec(`CREATE TABLE visits (id INTEGER PRIMARY KEY, created_at DATETIME NOT NULL);
        INSERT INTO visits
        WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i < 39)
        SELECT i, datetime('2026-01-01 08:30:00', '+' || i || ' days') FROM n`);
    } finally {
      writer.close();
    }
    const { services } = world.server;
    await queueSync(services, services.db, world.ids.source);
    await services.jobs.runDue();
    watch();
    const visits = await run({ ...overOrders(automatic()), source: world.table("visits").source });
    expect(cut(visits)[0]).toBe("day");
    expect(visits.rowCount).toBe(40);
    const orders = await run(overOrders(automatic()));
    expect(cut(orders)[0]).toBe("month");
    expect(statements.executed).toBe(2);
  });

  describe("ends the reading of a table where a profile made since", () => {
    const visits = (...stages: Stage[]): StructuredQuery => ({ ...world.table("visits"), stages });
    const byUnitAndId: Stage = {
      breakouts: [
        { name: "at", expr: automatic() },
        { name: "id", expr: col("id") },
      ],
      aggregations: [count],
    };
    const byId: Stage = { breakouts: [{ name: "id", expr: col("id") }], aggregations: [count] };
    const threeYears = () => profiledOver(world, "visits", "created_at", "2026-01-01", 3 * 365);
    const largerIds = () => profiled(world, "visits", "id", { min: 0, max: 4000, complete: true });

    it.each<[string, () => StructuredQuery | Promise<StructuredQuery>, () => Promise<Undo>]>([
      ["gives it another unit", () => visits({ ...byUnitAndId }), threeYears],
      [
        "gives another unit to a step its columns say nothing of",
        () => visits(byUnitAndId, byId),
        threeYears,
      ],
      [
        "gives another unit to a question it is built on",
        async () => ({
          ...visits(byId),
          source: { type: "question", questionId: await save("Visits", visits(byUnitAndId)) },
        }),
        threeYears,
      ],
      [
        "gives other bins to a condition",
        () => {
          const tens = call("bin", [col("id")], { count: 10 });
          return visits({ filters: [call(">=", [tens, lit(0)])], ...byId });
        },
        largerIds,
      ],
    ])("%s", async (_, asked, change) => {
      const query = await asked();
      const read = (after: string | null, reading: string | null) =>
        runEvents(world.clients.admin, runRoutes.queryWindow, {
          body: {
            query,
            view: { version: TABLE_VIEW_VERSION, sort: [] },
            window: { part: "rows", parent: [], after, skip: 0, limit: 10 },
            reading,
          },
        });
      const placed = (events: RunEvent[]) => {
        const end = events.find((event) => event.type === "window");
        if (end?.type !== "window") throw new Error(`No window: ${JSON.stringify(events)}`);
        return end;
      };
      const first = placed(await read(null, null));
      const second = placed(await read(first.next, first.reading.token));
      expect(second.more).toBe(true);
      const undo = await change();
      try {
        const refused = (await read(second.next, second.reading.token)).find(
          (event) => event.type === "error",
        );
        expect(refused).toMatchObject({ error: { code: "conflict" } });
      } finally {
        await undo();
      }
      // What it was chosen by is back: so is what it chooses, and the reading goes on.
      placed(await read(second.next, second.reading.token));
    });
  });

  it("does not say how far a column goes to a person whose rows of it are limited", async () => {
    const signups = {
      ...overOrders(automatic(col("signup_date"))),
      source: world.table("customers").source,
    };
    const undo = await profiledOver(world, "customers", "signup_date", "2026-01-01", 30);
    const { admin, regional } = world.clients;
    const unitFor = async (client: TestClient) =>
      cut(await runResult(client, runRoutes.adHoc, { body: { query: signups } }))[0];
    try {
      expect(await unitFor(admin)).toBe("day");
      expect(await unitFor(regional)).toBe("month");
    } finally {
      await undo();
    }
  });

  it("is what a download names its column by", async () => {
    const query = overOrders(automatic(), { filters: [within("2026-02-01", "2026-03-01")] });
    const response = await rawRequest(world.server, world.clients.admin, runRoutes.downloadAdHoc, {
      body: { query, format: "csv" },
    });
    expect(response.status).toBe(200);
    expect((await response.text()).replace(/^﻿/, "").split(/\r?\n/)[0]).toBe(
      "Created at: Day,Count",
    );
  });
});

describe("cards of a dashboard", () => {
  const period = { id: "period", name: "Period", slug: "period", type: "date-range" as const };
  let dashboard: { id: string; cards: Record<"automatic" | "again" | "days", string> };
  let question: string;

  beforeAll(async () => {
    const { admin } = world.clients;
    question = await save("Orders over time", overOrders(automatic()));
    const days = await save("Orders by day", overOrders(by("day")));
    const made = await admin.ok(dashboardRoutes.create, {
      body: { name: "Over time", collectionId: world.ids.shared },
    });
    const cards = { automatic: newId(), again: newId(), days: newId() };
    const card = (id: string, questionId: string, x: number) => ({
      id,
      tabId: null,
      kind: "question" as const,
      questionId,
      x,
      y: 0,
      w: 4,
      h: 4,
      wiring: [
        {
          parameterId: period.id,
          target: { type: "column" as const, stage: 0, column: col("created_at") },
        },
      ],
    });
    await admin.ok(dashboardRoutes.save, {
      params: { id: made.id },
      body: {
        revision: made.revision,
        name: "Over time",
        description: null,
        parameters: [period],
        tabs: [],
        cards: [
          card(cards.automatic, question, 0),
          card(cards.again, question, 4),
          card(cards.days, days, 8),
        ],
      },
    });
    dashboard = { id: made.id, cards };
  });

  const answers = async (cardIds: string[], value: ParameterValue) => {
    const events = await runEvents(world.clients.viewer, runRoutes.dashboard, {
      params: { id: dashboard.id },
      body: { cardIds, parameters: { period: value } },
    });
    return cardIds.map((key) => {
      const found = events.find((event) => event.type === "result" && event.key === key);
      if (found?.type !== "result") throw new Error(`No answer: ${JSON.stringify(events)}`);
      return found.result;
    });
  };

  it("take a coarser unit as the dashboard's filter widens, and a finer one as it narrows", async () => {
    const unitOver = async (from: string, to: string) => {
      const [answer] = await answers([dashboard.cards.automatic], { type: "absolute", from, to });
      return answer && cut(answer)[0];
    };
    expect(await unitOver("2026-02-10", "2026-02-11")).toBe("hour");
    expect(await unitOver("2026-02-01", "2026-03-01")).toBe("day");
    expect(await unitOver("2025-01-01", "2026-01-01")).toBe("week");
    expect(await unitOver("2023-01-01", "2026-01-01")).toBe("month");
  });

  it("share one statement where they show the same period, whoever named the unit", async () => {
    watch();
    const { automatic: first, again, days } = dashboard.cards;
    const month: ParameterValue = {
      type: "relative",
      direction: "last",
      amount: 30,
      unit: "day",
      includeCurrent: false,
    };
    const shown = await answers([first, again, days], month);
    expect(shown.map((answer) => cut(answer)[0])).toEqual(["day", "day", "day"]);
    expect(statements.executed).toBe(1);
    expect(new Set(statements.compiled).size).toBe(1);
  });

  it("leave the saved question as it is: automatic, with the columns it has by itself", async () => {
    const { admin } = world.clients;
    await runResult(admin, runRoutes.question, { params: { id: question }, body: {} });
    const before = await admin.ok(questionRoutes.get, { params: { id: question } });
    expect(before.resultColumns[0]).toMatchObject({ unit: "month" });
    await answers([dashboard.cards.automatic], {
      type: "absolute",
      from: "2026-02-10",
      to: "2026-02-11",
    });
    const after = await admin.ok(questionRoutes.get, { params: { id: question } });
    expect(after).toEqual(before);
    expect(after.query).toEqual(overOrders(automatic()));
  });
});

describe("a question built on a saved one", () => {
  it("fits its own grouping to the period the saved one holds, and leaves the saved one's alone", async () => {
    const february = await save("February's orders", {
      ...world.table("orders"),
      stages: [{ filters: [within("2026-02-01", "2026-03-01")] }],
    });
    const onFebruary = await run({
      ...overOrders(automatic()),
      source: { type: "question", questionId: february },
    });
    expect(cut(onFebruary)[0]).toBe("day");

    const byDay = await save(
      "February's orders over time",
      overOrders(automatic(), { filters: [within("2026-02-01", "2026-03-01")] }),
    );
    const oneDay = await run({
      ...world.table("orders"),
      source: { type: "question", questionId: byDay },
      stages: [{ filters: [within("2026-02-10", "2026-02-11", col("at"))] }],
    });
    // The day read is one of the saved question's days, not cut again into hours.
    expect(cut(oneDay)).toEqual(["day", "Created at: Day"]);
    expect(oneDay.rowCount).toBe(1);
  });
});

describe("an agent", () => {
  it("may leave the unit to Novi, and is told the one it came to", async () => {
    const { admin } = world.clients;
    await turnOnAgents(admin, { results: "rows" });
    const token = await makeToken(admin, ["data:read"]);
    const client = await connect(world.server, token.secret);
    try {
      const query = overOrders(automatic(), { filters: [within("2025-01-01", "2026-01-01")] });
      const checked = structured(
        await client.callTool({ name: "check_query", arguments: { query } }),
      );
      expect(checked).toMatchObject({
        ok: true,
        data: {
          problems: [],
          sentence: expect.stringContaining("by Created at: Automatic"),
          columns: [
            { name: "at", displayName: "Created at: Week", unit: "week" },
            { name: "count" },
          ],
        },
      });
      const ran = await client.callTool({ name: "run_query", arguments: { query } });
      expect(ran.isError ?? false).toBe(false);
      expect(JSON.stringify(structured(ran))).toContain("Created at: Week");

      // Under a name of its own too, which says nothing of a unit.
      const [stage] = query.stages;
      const named = {
        ...query,
        stages: [{ ...stage, breakouts: [{ name: "at", displayName: "When", expr: automatic() }] }],
      };
      for (const name of ["check_query", "run_query"]) {
        const { data } = structured(await client.callTool({ name, arguments: { query: named } }));
        expect(data).toMatchObject({
          columns: [{ name: "at", displayName: "When", unit: "week" }, { name: "count" }],
        });
        if (name === "check_query") {
          expect(data).toMatchObject({ sentence: expect.stringContaining("by When: Automatic") });
        }
      }
    } finally {
      await client.close();
    }
  });
});

describe("what check_query says of a sort", () => {
  it("is what a query document takes", async () => {
    const [, sorts, output] =
      /"orderBy" \((\[.+?\]); in a stage that groups, "by" is (\{.+?\})\)/.exec(
        checkQuery.description,
      ) ?? [];
    if (sorts === undefined || output === undefined) throw new Error("It says nothing of a sort.");
    const as = (by: string): unknown =>
      JSON.parse(sorts.replace("<expression>", by).replace('"asc"|"desc"', '"desc"'));
    const accepts = async (stage: unknown) => {
      const query = querySchema.parse({ ...world.table("orders"), stages: [stage] });
      expect((await run(query)).rowCount).toBeGreaterThan(0);
    };
    await accepts({ orderBy: as(JSON.stringify(col("total"))), limit: 3 });
    await accepts({
      breakouts: [{ name: "status", expr: col("status") }],
      aggregations: [count],
      orderBy: as(output.replace(/<.+?>/, "count")),
    });
  });
});

describe("over several data sources", () => {
  let combined: CombinedWorld;
  beforeAll(async () => {
    combined = await buildCombinedWorld();
  }, 120_000);
  afterAll(() => combined?.stop());

  const withTiers = (grouping: Expr, filters: Expr[]): StructuredQuery => ({
    ...combined.table("shop", "orders"),
    stages: [
      {
        joins: [
          {
            alias: "a",
            strategy: "inner",
            source: combined.joined("ledger", "accounts"),
            on: call("=", [col("customer_id"), col("customer_id", { join: "a" })]),
          },
        ],
        filters,
        breakouts: [{ name: "at", expr: grouping }],
        aggregations: [count],
      },
    ],
  });
  const runCombined = (query: Query) =>
    runResult(combined.clients.admin, runRoutes.adHoc, { body: { query } });

  it("the rows are cut in the unit that fits the question's period", async () => {
    const filters = [within("2024-01-01", "2024-03-01")];
    const answer = await runCombined(withTiers(automatic(), filters));
    expect(cut(answer)).toEqual(["day", "Created at: Day"]);
    expect(rowsOf(answer)).toEqual(rowsOf(await runCombined(withTiers(by("day"), filters))));
    expect(answer.rowCount).toBe(3);
  });

  it("a number of bins divides the range the question's filters hold", async () => {
    const bins = (options: Record<string, number>, ...filters: Expr[]) =>
      runCombined(withTiers(call("bin", [col("total")], options), filters));
    // The totals go from 1 to 20.25, as a profile of the whole table says.
    const whole = await bins({ count: 10 });
    expect(whole.columns[0]?.binning).toEqual({ width: 2, origin: 0 });
    const upToTen = call("between", [col("total"), lit(0), lit(10)]);
    const answer = await bins({ count: 10 }, upToTen);
    expect(answer.columns[0]?.binning).toEqual({ width: 1, origin: 1 });
    expect(rowsOf(answer)).toEqual(rowsOf(await bins({ width: 1, origin: 1 }, upToTen)));
    expect(answer.rowCount).toBeGreaterThan(1);
  });

  it("those of a saved question it reads divide the column's own", async () => {
    const steps = async (options: Record<string, number>) => {
      const { id } = await combined.clients.admin.ok(questionRoutes.create, {
        body: {
          name: "Orders up to ten",
          collectionId: combined.ids.shared,
          query: {
            ...combined.table("shop", "orders"),
            stages: [
              {
                filters: [call("between", [col("total"), lit(0), lit(10)])],
                breakouts: [
                  { name: "customer_id", expr: col("customer_id") },
                  { name: "step", expr: call("bin", [col("total")], options) },
                ],
                aggregations: [count],
              },
            ],
          },
        },
      });
      const query = withTiers(col("step"), []);
      return runCombined({ ...query, source: { type: "question", questionId: id } });
    };
    const answer = await steps({ count: 10 });
    expect(answer.columns[0]?.binning).toEqual({ width: 2, origin: 0 });
    expect(rowsOf(answer)).toEqual(rowsOf(await steps({ width: 2, origin: 0 })));
    expect(answer.rowCount).toBeGreaterThan(1);
  });
});
