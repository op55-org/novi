import { DatabaseSync } from "node:sqlite";
import {
  call,
  col,
  dashboardRoutes,
  datasourceRoutes,
  formatDay,
  lit,
  metadataRoutes,
  newId,
  permissionRoutes,
  questionRoutes,
  type RunEvent,
  resultRows,
  runRoutes,
  type StructuredQuery,
  settingsRoutes,
  type WeekStart,
  zonedParts,
} from "@novi/core";
import { and, eq, inArray } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { queueSync } from "../src/datasources/sync.ts";
import { dataSources, queryExecutions } from "../src/db/schema.ts";
import { HOOK_POINTS, type HookPoint, type RunHook } from "../src/pipeline/pipeline.ts";
import { statementSent } from "./support/engine-host.ts";
import { sampleWorld } from "./support/sample-copies.ts";
import {
  buildSampleWorld,
  rawRequest,
  runError,
  runEvents,
  runResult,
  type SampleWorld,
} from "./support/sample-world.ts";
import { changeSource } from "./support/server.ts";
import { readField, tablesWithFields } from "./support/tables.ts";
import { counting, waitFor } from "./support/waiting.ts";

/**
 * Runs through the real pipeline: dashboards, limits, cancellation, time
 * zones, recording, profiling, the cache, and places for runs.
 */

/** Each output row costs SQLite millions of steps, so it runs for minutes unless stopped. */
const ENDLESS =
  "WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM c WHERE x < 1000000000000) SELECT x FROM c WHERE x % 5000000 = 0";

/** One step of hours: SQLite does not return to JavaScript until the count is done. */
const LONG_STEP =
  "WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM c WHERE x < 1000000000000) SELECT count(*) AS n FROM c";

/**
 * Rounds of 100 ms a stopped SQLite run has to give back its places. Its
 * process is ended, not asked: in one long step it could not answer. So this
 * is short of the two seconds a process that is asked is given.
 */
const ENDED_AT_ONCE = 15;

type Row = Record<string, string | number | null>;

const byKey = (events: RunEvent[], key: string) =>
  events.filter((event) => "key" in event && event.key === key);

