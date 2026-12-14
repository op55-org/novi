import { copyFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  col,
  datasourceRoutes,
  type Query,
  questionRoutes,
  resultRows,
  runRoutes,
} from "@novi/core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { queueSync } from "../src/datasources/sync.ts";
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
