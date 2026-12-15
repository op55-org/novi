import { copyFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  call,
  col,
  datasourceRoutes,
  type Query,
  questionRoutes,
  resultRows,
  runRoutes,
} from "@novi/core";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { queueSync } from "../src/datasources/sync.ts";
import { questions } from "../src/db/schema.ts";
import { buildSampleWorld, runError, runResult, type SampleWorld } from "./support/sample-world.ts";

/**
 * Saved questions as runs see them: the columns a question built on another
 * reads, and which runs may store them.
 */

let world: SampleWorld;
beforeAll(async () => {
  world = await buildSampleWorld();
}, 120_000);
afterAll(() => world?.stop());

const save = async (name: string, query: Query) =>
  (
    await world.clients.analyst.ok(questionRoutes.create, {
      body: { name, collectionId: world.ids.shared, query },
    })
  ).id;
const get = (id: string) => world.clients.analyst.ok(questionRoutes.get, { params: { id } });
const update = async (id: string, query: Query) => {
  const current = await get(id);
  return world.clients.analyst.ok(questionRoutes.update, {
    params: { id },
    body: { revision: current.revision, query },
  });
};
const run = (id: string, parameters?: Record<string, string>) =>
  runResult(world.clients.analyst, runRoutes.question, {
    params: { id },
    body: parameters === undefined ? {} : { parameters },
  });

describe("a question built on SQL", () => {
  it("reads the columns of the SQL as it is now, never of an earlier revision", async () => {
    const sql = await save("Money", world.native("SELECT 10 AS revenue, 20 AS cost"));
    // Not run yet: its columns are not known, so nothing can be built on it.
    expect((await get(sql)).resultColumns).toEqual([]);
    await run(sql);
    const built = await save("Revenue", {
      ...world.table("orders"),
      source: { type: "question", questionId: sql },
      stages: [{ fields: [col("revenue")] }],
    });
    expect(resultRows(await run(built))).toEqual([{ revenue: 10 }]);

    // The SQL changes: the columns it had belong to the old SQL.
    await update(sql, world.native("SELECT 20 AS cost, 10 AS revenue"));
    expect((await get(sql)).resultColumns).toEqual([]);
    const refused = await runError(world.clients.analyst, runRoutes.question, {
      params: { id: built },
      body: {},
    });
    expect(refused).toMatchObject({
      code: "invalid-query",
      message: expect.stringMatching(/has not been run since its SQL changed\. Run it/),
      details: { questionId: sql },
    });
    await run(sql);
    expect(resultRows(await run(built))).toEqual([{ revenue: 10 }]);
  });

  it("stores columns only from a run of the saved SQL without values for its tags", async () => {
    const sql = await save(
      "Orders of a status",
      world.native("SELECT id, status FROM orders [[WHERE status = {{status}}]] LIMIT 3", [
        { name: "status", kind: "value", type: "text" },
      ]),
    );
    await run(sql, { status: "Shipped" });
    expect((await get(sql)).resultColumns).toEqual([]);
    // Nor from the same SQL sent as a query of the client's.
    const question = await get(sql);
    await runResult(world.clients.analyst, runRoutes.adHoc, { body: { query: question.query } });
    expect((await get(sql)).resultColumns).toEqual([]);
    await run(sql);
    expect((await get(sql)).resultColumns.map((column) => column.name)).toEqual(["id", "status"]);
  });

  it("remembers the names the driver gave before making blank and repeated names unique", async () => {
    const id = await save(
      "Labels",
      world.native('SELECT 1 AS x, 2 AS x, 3 AS x_2, 4 AS "   ", 5 AS ""'),
    );
    await run(id);
    expect(
      (await get(id)).resultColumns.map(({ name, reportedName }) => [name, reportedName]),
    ).toEqual([
      ["x", "x"],
      ["x_2", "x"],
      ["x_2_2", "x_2"],
      ["column_4", "   "],
      ["column_5", ""],
    ]);
  });

  it("takes no columns from a client", async () => {
    const sql = await save("Claimed", world.native("SELECT 1 AS one"));
    const current = await get(sql);
    const claimed = [
      { name: "two", displayName: "Two", baseType: "integer", kind: "raw", role: "measure" },
    ];
    const updated = await world.clients.analyst.call(questionRoutes.update, {
      params: { id: sql },
      body: { revision: current.revision, resultColumns: claimed } as never,
    });
    expect(updated.status).toBe(400);
    const created = await world.clients.analyst.call(questionRoutes.create, {
      body: {
        name: "Claimed too",
        collectionId: world.ids.shared,
        query: world.native("SELECT 1 AS one"),
        resultColumns: claimed,
      } as never,
    });
    expect(created.status).toBe(400);
    expect((await get(sql)).resultColumns).toEqual([]);
  });
});

