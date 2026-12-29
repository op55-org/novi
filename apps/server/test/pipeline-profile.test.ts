import { copyFileSync, rmSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { call, col, datasourceRoutes, metadataRoutes, runRoutes } from "@novi/core";
import { and, eq, isNotNull } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { queueSync } from "../src/datasources/sync.ts";
import { dataSources, fields, jobs, tables } from "../src/db/schema.ts";
import { PROFILE_JOB, profileDatasource, queueProfile } from "../src/pipeline/profile.ts";
import { buildSampleWorld, runError, runResult, type SampleWorld } from "./support/sample-world.ts";
import { changeSource } from "./support/server.ts";
import { tablesWithFields } from "./support/tables.ts";
import { opening } from "./support/waiting.ts";

/**
 * Field profiles: what a sample says it covers, which sources are sampled
 * and how much at a time, and who is given profiles.
 */

let world: SampleWorld;
beforeAll(async () => {
  world = await buildSampleWorld();
});
afterAll(() => world?.stop());

type Row = Record<string, string | number | null>;
const sql = (text: string) => world.sample.prepare(text).all() as Row[];

const fingerprintOf = async (table: string, field: string) => {
  const [row] = await world.server.services.db
    .select({ fingerprint: fields.fingerprint })
    .from(fields)
    .innerJoin(tables, eq(tables.id, fields.tableId))
    .where(
      and(
        eq(tables.datasourceId, world.ids.source),
        eq(tables.name, table),
        eq(fields.name, field),
      ),
    );
  return row?.fingerprint ?? null;
};

const unprofile = async () => {
  await world.server.services.db.update(tables).set({ profiledAt: null });
  await world.server.services.db.update(fields).set({ fingerprint: null });
};

describe("a profile", () => {
  it("says how many rows it read, whether that was the whole table, and lists few values", async () => {
    const category = await fingerprintOf("products", "category");
    const products = Number(sql("SELECT count(*) AS n FROM products")[0]?.n);
    expect(products).toBeLessThan(10_000);
    expect(category).toMatchObject({ sampleRows: products, complete: true });
    expect(category?.values).toEqual(
      sql("SELECT DISTINCT category FROM products ORDER BY category").map((row) => row.category),
    );
    const orders = Number(sql("SELECT count(*) AS n FROM orders")[0]?.n);
    expect(orders).toBeGreaterThan(10_000);
    const status = await fingerprintOf("orders", "status");
    // A sample of the first rows describes the table only as a hint, and lists nothing.
    expect(status).toMatchObject({ sampleRows: 10_000, complete: false });
    expect(status?.values).toBeUndefined();
  });

  it("leaves out extremes a double cannot hold, and is never of a sample kept from before", async () => {
    const writer = new DatabaseSync(world.samplePath);
    try {
      writer.exec(
        "CREATE TABLE ledger (id INTEGER PRIMARY KEY, amount INTEGER); INSERT INTO ledger VALUES (1, 9007199254740993), (2, 9007199254740995), (3, 5)",
      );
    } finally {
      writer.close();
    }
    await queueSync(world.server.services, world.server.services.db, world.ids.source);
    await world.server.services.jobs.runDue();
    const amount = await fingerprintOf("ledger", "amount");
    // 5 is held exactly; 9007199254740995 is not, so it is left out rather than rounded.
    expect(amount).toMatchObject({ min: 5, max: null, complete: true, sampleRows: 3 });
    expect(await fingerprintOf("ledger", "id")).toMatchObject({ min: 1, max: 3 });

    await world.server.services.db
      .update(dataSources)
      .set({ cacheTtlSeconds: 3600 })
      .where(eq(dataSources.id, world.ids.source));
    await unprofile();
    await profileDatasource(world.server.services, world.ids.source);
    const first = await fingerprintOf("ledger", "id");
    world.server.clock.advance(60_000);
    await unprofile();
    await profileDatasource(world.server.services, world.ids.source);
    // It stands until the next sync, so what was kept of the table does not answer it.
    const again = await fingerprintOf("ledger", "id");
    expect(Date.parse(again?.sampledAt ?? "") - Date.parse(first?.sampledAt ?? "")).toBe(60_000);
    await world.server.services.db
      .update(dataSources)
      .set({ cacheTtlSeconds: null })
      .where(eq(dataSources.id, world.ids.source));
  });

  it("goes with the connection it was read over, so a list shows the new database's values", async () => {
    const { admin, builder } = world.clients;
    const other = `${world.samplePath}.other`;
    copyFileSync(world.samplePath, other);
    const writer = new DatabaseSync(other);
    writer.exec("UPDATE products SET category = 'Elsewhere'");
    writer.close();
    const params = { id: world.ids.source };
    const connectTo = async (path: string, profiling: boolean) => {
      const { settingsVersion } = await admin.ok(datasourceRoutes.get, { params });
      await changeSource(admin, params.id, { settingsVersion, settings: { path }, profiling });
    };
    const categories = async () => {
      const id = world.ids.fields["products.category"] as string;
      const { values } = await builder.ok(runRoutes.fieldValues, { params: { id }, query: {} });
      return values.map(({ value }) => value);
    };
    expect((await categories()).length).toBeGreaterThan(1);
    try {
      // No sample of the new database will replace the old one's.
      await connectTo(other, false);
      expect(await categories()).toEqual(["Elsewhere"]);
      await world.server.services.jobs.runDue();
      expect(await categories()).toEqual(["Elsewhere"]);
    } finally {
      await connectTo(world.samplePath, true);
      await world.server.services.jobs.runDue();
      rmSync(other);
    }
    expect(await fingerprintOf("products", "category")).toMatchObject({ complete: true });
  });
});

describe("profiling", () => {
  it("is skipped for a source that turned it off", async () => {
    const source = await changeSource(world.clients.admin, world.ids.source, { profiling: false });
    expect(source.profiling).toBe(false);
    await unprofile();
    await profileDatasource(world.server.services, world.ids.source);
    expect(await fingerprintOf("products", "category")).toBeNull();
    await changeSource(world.clients.admin, world.ids.source, { profiling: true });
  });

  it("follows a pass with one more where it was asked for meanwhile, and not beside it", async () => {
    const { services } = world.server;
    const { source } = world.ids;
    await services.db.delete(jobs);
    await unprofile();
    const [reading, release] = [opening(), opening()];
    const lease = services.connections.lease.bind(services.connections);
    const spy = vi.spyOn(services.connections, "lease").mockImplementation(async (...args) => {
      reading.open();
      await release.promise;
      return lease(...args);
    });
    let pass: Promise<boolean> | null = null;
    try {
      await queueProfile(services, services.db, source);
      pass = services.jobs.runNext();
      await reading.promise;
      // Two syncs end while it reads.
      await queueProfile(services, services.db, source);
      await queueProfile(services, services.db, source);
      const states = async () =>
        (await services.db.select().from(jobs).where(eq(jobs.kind, PROFILE_JOB)))
          .map((job) => job.status)
          .sort();
      expect(await states()).toEqual(["queued", "running"]);
      expect(await services.jobs.runNext()).toBe(false);
      release.open();
      await pass;
      expect(await services.jobs.runNext()).toBe(true);
      expect(await states()).toEqual(["done", "done"]);
    } finally {
      release.open();
      await pass;
      spy.mockRestore();
    }
  });

  it("takes a number of tables per pass, each pass continuing where the last stopped", async () => {
    await unprofile();
    const profiledTables = async () =>
      (
        await world.server.services.db
          .select({ id: tables.id })
          .from(tables)
          .where(and(eq(tables.datasourceId, world.ids.source), isNotNull(tables.profiledAt)))
      ).length;
    const pass = { tables: 2, budgetMs: 60_000 };
    await profileDatasource(world.server.services, world.ids.source, pass);
    expect(await profiledTables()).toBe(2);
    world.server.clock.advance(1_000);
    await profileDatasource(world.server.services, world.ids.source, pass);
    expect(await profiledTables()).toBe(4);
    // A pass out of time stops between tables.
    await profileDatasource(world.server.services, world.ids.source, { tables: 100, budgetMs: 0 });
    expect(await profiledTables()).toBe(4);
    await profileDatasource(world.server.services, world.ids.source);
  });
});

describe("profiles and row policies", () => {
  it("are not given to someone whose rows of the table are limited", async () => {
    const customersOf = async (who: "regional" | "builder") =>
      (await tablesWithFields(world.clients[who], world.ids.source)).find(
        (table) => table.name === "customers",
      );
    const regional = await customersOf("regional");
    expect(regional?.fields.every((field) => field.fingerprint === null)).toBe(true);
    const builder = await customersOf("builder");
    expect(builder?.fields.some((field) => field.fingerprint !== null)).toBe(true);
  });

  it("do not set automatic bins for them", async () => {
    const query = {
      ...world.table("orders"),
      stages: [
        {
          breakouts: [{ name: "total", expr: call("bin", [col("total")], { count: 10 }) }],
          aggregations: [{ name: "count", expr: call("count", []) }],
        },
      ],
    };
    const builder = await runResult(world.clients.builder, runRoutes.adHoc, { body: { query } });
    expect(builder.rowCount).toBeGreaterThan(0);
    const regional = await runError(world.clients.regional, runRoutes.adHoc, { body: { query } });
    expect(regional).toMatchObject({
      code: "invalid-query",
      message: expect.stringMatching(/range of this column is not known/),
    });
  });

  it("leave out foreign keys to tables the person may not see", async () => {
    const listed = await tablesWithFields(world.clients.ordersOnly, world.ids.source);
    const orders = listed.find((table) => table.name === "orders");
    expect(listed.map((table) => table.name)).toEqual(["orders"]);
    expect(orders?.fields.find((field) => field.name === "customer_id")?.foreignKey).toBeNull();
    // Asked by name, a table they may not see is left out as one that is not there.
    const asked = await world.clients.ordersOnly.ok(metadataRoutes.tableFields, {
      params: { id: world.ids.source },
      body: { tables: [{ schema: orders?.schema ?? null, name: "customers" }] },
    });
    expect(asked.tables).toEqual([]);
    const all = await tablesWithFields(world.clients.builder, world.ids.source);
    expect(
      all.find((table) => table.name === "orders")?.fields.find((f) => f.name === "customer_id")
        ?.foreignKey,
    ).toMatchObject({ table: "customers" });
  });
});