describe("with the server's own limits", () => {
  let world: SampleWorld;
  beforeAll(async () => {
    world = await sampleWorld();
  });
  afterAll(() => world?.stop());
  const sql = (text: string, ...params: (string | number)[]) =>
    world.sample.prepare(text).all(...params) as Row[];

  describe("dashboard runs", () => {
    it("stream several cards with a forbidden one among them, saying nothing of it", async () => {
      const cards = world.ids.cards;
      const response = await world.clients.viewer.call(runRoutes.dashboard, {
        params: { id: world.ids.dashboard },
        body: { cardIds: Object.values(cards) },
      });
      const text = String(response.body);
      const events = text
        .split("\n")
        .filter((line) => line !== "")
        .map((line) => JSON.parse(line) as RunEvent);
      expect(events.at(-1)).toEqual({ type: "done" });
      expect(byKey(events, cards.finance)).toEqual([
        { type: "started", key: cards.finance, runId: expect.any(String) },
        {
          type: "error",
          key: cards.finance,
          error: { code: "forbidden", message: "You do not have access to this question." },
        },
      ]);
      for (const key of [
        cards.byStatus,
        cards.native,
        cards.byStatusAgain,
        cards.byCountryVia,
        cards.recent,
      ]) {
        expect(byKey(events, key).map((event) => event.type)).toEqual(["started", "result"]);
      }
      expect(text).not.toContain("Revenue");
    });

    it("run identical statements once", async () => {
      let executions = 0;
      let counting = true;
      world.server.services.pipeline.hooks.add("afterExecute", (view) => {
        if (counting && !view.cacheHit) executions++;
        return undefined;
      });
      const events = await runEvents(world.clients.viewer, runRoutes.dashboard, {
        params: { id: world.ids.dashboard },
        body: {
          cardIds: [world.ids.cards.byStatus, world.ids.cards.byStatusAgain],
          parameters: { status: "Returned" },
        },
      });
      counting = false;
      expect(executions).toBe(1);
      const runIds = events.flatMap((event) =>
        event.type === "result" ? [event.result.runId] : [],
      );
      expect(runIds).toHaveLength(2);
      const rows = await world.server.services.db
        .select({ cacheHit: queryExecutions.cacheHit })
        .from(queryExecutions)
        .where(inArray(queryExecutions.id, runIds));
      expect(rows.map((row) => row.cacheHit).sort()).toEqual([false, true]);
      // Both say the one instant their data is of, and neither came from the cache.
      const results = events.flatMap((event) => (event.type === "result" ? [event.result] : []));
      expect(results.map((result) => result.fromCache)).toEqual([false, false]);
      expect(results[0]?.computedAt).toBe(world.server.clock.now().toISOString());
      expect(results[1]?.computedAt).toBe(results[0]?.computedAt);
    });

    it("apply filters through each card's wiring, including through a foreign key", async () => {
      const cards = world.ids.cards;
      const events = await runEvents(world.clients.viewer, runRoutes.dashboard, {
        params: { id: world.ids.dashboard },
        body: {
          cardIds: [cards.byStatus, cards.byCountryVia],
          parameters: { status: "Cancelled", country: "France" },
        },
      });
      const result = (key: string) => {
        const found = byKey(events, key).find((event) => event.type === "result");
        if (found?.type !== "result") throw new Error(JSON.stringify(byKey(events, key)));
        return resultRows(found.result);
      };
      expect(result(cards.byStatus)).toEqual(
        sql(
          "SELECT status, count(*) AS count FROM orders WHERE status = 'Cancelled' GROUP BY status",
        ),
      );
      expect(result(cards.byCountryVia)).toEqual(
        sql(
          "SELECT c.country AS country, count(*) AS count FROM orders o JOIN customers c ON c.id = o.customer_id WHERE o.status = 'Cancelled' AND c.country = 'France' GROUP BY c.country",
        ),
      );
    });

    it("resolve relative dates on the server's clock", async () => {
      const lastThirtyDays = {
        created: {
          type: "relative" as const,
          direction: "last" as const,
          amount: 30,
          unit: "day" as const,
          includeCurrent: false,
        },
      };
      const count = async () => {
        const events = await runEvents(world.clients.viewer, runRoutes.dashboard, {
          params: { id: world.ids.dashboard },
          body: { cardIds: [world.ids.cards.recent], parameters: lastThirtyDays },
        });
        const found = events.find((event) => event.type === "result");
        if (found?.type !== "result") throw new Error(JSON.stringify(events));
        return resultRows(found.result)[0]?.count;
      };
      // The clock reads 2026-03-02 09:00 UTC: the thirty whole days before today.
      const expected = (from: string, to: string) =>
        sql(
          "SELECT count(*) AS n FROM orders WHERE created_at >= ? AND created_at < ?",
          from,
          to,
        )[0]?.n;
      expect(await count()).toBe(expected("2026-01-31 00:00:00", "2026-03-02 00:00:00"));
      world.server.clock.advance(24 * 60 * 60_000);
      expect(await count()).toBe(expected("2026-02-01 00:00:00", "2026-03-03 00:00:00"));
      world.server.clock.advance(-24 * 60 * 60_000);
    });

    it("answer a card that is not on the dashboard alone", async () => {
      const stranger = "01938f00-0000-7000-8000-0000000000cc";
      const events = await runEvents(world.clients.viewer, runRoutes.dashboard, {
        params: { id: world.ids.dashboard },
        body: { cardIds: [stranger, world.ids.cards.native] },
      });
      expect(byKey(events, stranger)).toEqual([
        expect.objectContaining({
          type: "error",
          error: expect.objectContaining({ code: "not-found" }),
        }),
      ]);
      expect(byKey(events, world.ids.cards.native).map((event) => event.type)).toEqual([
        "started",
        "result",
      ]);
    });

    it("refuse a dashboard the person may not see, as one error and done", async () => {
      const events = await runEvents(world.clients.nobody, runRoutes.dashboard, {
        params: { id: world.ids.dashboard },
        body: { cardIds: [world.ids.cards.byStatus] },
      });
      expect(events).toEqual([
        {
          type: "error",
          error: {
            code: "not-found",
            message: "There is no such dashboard, or you do not have access to it.",
          },
        },
        { type: "done" },
      ]);
    });
  });

  describe("row limits", () => {
    const run = (query: StructuredQuery) =>
      runResult(world.clients.builder, runRoutes.adHoc, { body: { query } });
    const orders = (stage: StructuredQuery["stages"][number]): StructuredQuery => ({
      ...world.table("orders"),
      stages: [stage],
    });

    it("return 2,000 rows of a step that does not summarize, marked truncated", async () => {
      const result = await runResult(world.clients.viewer, runRoutes.question, {
        params: { id: world.ids.questions.plainOrders },
        body: {},
      });
      expect([result.rowCount, result.truncated]).toEqual([2000, true]);
    });

    it("keep a step's own limit up to 10,000, and cut beyond", async () => {
      const own = await run(orders({ fields: [col("id")], limit: 5000 }));
      expect([own.rowCount, own.truncated]).toEqual([5000, false]);
      const beyond = await run(orders({ fields: [col("id")], limit: 20_000 }));
      expect([beyond.rowCount, beyond.truncated]).toEqual([10_000, true]);
    });

    it("return at most 10,000 groups", async () => {
      const groups = await run(
        orders({
          breakouts: [{ name: "id", expr: col("id") }],
          aggregations: [{ name: "count", expr: call("count", []) }],
        }),
      );
      expect([groups.rowCount, groups.truncated]).toEqual([10_000, true]);
    });

    it("return at most 10,000 rows of SQL", async () => {
      const result = await runResult(world.clients.analyst, runRoutes.adHoc, {
        body: { query: world.native("SELECT id FROM orders") },
      });
      expect([result.rowCount, result.truncated]).toEqual([10_000, true]);
    });
  });

  describe("cancellation", () => {
    it("closing the stream cancels a slow statement, and the source answers again", async () => {
      const adminId = (await world.clients.admin.me()).user.id;
      const response = await rawRequest(world.server, world.clients.admin, runRoutes.adHoc, {
        body: { query: world.native(ENDLESS) },
      });
      const reader = (response.body as ReadableStream<Uint8Array>).getReader();
      const first = new TextDecoder().decode((await reader.read()).value);
      expect(JSON.parse(first.split("\n")[0] ?? "")).toMatchObject({ type: "started" });
      const rounds = counting(100);
      await reader.cancel();
      await waitFor(async () => {
        const rows = await world.server.services.db
          .select()
          .from(queryExecutions)
          .where(
            and(
              eq(queryExecutions.userId, adminId),
              eq(queryExecutions.errorCode, "query-cancelled"),
            ),
          );
        return rows.length > 0;
      });
      expect(rounds()).toBeLessThan(50);
      // The place is given back once the stopped host has exited.
      await waitFor(
        async () => world.server.services.pipeline.gate.running(`user:${adminId}`) === 0,
      );
      // The stopped host was replaced: the source runs the next statement.
      const result = await runResult(world.clients.admin, runRoutes.question, {
        params: { id: world.ids.questions.byStatus },
        body: {},
      });
      expect(result.rowCount).toBe(5);
    });
  });

  describe("a stopped SQLite run", () => {
    it("gives back its places though its one step would go on for hours", async () => {
      const adminId = (await world.clients.admin.me()).user.id;
      const underWay = statementSent("sqlite/engine.ts");
      const response = await rawRequest(world.server, world.clients.admin, runRoutes.adHoc, {
        body: { query: world.native(LONG_STEP) },
      });
      const reader = (response.body as ReadableStream<Uint8Array>).getReader();
      const first = new TextDecoder().decode((await reader.read()).value);
      const runId = (JSON.parse(first.split("\n")[0] ?? "") as { runId: string }).runId;
      // SQLite takes its first step as it is sent the statement, and answers nothing until it has.
      await underWay;
      const rounds = counting(100);
      await reader.cancel();
      await waitFor(async () => {
        const [row] = await world.server.services.db
          .select()
          .from(queryExecutions)
          .where(eq(queryExecutions.id, runId));
        return row?.errorCode === "query-cancelled";
      });
      const { gate, stops } = world.server.services.pipeline;
      await waitFor(async () => gate.running(`user:${adminId}`) === 0);
      expect(rounds()).toBeLessThan(ENDED_AT_ONCE);
      expect(gate.running(`source:${world.ids.source}`)).toBe(0);
      expect(stops.open).toBe(0);
      expect(stops.sent).toBeGreaterThan(0);
      expect(stops.unconfirmed).toBe(0);
    });
  });

  describe("time zones", () => {
    /** The first week of February's orders by day, and the zone the days were counted in. */
    const byDay = async (options?: StructuredQuery["options"]) => {
      const query: StructuredQuery = {
        ...world.table("orders"),
        ...(options ? { options } : {}),
        stages: [
          {
            filters: [
              call("time-range", [
                col("created_at"),
                lit("2026-02-01", "date"),
                lit("2026-02-08", "date"),
              ]),
            ],
            breakouts: [
              {
                name: "day",
                expr: call("time-bucket", [col("created_at")], { unit: "day" }),
              },
            ],
            aggregations: [{ name: "count", expr: call("count", []) }],
          },
        ],
      };
      const result = await runResult(world.clients.builder, runRoutes.adHoc, { body: { query } });
      const days = resultRows(result).map((row) => ({
        day: formatDay(Number(row.day), result.timeZone),
        count: row.count,
      }));
      return { zone: result.timeZone, days };
    };
    // Tokyo is nine hours ahead of UTC all year.
    const inTokyo = () =>
      sql(
        "SELECT date(created_at, '+9 hours') AS day, count(*) AS count FROM orders WHERE created_at >= '2026-01-31 15:00:00' AND created_at < '2026-02-07 15:00:00' GROUP BY 1 ORDER BY 1",
      );
    const inUtc = () =>
      sql(
        "SELECT date(created_at) AS day, count(*) AS count FROM orders WHERE created_at >= '2026-02-01' AND created_at < '2026-02-08' GROUP BY 1 ORDER BY 1",
      );

    it("buckets and filters on the report zone's calendar, in SQLite too", async () => {
      const got = await byDay({ timeZone: "Asia/Tokyo" });
      expect(got).toEqual({ zone: "Asia/Tokyo", days: inTokyo() });
      expect(got.days).toHaveLength(7);
    });

    it("counts a source with no zone in the site's, and one whose zone is UTC in UTC", async () => {
      const { admin } = world.clients;
      const site = async (reportTimeZone: string) => {
        const { revision } = await admin.ok(settingsRoutes.get, {});
        await admin.ok(settingsRoutes.update, { body: { revision, reportTimeZone } });
      };
      const source = async (timeZone: string | null) => {
        const { settingsVersion } = await admin.ok(datasourceRoutes.get, {
          params: { id: world.ids.source },
        });
        await changeSource(admin, world.ids.source, { settingsVersion, timeZone });
      };
      expect(inUtc()).not.toEqual(inTokyo());
      await site("Asia/Tokyo");
      try {
        // Both read the times, which carry no zone, as UTC: only the days they are counted in differ.
        expect(await byDay()).toEqual({ zone: "Asia/Tokyo", days: inTokyo() });
        await source("UTC");
        expect(await byDay()).toEqual({ zone: "UTC", days: inUtc() });
      } finally {
        await source(null);
        await site("UTC");
      }
    });

    it("say the day their weeks start on: the installation's, or the query's own", async () => {
      const weeks = async (weekStart?: WeekStart) => {
        const query: StructuredQuery = {
          ...world.table("orders"),
          options: weekStart === undefined ? {} : { weekStart },
          stages: [
            {
              breakouts: [
                {
                  name: "week",
                  expr: call("time-bucket", [col("created_at")], { unit: "week" }),
                },
              ],
              aggregations: [{ name: "count", expr: call("count", []) }],
            },
          ],
        };
        const result = await runResult(world.clients.builder, runRoutes.adHoc, { body: { query } });
        const starts = resultRows(result).flatMap((row) =>
          row.week === null ? [] : [zonedParts(Number(row.week), result.timeZone).weekday],
        );
        return { said: result.weekStart, starts: [...new Set(starts)] };
      };
      expect(await weeks()).toEqual({ said: 1, starts: [1] });
      expect(await weeks(6)).toEqual({ said: 6, starts: [6] });
      const change = async (weekStart: WeekStart) => {
        const { revision } = await world.clients.admin.ok(settingsRoutes.get, {});
        await world.clients.admin.ok(settingsRoutes.update, { body: { revision, weekStart } });
      };
      await change(0);
      try {
        // Asked again, it is not answered by the weeks kept from before.
        expect(await weeks()).toEqual({ said: 0, starts: [0] });
      } finally {
        await change(1);
      }
    });

    it("compare times with a day as that whole day in the report zone", async () => {
      const count = async (filter: ReturnType<typeof call>) => {
        const query: StructuredQuery = {
          ...world.table("orders"),
          options: { timeZone: "Asia/Tokyo" },
          stages: [
            { filters: [filter], aggregations: [{ name: "count", expr: call("count", []) }] },
          ],
        };
        const result = await runResult(world.clients.builder, runRoutes.adHoc, { body: { query } });
        return Number(resultRows(result)[0]?.count);
      };
      // February 3rd in Tokyo is 15:00 UTC on the 2nd to 15:00 UTC on the 3rd.
      const among = (where: string) =>
        Number(sql(`SELECT count(*) AS count FROM orders WHERE ${where}`)[0]?.count);
      const day = lit("2026-02-03", "date");
      const onDay = among(
        "created_at >= '2026-02-02 15:00:00' AND created_at < '2026-02-03 15:00:00'",
      );
      expect(onDay).toBeGreaterThan(0);
      expect(await count(call("=", [col("created_at"), day]))).toBe(onDay);
      expect(await count(call("between", [col("created_at"), day, day]))).toBe(onDay);
      expect(await count(call("<", [col("created_at"), day]))).toBe(
        among("created_at < '2026-02-02 15:00:00'"),
      );
      expect(await count(call(">", [col("created_at"), day]))).toBe(
        among("created_at >= '2026-02-03 15:00:00'"),
      );
      // Rows without a time are not on another day: "is not" keeps them.
      expect(await count(call("!=", [col("created_at"), day]))).toBe(
        among(
          "NOT (created_at >= '2026-02-02 15:00:00' AND created_at < '2026-02-03 15:00:00') OR created_at IS NULL",
        ),
      );
    });
  });

  describe("dashboard filters", () => {
    let dashboardId = "";
    const cards = { byDay: newId(), byStatus: newId() };
    const card = (id: string, questionId: string, x: number, wiring: unknown[]) => ({
      id,
      tabId: null,
      kind: "question" as const,
      questionId,
      x,
      y: 0,
      w: 4,
      h: 4,
      wiring: wiring as never,
    });
    beforeAll(async () => {
      const admin = world.clients.admin;
      const dashboard = await admin.ok(dashboardRoutes.create, {
        body: { name: "Days", collectionId: world.ids.shared },
      });
      dashboardId = dashboard.id;
      await admin.ok(dashboardRoutes.save, {
        params: { id: dashboard.id },
        body: {
          revision: dashboard.revision,
          name: "Days",
          description: null,
          parameters: [
            { id: "day", name: "Day", slug: "day", type: "date", default: "2026-02-03" },
            { id: "status", name: "Status", slug: "status", type: "text", required: true },
          ],
          tabs: [],
          cards: [
            card(cards.byDay, world.ids.questions.byStatus, 0, [
              {
                parameterId: "day",
                target: { type: "column", stage: 0, column: col("created_at") },
              },
            ]),
            card(cards.byStatus, world.ids.questions.byStatus, 8, [
              {
                parameterId: "status",
                target: { type: "column", stage: 0, column: col("status") },
              },
            ]),
          ],
        },
      });
    });
    const run = async (cardId: string, values: Record<string, string | null>) => {
      const events = await runEvents(world.clients.admin, runRoutes.dashboard, {
        params: { id: dashboardId },
        body: { cardIds: [cardId], parameters: values },
      });
      return byKey(events, cardId).at(-1);
    };
    const total = (event: RunEvent | undefined) =>
      event?.type === "result"
        ? resultRows(event.result).reduce((sum, row) => sum + Number(row.count), 0)
        : event;

    it("read a date as that whole day, its default when absent, and nothing when cleared", async () => {
      const day = (from: string, to: string) =>
        Number(
          sql(
            `SELECT count(*) AS count FROM orders WHERE created_at >= '${from}' AND created_at < '${to}'`,
          )[0]?.count,
        );
      const all = Number(sql("SELECT count(*) AS count FROM orders")[0]?.count);
      expect(await run(cards.byDay, { day: "2026-02-04" }).then(total)).toBe(
        day("2026-02-04 00:00:00", "2026-02-05 00:00:00"),
      );
      expect(await run(cards.byDay, {}).then(total)).toBe(
        day("2026-02-03 00:00:00", "2026-02-04 00:00:00"),
      );
      expect(await run(cards.byDay, { day: null }).then(total)).toBe(all);
    });

    it("refuse a required filter without a value, naming it", async () => {
      const cleared: Record<string, string | null>[] = [{}, { status: null }, { status: "" }];
      for (const values of cleared) {
        const event = await run(cards.byStatus, values);
        expect(event).toMatchObject({
          type: "error",
          error: {
            code: "invalid-request",
            message: "Status needs a value.",
            details: { parameterId: "status" },
          },
        });
      }
      const shipped = Number(
        sql("SELECT count(*) AS count FROM orders WHERE status = 'Shipped'")[0]?.count,
      );
      expect(await run(cards.byStatus, { status: "Shipped" }).then(total)).toBe(shipped);
    });

    it("cannot be saved wired to a variable the question does not have", async () => {
      const admin = world.clients.admin;
      const dashboard = await admin.ok(dashboardRoutes.create, {
        body: { name: "Typo", collectionId: world.ids.shared },
      });
      await admin.fails(
        dashboardRoutes.save,
        {
          params: { id: dashboard.id },
          body: {
            revision: dashboard.revision,
            name: "Typo",
            description: null,
            parameters: [{ id: "day", name: "Day", slug: "day", type: "date" }],
            tabs: [],
            // The SQL question declares no variable named `typo`.
            cards: [
              card(newId(), world.ids.questions.native, 0, [
                { parameterId: "day", target: { type: "tag", name: "typo" } },
              ]),
            ],
          },
        },
        "invalid-request",
      );
    });
  });

  describe("the statement of a query", () => {
    it("is shown to people who may write SQL, and no one else", async () => {
      const query: StructuredQuery = {
        ...world.table("orders"),
        stages: [{ filters: [call("=", [col("status"), lit("Shipped")])], fields: [col("id")] }],
      };
      const statement = await world.clients.analyst.ok(runRoutes.sql, { body: { query } });
      expect(statement.text).toMatch(/FROM "orders"/);
      expect(statement.params).toContain("Shipped");
      for (const who of ["builder", "viewer"] as const) {
        await world.clients[who].fails(runRoutes.sql, { body: { query } }, "forbidden");
      }
      // Someone who may not see the source is told nothing of it, as of one that does not exist.
      await world.clients.nobody.fails(runRoutes.sql, { body: { query } }, "not-found");
    });
  });

  describe("recording", () => {
    it("writes one row per run, without parameters or the statement", async () => {
      const viewerId = (await world.clients.viewer.me()).user.id;
      const result = await runResult(world.clients.viewer, runRoutes.question, {
        params: { id: world.ids.questions.byStatus },
        body: {},
      });
      const [row] = await world.server.services.db
        .select()
        .from(queryExecutions)
        .where(eq(queryExecutions.id, result.runId));
      expect(row).toMatchObject({
        userId: viewerId,
        datasourceId: world.ids.source,
        questionId: world.ids.questions.byStatus,
        context: "question",
        rowCount: 5,
        cacheHit: false,
        errorCode: null,
      });
      expect(row?.queryHash).toMatch(/^[0-9a-f]{64}$/);
      // SQLite does not say what a statement read.
      expect(row).toMatchObject({
        rowsRead: null,
        bytesRead: null,
        bytesBilled: null,
        readFinal: null,
      });
      // A person's run: no token, client, or tool.
      expect(row).toMatchObject({ agentTokenId: null, agentClient: null, agentTool: null });
      // A run of the whole answer, not a window of a table's reading.
      expect(row?.readingId).toBeNull();
      expect(row).toMatchObject({ publicLinkId: null, publicationId: null });
      // Only a download's file is cut.
      expect(row?.cut).toBeNull();
      expect(Object.keys(row ?? {}).sort()).toEqual(
        [
          "publicLinkId",
          "publicationId",
          "agentClient",
          "agentTokenId",
          "agentTool",
          "bytesBilled",
          "bytesRead",
          "readFinal",
          "rowsRead",
          "cacheHit",
          "context",
          "cut",
          "dashboardId",
          "datasourceId",
          "durationMs",
          "errorCode",
          "id",
          "queryHash",
          "questionId",
          "readingId",
          "rowCount",
          "startedAt",
          "userId",
        ].sort(),
      );
      const [started, error] = await runEvents(world.clients.viewer, runRoutes.adHoc, {
        body: { query: world.table("orders") },
      });
      expect(error?.type).toBe("error");
      const refusedId = started?.type === "started" ? started.runId : "";
      const [refused] = await world.server.services.db
        .select()
        .from(queryExecutions)
        .where(eq(queryExecutions.id, refusedId));
      expect(refused).toMatchObject({ context: "ad-hoc", errorCode: "forbidden", rowCount: null });
    });

    it("keeps a native question's columns from its last good run", async () => {
      const question = await world.clients.admin.ok(questionRoutes.get, {
        params: { id: world.ids.questions.native },
      });
      expect(question.resultColumns.map((column) => [column.name, column.baseType])).toEqual([
        ["status", "string"],
        ["orders", "integer"],
      ]);
    });
  });

  describe("hooks", () => {
    /** Adds a hook that acts only while `active` is set, so other tests are not affected. */
    const watch = <P extends HookPoint>(point: P, hook: RunHook<P>) => {
      const state = { active: true };
      world.server.services.pipeline.hooks.add(point, (view) =>
        state.active ? hook(view) : undefined,
      );
      return state;
    };

    it("have points only after authorization, and see what each phase made", async () => {
      expect(HOOK_POINTS[0]).toBe("afterAuthorize");
      expect(() =>
        world.server.services.pipeline.hooks.add("beforeLoad" as never, () => undefined),
      ).toThrow();
      const seen: string[] = [];
      const states = HOOK_POINTS.map((point) =>
        watch(point, (view) => {
          seen.push(`${point}:${"tables" in view}:${"statement" in view}:${"columns" in view}`);
          return undefined;
        }),
      );
      await runResult(world.clients.builder, runRoutes.adHoc, {
        body: { query: world.table("products") },
      });
      for (const state of states) state.active = false;
      expect(seen).toEqual([
        "afterAuthorize:true:false:false",
        "afterPrepare:true:false:false",
        "afterCompile:true:true:false",
        "afterExecute:true:true:false",
        "afterNormalize:true:true:true",
        "afterRecord:false:false:false",
      ]);
    });

    it("see views frozen all the way down, and so cannot change what was authorized", async () => {
      const attempts: string[] = [];
      const state = watch("afterAuthorize", (view) => {
        const table = view.tables[0] as { level: string; rowsLimited: boolean };
        try {
          table.rowsLimited = false;
        } catch {
          attempts.push("refused");
        }
        attempts.push(String(Object.isFrozen(view) && Object.isFrozen(view.tables)));
        return undefined;
      });
      try {
        const result = await runResult(world.clients.regional, runRoutes.question, {
          params: { id: world.ids.questions.byStatus },
          body: {},
        });
        // The person's rows only, whatever the hook tried.
        expect(resultRows(result)).toEqual(
          sql(
            `SELECT status, count(*) AS count FROM orders WHERE customer_id IN (SELECT id FROM customers WHERE country = ?) GROUP BY status ORDER BY status`,
            world.country,
          ),
        );
      } finally {
        state.active = false;
      }
      expect(attempts).toEqual(["refused", "true"]);
    });

    it("may lower the rows a run keeps, and nothing else", async () => {
      const lower = watch("afterPrepare", () => ({ maxRows: 3 }));
      try {
        const result = await runResult(world.clients.viewer, runRoutes.question, {
          params: { id: world.ids.questions.plainOrders },
          body: {},
        });
        expect([result.rowCount, result.truncated]).toEqual([3, true]);
      } finally {
        lower.active = false;
      }
      const raise = watch("afterPrepare", () => ({ maxRows: 1_000_000 }));
      try {
        const error = await runError(world.clients.viewer, runRoutes.question, {
          params: { id: world.ids.questions.plainOrders },
          body: {},
        });
        expect(error.code).toBe("internal");
      } finally {
        raise.active = false;
      }
    });

    it("after recording, fail nothing: what they throw is logged", async () => {
      const state = watch("afterRecord", () => {
        throw new Error("the extension broke");
      });
      try {
        const result = await runResult(world.clients.viewer, runRoutes.question, {
          params: { id: world.ids.questions.byStatus },
          body: {},
        });
        expect(result.rowCount).toBe(5);
      } finally {
        state.active = false;
      }
      expect(
        world.server.logs.lines.some((line) =>
          JSON.stringify(line).includes("A hook after recording a query run failed."),
        ),
      ).toBe(true);
    });
  });

  describe("profiling after a sync", () => {
    it("fills each field's fingerprint from a sample, through the pipeline", async () => {
      // The source is read again after a change to its connection, which a test above makes.
      await world.server.services.jobs.runDue();
      const tables = await tablesWithFields(world.clients.admin, world.ids.source);
      const field = (table: string, name: string) =>
        tables.find((t) => t.name === table)?.fields.find((f) => f.name === name)?.fingerprint;
      expect(field("customers", "country")).toMatchObject({ distinctCount: 14, nullShare: 0 });
      const city = field("customers", "city");
      expect(city?.nullShare).toBeGreaterThan(0);
      const [range] = sql(
        "SELECT min(signup_date) AS low, max(signup_date) AS high FROM (SELECT signup_date FROM customers LIMIT 10000)",
      );
      expect(field("customers", "signup_date")).toMatchObject({
        min: Date.parse(`${range?.low}T00:00:00Z`),
        max: Date.parse(`${range?.high}T00:00:00Z`),
      });
      const total = field("orders", "total");
      expect(total?.min).toBeGreaterThan(0);
      expect(total?.max).toBeGreaterThan(total?.min ?? 0);
      const profiles = await world.server.services.db
        .select()
        .from(queryExecutions)
        .where(eq(queryExecutions.context, "profile"));
      expect(profiles.length).toBeGreaterThanOrEqual(6);
      expect(profiles.every((row) => row.userId === null && row.errorCode === null)).toBe(true);
    });
  });
});