describe("a view changed under saved SQL", () => {
  const on = (questionId: string) => ({ type: "question" as const, questionId });
  const replace = (select: string) => {
    const writer = new DatabaseSync(world.samplePath);
    try {
      writer.exec(`DROP VIEW IF EXISTS activity; CREATE VIEW activity AS ${select}`);
    } finally {
      writer.close();
    }
  };
  // SQLite reports no database type for a literal. The joins below
  // need a declared key, including when the view reorders its columns.
  beforeAll(() => {
    const writer = new DatabaseSync(world.samplePath);
    try {
      writer.exec(
        "CREATE TABLE counts (orders INTEGER, returns INTEGER); INSERT INTO counts VALUES (100,8),(200,12)",
      );
    } finally {
      writer.close();
    }
  });
  const original = "SELECT 100 AS orders, 8 AS returns UNION ALL SELECT 200, 12";
  const moved = "SELECT 8 AS returns, 100 AS orders UNION ALL SELECT 12, 200";
  const total = (id: string) =>
    save("Total orders", {
      ...world.table("orders"),
      source: on(id),
      stages: [
        {
          aggregations: [
            { name: "total", displayName: "Total orders", expr: call("sum", [col("orders")]) },
          ],
        },
      ],
    });
  const ask = (id: string) => ({ params: { id }, body: { fresh: true } });

  it("answers 300 before anyone reruns the SQL and diagnoses only a missing used name", async () => {
    replace(original);
    const sql = await save("Sales activity", world.native("SELECT * FROM activity"));
    await run(sql);
    const built = await total(sql);
    const further = await save("Orders again", {
      ...world.table("orders"),
      source: on(built),
      stages: [{ fields: [col("total")] }],
    });
    const lease = await world.server.services.connections.lease(world.ids.source);
    const statements = vi.spyOn(lease.connection, "run");
    try {
      replace(moved);
      for (const id of [built, further]) {
        const result = await runResult(world.clients.viewer, runRoutes.question, ask(id));
        expect(resultRows(result)).toEqual([{ total: 300 }]);
        expect(result.columns[0]?.displayName).toBe("Total orders");
      }
      expect(statements).toHaveBeenCalledTimes(2);
      expect((await get(sql)).resultColumns.map((column) => column.reportedName)).toEqual([
        "orders",
        "returns",
      ]);
      replace("SELECT 300 AS orders");
      expect(
        resultRows(await runResult(world.clients.viewer, runRoutes.question, ask(built))),
      ).toEqual([{ total: 300 }]);
      expect(statements).toHaveBeenCalledTimes(3);

      replace("SELECT 20 AS returns, 300 AS purchases");
      const missing = await runError(world.clients.viewer, runRoutes.question, ask(further));
      expect(missing).toEqual({
        code: "invalid-query",
        message: expect.stringMatching(/Sales activity.*no longer returns.*orders.*Run .*again/),
        details: { questionId: sql },
      });
      expect(statements).toHaveBeenCalledTimes(5);
      expect(statements.mock.calls[4]?.[0].text).toMatch(/LIMIT 0$/);
    } finally {
      statements.mockRestore();
      lease.release();
    }
  });

  it("refuses a changed duplicate order before reading any values, even through tags and a limit", async () => {
    replace(original);
    const sql = await save(
      "Repeated orders",
      world.native(
        "SELECT *, orders AS orders FROM (SELECT * FROM activity LIMIT 2) WHERE orders > {{min}} /* LIMIT */ LIMIT {{n}} -- LIMIT",
        [
          { name: "min", kind: "value", type: "number", default: 0 },
          { name: "n", kind: "value", type: "number", default: 2 },
        ],
      ),
    );
    await run(sql);
    const built = await save("Second orders", {
      ...world.table("orders"),
      source: on(sql),
      stages: [{ fields: [col("orders_2")] }],
    });
    const lease = await world.server.services.connections.lease(world.ids.source);
    const statements = vi.spyOn(lease.connection, "run");
    try {
      expect(resultRows(await run(built))).toEqual([{ orders_2: 100 }, { orders_2: 200 }]);
      expect(statements).toHaveBeenCalledTimes(2);
      expect(statements.mock.calls[0]?.[0]).toMatchObject({
        text: expect.stringMatching(/LIMIT 2.*LIMIT 0$/s),
        params: [0],
      });
      replace(moved);
      expect(await runError(world.clients.viewer, runRoutes.question, ask(built))).toMatchObject({
        code: "invalid-query",
        message: expect.stringMatching(/Repeated orders.*no longer match.*Run .*again/),
      });
      expect(statements).toHaveBeenCalledTimes(3);
      expect(statements.mock.calls[2]?.[0].text).toMatch(/LIMIT 0$/);
    } finally {
      statements.mockRestore();
      lease.release();
    }
  });

  it("refuses a join on SQL outputs with inferred values but no reported storage type", async () => {
    const id = await save("Untyped orders", world.native("SELECT 100 AS orders"));
    await run(id);
    const query: Query = {
      ...world.table("orders"),
      source: on(id),
      stages: [
        {
          joins: [
            {
              alias: "other",
              source: on(id),
              strategy: "inner",
              on: call("=", [col("orders"), col("orders", { join: "other" })]),
            },
          ],
        },
      ],
    };
    const error = await runError(world.clients.analyst, runRoutes.adHoc, { body: { query } });
    expect(error.message).toMatch(/cannot be matched exactly.*custom column/);
  });

  it("checks a self-join once and keeps an empty name distinct from its generated label", async () => {
    replace("SELECT orders, returns FROM counts");
    const id = await save(
      "No label",
      world.native('SELECT orders AS "", returns AS column_1 FROM activity'),
    );
    await run(id);
    const joined = await save("Joined by orders", {
      ...world.table("orders"),
      source: on(id),
      stages: [
        {
          joins: [
            {
              alias: "other",
              source: on(id),
              strategy: "inner",
              on: call("=", [col("column_1"), col("column_1", { join: "other" })]),
            },
          ],
          fields: [col("column_1"), col("column_1_2", { join: "other" })],
          orderBy: [{ by: col("column_1"), direction: "asc" }],
        },
      ],
    });
    const lease = await world.server.services.connections.lease(world.ids.source);
    const statements = vi.spyOn(lease.connection, "run");
    try {
      expect(resultRows(await run(joined))).toEqual([
        { column_1: 100, other__column_1_2: 8 },
        { column_1: 200, other__column_1_2: 12 },
      ]);
      expect(statements).toHaveBeenCalledTimes(2);
      expect(statements.mock.calls[0]?.[0].text).toMatch(/LIMIT 0$/);
    } finally {
      statements.mockRestore();
      lease.release();
    }
  });

  it("checks a stored question without reported names until the SQL runs again", async () => {
    replace(original);
    const sql = await save("Legacy activity", world.native("SELECT * FROM activity"));
    await run(sql);
    const resultColumns = (await get(sql)).resultColumns.map(
      ({ reportedName: _, ...column }) => column,
    );
    await world.server.services.db
      .update(questions)
      .set({ resultColumns })
      .where(eq(questions.id, sql));
    const built = await total(sql);
    expect(resultRows(await run(built))).toEqual([{ total: 300 }]);
    replace(moved);
    expect(await runError(world.clients.viewer, runRoutes.question, ask(built))).toMatchObject({
      code: "invalid-query",
      details: { questionId: sql },
    });
    replace("SELECT 20 AS returns");
    expect(await runError(world.clients.viewer, runRoutes.question, ask(built))).toMatchObject({
      code: "invalid-query",
      message: expect.stringMatching(/Legacy activity.*no longer returns.*orders.*Run .*again/),
    });
    replace(moved);
    await runResult(world.clients.analyst, runRoutes.question, ask(sql));
    expect((await get(sql)).resultColumns.map((column) => column.reportedName)).toEqual([
      "returns",
      "orders",
    ]);
    replace(original);
    expect(
      resultRows(await runResult(world.clients.viewer, runRoutes.question, ask(built))),
    ).toEqual([{ total: 300 }]);
  });

  it("uses both SQL questions' join keys and only their requested values", async () => {
    replace("SELECT orders, returns FROM counts");
    const left = await save("Sales", world.native("SELECT * FROM activity"));
    const right = await save("Lookup", world.native("SELECT * FROM activity WHERE orders = 200"));
    await run(left);
    await run(right);
    const joined = await save("Joined", {
      ...world.table("orders"),
      source: on(left),
      stages: [
        {
          joins: [
            {
              alias: "lookup",
              source: on(right),
              strategy: "inner",
              on: call("=", [col("orders"), col("orders", { join: "lookup" })]),
            },
          ],
          fields: [col("orders"), col("returns", { join: "lookup" })],
        },
      ],
    });
    replace("SELECT returns, orders FROM counts");
    expect(resultRows(await run(joined))).toEqual([{ orders: 200, lookup__returns: 12 }]);
    replace("SELECT 200 AS orders");
    expect(await runError(world.clients.viewer, runRoutes.question, ask(joined))).toMatchObject({
      code: "invalid-query",
      message: expect.stringMatching(/Lookup.*returns/),
      details: { questionId: right },
    });
  });

  it("refreshes a remembered type only on a run of the SQL question itself", async () => {
    replace("SELECT 300 AS orders");
    const sql = await save("Typed orders", world.native("SELECT * FROM activity"));
    await run(sql);
    const built = await total(sql);
    replace("SELECT '300' AS orders");
    expect(resultRows(await run(built))).toEqual([{ total: 300 }]);
    expect((await get(sql)).resultColumns[0]?.baseType).toBe("integer");
    await runResult(world.clients.analyst, runRoutes.question, ask(sql));
    expect((await get(sql)).resultColumns[0]?.baseType).toBe("string");
  });

  it("keeps the source error when a failing statement still has the requested names", async () => {
    replace(original);
    const sql = await save("Broken activity", world.native("SELECT * FROM activity"));
    await run(sql);
    const built = await total(sql);
    replace("SELECT abs(-9223372036854775808) AS orders, 8 AS returns");
    const error = await runError(world.clients.viewer, runRoutes.question, ask(built));
    expect(error.code).toBe("query-failed");
    expect(JSON.stringify(error)).not.toMatch(/overflow|no longer|databaseMessage/i);
  });
});