describe("the cache", () => {
  let world: SampleWorld;
  beforeAll(async () => {
    // Its own sample file: a test here changes its tables.
    world = await buildSampleWorld();
    await world.server.services.db
      .update(dataSources)
      .set({ cacheTtlSeconds: 60 })
      .where(eq(dataSources.id, world.ids.source));
  });
  afterAll(() => world?.stop());

  const run = (who: keyof SampleWorld["clients"], id = world.ids.questions.byStatus) =>
    runResult(world.clients[who], runRoutes.question, { params: { id }, body: {} });

  it("is shared by people whose statements are the same", async () => {
    const first = await run("builder");
    world.server.clock.advance(5_000);
    const second = await run("analyst");
    expect(first.fromCache).toBe(false);
    expect(second.fromCache).toBe(true);
    expect(resultRows(second)).toEqual(resultRows(first));
    // A kept result says when its source answered, not when it was read again.
    expect(second.computedAt).toBe(first.computedAt);
    expect(Date.parse(second.computedAt)).toBe(world.server.clock.now().getTime() - 5_000);
  });

  it("is never shared by people whose attributes differ", async () => {
    const regional = await run("regional");
    const union = await run("regionalUnion");
    expect(regional.fromCache).toBe(false);
    expect(union.fromCache).toBe(false);
    expect(resultRows(union)).not.toEqual(resultRows(regional));
    expect((await run("regional")).fromCache).toBe(true);
    // Nor with those the policy does not limit.
    expect(resultRows(await run("regional"))).not.toEqual(resultRows(await run("builder")));
  });

  it("expires after the source's lifetime", async () => {
    expect((await run("builder")).fromCache).toBe(true);
    world.server.clock.advance(61_000);
    expect((await run("builder")).fromCache).toBe(false);
  });

  it("is read only after authorization, so a change of access applies at once", async () => {
    expect((await run("viewer")).fromCache).toBe(true);
    const data = await world.clients.admin.ok(permissionRoutes.data, {
      params: { id: world.ids.source },
    });
    const viewers = data.groups.find((group) => group.name === "Viewers")?.id;
    await world.clients.admin.ok(permissionRoutes.replaceData, {
      params: { id: world.ids.source },
      body: {
        revision: data.revision,
        grants: data.grants.filter((grant) => grant.groupId !== viewers),
      },
    });
    const error = await runError(world.clients.viewer, runRoutes.question, {
      params: { id: world.ids.questions.byStatus },
      body: {},
    });
    expect(error.code).toBe("forbidden");
  });

  it("is not served for SQL after a sync or an edit changed the tables", async () => {
    const products = world.native("SELECT * FROM products");
    const run = () =>
      runResult(world.clients.analyst, runRoutes.adHoc, { body: { query: products } });
    const before = await run();
    expect((await run()).fromCache).toBe(true);
    const writer = new DatabaseSync(world.samplePath);
    try {
      writer.exec("ALTER TABLE products ADD COLUMN shelf TEXT DEFAULT 'A'");
    } finally {
      writer.close();
    }
    await queueSync(world.server.services, world.server.services.db, world.ids.source);
    await world.server.services.jobs.runDue();
    const after = await run();
    expect(after.fromCache).toBe(false);
    expect(after.columns.map((column) => column.name)).toEqual([
      ...before.columns.map((column) => column.name),
      "shelf",
    ]);
    expect((await run()).fromCache).toBe(true);
    // An administrator's edit of a field changes the generation too.
    await world.clients.admin.ok(metadataRoutes.updateField, {
      params: { id: world.ids.fields["products.category"] as string },
      body: {
        expected: await readField(
          world.clients.admin,
          world.ids.source,
          world.ids.fields["products.category"] as string,
        ),
        displayName: "Kind",
      },
    });
    expect((await run()).fromCache).toBe(false);
  });
});

describe("with low limits", () => {
  let world: SampleWorld;
  beforeAll(async () => {
    world = await sampleWorld({
      runLimits: {
        maxResultBytes: 20_000,
        perUser: 1,
        queueWaitMs: 300,
        heartbeatMs: 50,
      },
    });
    await changeSource(world.clients.admin, world.ids.source, { statementLimit: 2 });
  });
  afterAll(() => world?.stop());

  /** What `work` comes to where a run has a second. */
  async function inASecond<T>(work: () => Promise<T>): Promise<T> {
    const { limits } = world.server.services.pipeline;
    const { timeoutMs } = limits;
    limits.timeoutMs = 1_000;
    try {
      return await work();
    } finally {
      limits.timeoutMs = timeoutMs;
    }
  }

  it("cuts a result at the byte limit and says so", async () => {
    const result = await runResult(world.clients.viewer, runRoutes.question, {
      params: { id: world.ids.questions.plainOrders },
      body: {},
    });
    expect(result.truncated).toBe(true);
    expect(result.rowCount).toBeGreaterThan(0);
    expect(result.rowCount).toBeLessThan(2000);
  });

  it("stops a run at the time limit, with heartbeats while it worked", async () => {
    const events = await inASecond(() =>
      runEvents(world.clients.admin, runRoutes.adHoc, {
        body: { query: world.native(LONG_STEP) },
      }),
    );
    const rounds = counting(100);
    expect(events.at(-1)).toMatchObject({ type: "error", error: { code: "query-timeout" } });
    expect(events.filter((event) => event.type === "heartbeat").length).toBeGreaterThan(3);
    const { gate } = world.server.services.pipeline;
    await waitFor(async () => gate.running(`source:${world.ids.source}`) === 0);
    expect(rounds()).toBeLessThan(ENDED_AT_ONCE);
  });

  it("holds the whole run to its time limit, not only the database's part", async () => {
    let slow = true;
    world.server.services.pipeline.hooks.add("afterPrepare", async () => {
      if (slow) await new Promise((resolve) => setTimeout(resolve, 1_200));
      return undefined;
    });
    try {
      const error = await inASecond(() =>
        runError(world.clients.viewer, runRoutes.question, {
          params: { id: world.ids.questions.byStatus },
          body: {},
        }),
      );
      expect(error.code).toBe("query-timeout");
    } finally {
      slow = false;
    }
  });

  it("makes a person over their limit wait, then refuses with why", async () => {
    const response = await rawRequest(world.server, world.clients.admin, runRoutes.adHoc, {
      body: { query: world.native(ENDLESS) },
    });
    const reader = (response.body as ReadableStream<Uint8Array>).getReader();
    await reader.read();
    const started = Date.now();
    const error = await runError(world.clients.admin, runRoutes.question, {
      params: { id: world.ids.questions.byStatus },
      body: {},
    });
    expect(Date.now() - started).toBeGreaterThanOrEqual(250);
    expect(error).toMatchObject({
      code: "rate-limited",
      message: expect.stringMatching(/already have 1 queries running/),
    });
    // Someone else is not held up by that person's limit.
    const other = await runResult(world.clients.viewer, runRoutes.question, {
      params: { id: world.ids.questions.byStatus },
      body: {},
    });
    expect(other.rowCount).toBe(5);
    await reader.cancel();
  });

  it("refuses when the data source has no place, with why", async () => {
    // Runs stopped by earlier tests keep their places until their hosts exit.
    const gate = world.server.services.pipeline.gate;
    await waitFor(async () => gate.running(`source:${world.ids.source}`) === 0);
    const open = [];
    // Two different statements: identical ones would share one execution.
    for (const [who, text] of [
      ["admin", ENDLESS],
      ["analyst", `${ENDLESS} AND x > 1`],
    ] as const) {
      const response = await rawRequest(world.server, world.clients[who], runRoutes.adHoc, {
        body: { query: world.native(text) },
      });
      const reader = (response.body as ReadableStream<Uint8Array>).getReader();
      await reader.read();
      open.push(reader);
    }
    await waitFor(
      async () => world.server.services.pipeline.gate.running(`source:${world.ids.source}`) === 2,
    );
    const error = await runError(world.clients.viewer, runRoutes.question, {
      params: { id: world.ids.questions.byStatus },
      body: {},
    });
    expect(error).toMatchObject({
      code: "rate-limited",
      message: expect.stringMatching(/data source is busy/),
    });
    for (const reader of open) await reader.cancel();
  });
});