describe("a structured question whose table changed", () => {
  it("is read as describe() gives it now, and a run of it stores the new columns", async () => {
    const plain = await save("All products", {
      ...world.table("products"),
      stages: [{}],
    });
    const before = (await get(plain)).resultColumns.map((column) => column.name);
    const writer = new DatabaseSync(world.samplePath);
    try {
      writer.exec("ALTER TABLE products ADD COLUMN aisle INTEGER DEFAULT 7");
    } finally {
      writer.close();
    }
    await queueSync(world.server.services, world.server.services.db, world.ids.source);
    await world.server.services.jobs.runDue();
    const built = await save("Aisles", {
      ...world.table("products"),
      source: { type: "question", questionId: plain },
      stages: [{ fields: [col("aisle")] }],
    });
    const rows = resultRows(await run(built));
    expect(rows.every((row) => row.aisle === 7)).toBe(true);
    await run(plain);
    expect((await get(plain)).resultColumns.map((column) => column.name)).toEqual([
      ...before,
      "aisle",
    ]);
  });
});

describe("a data source that cannot be reached", () => {
  it("is described in the driver's words to administrators only", async () => {
    const copy = join(dirname(world.samplePath), "copy.sqlite");
    copyFileSync(world.samplePath, copy);
    const source = await world.clients.admin.ok(datasourceRoutes.create, {
      body: { name: "Copy", engine: "sqlite", settings: { path: copy }, access: "query" },
    });
    await world.server.services.jobs.runDue();
    const moved = join(dirname(world.samplePath), "moved-away.sqlite");
    await world.clients.admin.ok(datasourceRoutes.update, {
      params: { id: source.id },
      body: { settings: { path: moved }, settingsVersion: source.settingsVersion },
    });
    const query = { ...world.table("orders"), datasourceId: source.id };
    const admin = await runError(world.clients.admin, runRoutes.adHoc, { body: { query } });
    expect(admin.code).toBe("datasource-unavailable");
    // The driver's own words, which say what to check about the file.
    expect(admin.message).toMatch(/SQLite file/);
    const builder = await runError(world.clients.builder, runRoutes.adHoc, { body: { query } });
    expect(builder).toEqual({
      code: "datasource-unavailable",
      message:
        "Novi could not reach this data source. Ask an administrator to check its connection.",
    });
  });
});
