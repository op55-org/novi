import { datasourceRoutes, metadataRoutes, NoviError, type TableMetadata } from "@novi/core";
import { postgres } from "@novi/sql";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { queueDueSyncs, syncDatasource } from "../src/datasources/sync.ts";
import { jobs, tables } from "../src/db/schema.ts";
import { createFakeDriver, type FakeTable, fakeState } from "./support/fake-driver.ts";
import { openGatedDatabase } from "./support/gate.ts";
import { createTestServer, type TestClient, type TestServer } from "./support/server.ts";

/**
 * Sync in passes: a pass that stops early (out of time, stopped, or the
 * database failing) leaves the source incomplete and everything it has not
 * read as it was; later passes go on; only tables missing from a schema read
 * in full are marked gone. An administrator may limit a source to schemas.
 */

const table = (schema: string | null, name: string): FakeTable => ({
  schema,
  name,
  columns: [
    { name: "id", baseType: "integer", primaryKey: true },
    { name: "status", baseType: "string" },
  ],
});

const SIX = [
  table("a", "t1"),
  table("a", "t2"),
  table("a", "t3"),
  table("b", "t1"),
  table("b", "t2"),
  table("b", "t3"),
];

let server: TestServer;
let admin: TestClient;

beforeAll(async () => {
  server = await createTestServer();
  admin = await server.setupAdmin();
  server.fake.password = "pw";
});
afterAll(() => server.stop());

async function addSource(name: string): Promise<string> {
  const source = await admin.ok(datasourceRoutes.create, {
    body: {
      name,
      engine: "fake",
      settings: { host: "h", database: "d", password: "pw" },
      access: "query",
    },
  });
  await server.services.db.delete(jobs);
  return source.id;
}

/** Each table's schema and name, and whether it is active. */
async function shown(id: string): Promise<string[]> {
  const rows = await server.services.db
    .select({ schema: tables.schema, name: tables.name, active: tables.active })
    .from(tables)
    .where(eq(tables.datasourceId, id));
  return rows.map((row) => `${row.schema}.${row.name}${row.active ? "" : " (gone)"}`).sort();
}

const sync = (id: string) => admin.ok(datasourceRoutes.get, { params: { id } }).then((s) => s.sync);
/** One pass that stops after the first page it records. */
const shortPass = (id: string) => syncDatasource(server.services, id, { limits: { budgetMs: 0 } });

describe("a sync in passes", () => {
  it("keeps what a pass that ran out of time has not read, and later passes finish the round", async () => {
    server.fake.tables = [...SIX];
    server.fake.pageSize = 2;
    const id = await addSource("Passes");
    await syncDatasource(server.services, id);
    expect(await shown(id)).toEqual(["a.t1", "a.t2", "a.t3", "b.t1", "b.t2", "b.t3"]);

    // b.t3 is dropped; the next round reads in passes of one page.
    server.fake.tables = SIX.filter((each) => each.name !== "t3" || each.schema !== "b");
    await shortPass(id);
    expect(await sync(id)).toMatchObject({
      status: "incomplete",
      lastError: expect.stringMatching(
        /more tables than Novi reads in one pass.*choosing the schemas/,
      ),
      progress: {
        tables: 2,
        schemas: 0,
        through: { schema: "a", name: "t2" },
        stoppedBy: "time-limit",
      },
    });
    expect(await shown(id)).toContain("b.t3");

    await shortPass(id);
    expect(await sync(id)).toMatchObject({
      status: "incomplete",
      progress: { tables: 4, schemas: 1, through: { schema: "b", name: "t1" } },
    });
    expect(await shown(id)).toContain("b.t3");

    await shortPass(id);
    const done = await sync(id);
    expect(done).toMatchObject({ status: "ok", lastError: null, progress: null });
    expect(await shown(id)).toEqual(["a.t1", "a.t2", "a.t3", "b.t1", "b.t2", "b.t3 (gone)"]);
  });

  it("marks gone the tables missing from a schema it has read in full, and only those", async () => {
    server.fake.tables = [...SIX];
    server.fake.pageSize = 2;
    const id = await addSource("Schemas read in full");
    await syncDatasource(server.services, id);
    // a.t2 and b.t1 are dropped. A table a pass: by the third, all of a has been read, and part of b.
    server.fake.tables = SIX.filter(
      (each) =>
        !(each.schema === "a" && each.name === "t2") &&
        !(each.schema === "b" && each.name === "t1"),
    );
    server.fake.pageSize = 1;
    await shortPass(id);
    await shortPass(id);
    expect(await shown(id)).toEqual(["a.t1", "a.t2", "a.t3", "b.t1", "b.t2", "b.t3"]);
    await shortPass(id);
    expect(await sync(id)).toMatchObject({ status: "incomplete", progress: { schemas: 1 } });
    expect(await shown(id)).toEqual(["a.t1", "a.t2 (gone)", "a.t3", "b.t1", "b.t2", "b.t3"]);
    await syncDatasource(server.services, id);
    expect(await shown(id)).toEqual(["a.t1", "a.t2 (gone)", "a.t3", "b.t1 (gone)", "b.t2", "b.t3"]);
  });

  it("is incomplete when the database fails partway, keeps the rest, and the retry goes on", async () => {
    server.fake.tables = [...SIX];
    server.fake.pageSize = 2;
    const id = await addSource("Failing partway");
    await syncDatasource(server.services, id);
    server.fake.tables = SIX.slice(0, 5);
    server.fake.introspectError = new NoviError(
      "datasource-unavailable",
      "The connection was lost.",
    );
    server.fake.introspectFailAfter = 1;
    await expect(syncDatasource(server.services, id)).rejects.toThrow("The connection was lost.");
    expect(await sync(id)).toMatchObject({
      status: "incomplete",
      lastError: "The connection was lost. The tables it had not read yet are kept as they were.",
      progress: { tables: 2, stoppedBy: "error" },
    });
    expect(await shown(id)).toContain("b.t3");
    delete server.fake.introspectError;
    delete server.fake.introspectFailAfter;
    await syncDatasource(server.services, id);
    expect(await sync(id)).toMatchObject({ status: "ok", progress: null });
    expect(await shown(id)).toContain("b.t3 (gone)");
  });

  it("queues the next pass at once after one that ran out of time", async () => {
    server.fake.tables = [...SIX];
    server.fake.pageSize = 2;
    const id = await addSource("Next pass");
    await syncDatasource(server.services, id);
    await shortPass(id);
    await server.services.db.delete(jobs);
    await queueDueSyncs(server.services);
    const queued = await server.services.db.select().from(jobs).where(eq(jobs.kind, "sync"));
    expect(queued.map((job) => job.payload.datasourceId)).toContain(id);
  });

  it("keeps every table of a source with more than ten thousand", async () => {
    server.fake.tables = Array.from({ length: 10_002 }, (_, index) => ({
      schema: "wide",
      name: `t${String(index).padStart(5, "0")}`,
      columns: [{ name: "id", baseType: "integer" as const }],
    }));
    server.fake.pageSize = 1_000;
    const id = await addSource("Wide");
    await syncDatasource(server.services, id);
    expect(await sync(id)).toMatchObject({ status: "ok" });
    const active = (await shown(id)).filter((name) => !name.endsWith("(gone)"));
    expect(active).toHaveLength(10_002);
    server.fake.tables = [];
  }, 120_000);
});

describe("choosing schemas", () => {
  it("reads only the chosen schemas, marks the others gone, and brings them back", async () => {
    server.fake.tables = [...SIX];
    server.fake.pageSize = 2;
    const id = await addSource("Chosen");
    await syncDatasource(server.services, id);
    const before = await admin.ok(datasourceRoutes.get, { params: { id } });
    expect(before.schemas).toBeNull();
    const limited = await admin.ok(datasourceRoutes.update, {
      params: { id },
      body: { schemas: ["b"] },
    });
    expect(limited.schemas).toEqual(["b"]);
    expect(await server.services.db.select().from(jobs).where(eq(jobs.kind, "sync"))).toHaveLength(
      1,
    );
    await syncDatasource(server.services, id);
    expect(server.fake.listings.at(-1)).toEqual(["b"]);
    expect(await shown(id)).toEqual([
      "a.t1 (gone)",
      "a.t2 (gone)",
      "a.t3 (gone)",
      "b.t1",
      "b.t2",
      "b.t3",
    ]);

    await admin.ok(datasourceRoutes.update, { params: { id }, body: { schemas: null } });
    await syncDatasource(server.services, id);
    expect(server.fake.listings.at(-1)).toBeUndefined();
    expect(await shown(id)).toEqual(["a.t1", "a.t2", "a.t3", "b.t1", "b.t2", "b.t3"]);
  });

  it("refuses schemas for an engine without them, and a schema named twice", async () => {
    const flat = createFakeDriver(fakeState(), "flat");
    const local = await createTestServer({
      engines: [
        {
          driver: { ...flat, capabilities: { ...flat.capabilities, schemas: false } },
          dialect: postgres,
        },
      ],
    });
    try {
      const owner = await local.setupAdmin();
      const error = await owner.fails(
        datasourceRoutes.create,
        {
          body: {
            name: "Flat",
            engine: "flat",
            settings: { host: "h", database: "d" },
            schemas: ["main"],
            access: "query",
          },
        },
        "invalid-request",
      );
      expect(error.message).toMatch(/no schemas to choose from/);
      await owner.fails(
        datasourceRoutes.create,
        {
          body: {
            name: "Twice",
            engine: "flat",
            settings: { host: "h", database: "d" },
            schemas: ["a", "a"],
            access: "query",
          },
        },
        "invalid-request",
      );
    } finally {
      await local.stop();
    }
  });
});

describe("a round and the connection it reads", () => {
  /** The same six tables in another database, each with one more column. */
  const MOVED = SIX.map((each) => ({
    ...each,
    columns: [...each.columns, { name: "region", baseType: "string" as const }],
  }));

  async function addSourceAt(name: string, host: string): Promise<string> {
    const source = await admin.ok(datasourceRoutes.create, {
      body: {
        name,
        engine: "fake",
        settings: { host, database: "d", password: "pw" },
        access: "query",
      },
    });
    await server.services.db.delete(jobs);
    return source.id;
  }

  /** Points a source at another host, as an administrator does on its page. */
  async function moveTo(id: string, host: string): Promise<void> {
    const current = await admin.ok(datasourceRoutes.get, { params: { id } });
    await admin.ok(datasourceRoutes.update, {
      params: { id },
      body: {
        settings: { host, database: "d" },
        settingsVersion: current.settingsVersion,
      },
    });
  }

  /** The tables that have a field of a name. */
  async function tablesWith(id: string, field: string): Promise<string[]> {
    const answer = await admin.ok(metadataRoutes.tables, { params: { id } });
    return answer.tables
      .filter((each: TableMetadata) => each.fields.some((found) => found.name === field))
      .map((each: TableMetadata) => `${each.schema}.${each.name}`)
      .sort();
  }

  const ALL = ["a.t1", "a.t2", "a.t3", "b.t1", "b.t2", "b.t3"];

  it("reads every table again when the connection changes before a round finished", async () => {
    server.fake.databases = { before: [...SIX], after: MOVED };
    server.fake.pageSize = 2;
    try {
      const id = await addSourceAt("Moved between passes", "before");
      await syncDatasource(server.services, id);
      // A round reads one page of the first database and runs out of time.
      await shortPass(id);
      expect(await sync(id)).toMatchObject({ status: "incomplete", progress: { tables: 2 } });

      await moveTo(id, "after");
      expect(await sync(id)).toMatchObject({ status: "pending", progress: null });
      await syncDatasource(server.services, id);
      expect(await sync(id)).toMatchObject({ status: "ok", progress: null });
      expect(await tablesWith(id, "region")).toEqual(ALL);
    } finally {
      delete server.fake.databases;
    }
  });

  it("ends a pass under way when the connection changes, and syncs from the new one", async () => {
    server.fake.databases = { before: [...SIX], after: MOVED };
    server.fake.pageSize = 2;
    try {
      const id = await addSourceAt("Moved during a pass", "before");
      await syncDatasource(server.services, id);
      // A pass has read its first page when the source is pointed at another database.
      let moved = false;
      server.fake.beforePage = async (page) => {
        if (page !== 1 || moved) return;
        moved = true;
        await moveTo(id, "after");
        // The change queued nothing here; in production the pass's own job holds the key.
        await server.services.db.delete(jobs);
      };
      await syncDatasource(server.services, id);
      delete server.fake.beforePage;

      // The pass read the first database to its end, and said nothing of it.
      expect(await sync(id)).toMatchObject({ status: "pending", progress: null });
      expect(await tablesWith(id, "region")).toEqual([]);

      // The next look for syncs that are due finds it at once.
      await queueDueSyncs(server.services);
      const queued = await server.services.db.select().from(jobs).where(eq(jobs.kind, "sync"));
      expect(queued.map((job) => job.payload.datasourceId)).toContain(id);
      await server.services.db.delete(jobs);

      await syncDatasource(server.services, id);
      expect(await sync(id)).toMatchObject({ status: "ok", progress: null });
      expect(await tablesWith(id, "region")).toEqual(ALL);
    } finally {
      delete server.fake.databases;
      delete server.fake.beforePage;
    }
  });

  it("ends a pass under way when the schemas to read change", async () => {
    server.fake.tables = [...SIX];
    server.fake.pageSize = 2;
    try {
      const id = await addSource("Schemas during a pass");
      await syncDatasource(server.services, id);
      let chosen = false;
      server.fake.beforePage = async (page) => {
        if (page !== 1 || chosen) return;
        chosen = true;
        await admin.ok(datasourceRoutes.update, { params: { id }, body: { schemas: ["b"] } });
        await server.services.db.delete(jobs);
      };
      await syncDatasource(server.services, id);
      delete server.fake.beforePage;

      // The pass was reading every schema; it does not finish the round for the one chosen.
      expect(await sync(id)).toMatchObject({ status: "pending", progress: null });
      await syncDatasource(server.services, id);
      expect(await sync(id)).toMatchObject({ status: "ok", progress: null });
      expect(await shown(id)).toEqual([
        "a.t1 (gone)",
        "a.t2 (gone)",
        "a.t3 (gone)",
        "b.t1",
        "b.t2",
        "b.t3",
      ]);
    } finally {
      delete server.fake.beforePage;
    }
  });

  it("records nothing for a round another pass has finished", async () => {
    server.fake.tables = [...SIX];
    server.fake.pageSize = 2;
    try {
      const id = await addSource("Two passes of one round");
      await syncDatasource(server.services, id);
      // A pass that outlived its job reads on while the job's next run finishes the round.
      let finished = false;
      server.fake.beforePage = async (page) => {
        if (page !== 1 || finished) return;
        finished = true;
        await syncDatasource(server.services, id);
        expect(await sync(id)).toMatchObject({ status: "ok", progress: null });
      };
      await shortPass(id);
      delete server.fake.beforePage;
      expect(await sync(id)).toMatchObject({ status: "ok", progress: null, lastError: null });
    } finally {
      delete server.fake.beforePage;
    }
  });

  it("stops quietly when its source is deleted under it", async () => {
    server.fake.tables = [...SIX];
    server.fake.pageSize = 2;
    try {
      const id = await addSource("Deleted during a pass");
      let deleted = false;
      server.fake.beforePage = async (page) => {
        if (page !== 1 || deleted) return;
        deleted = true;
        await admin.ok(datasourceRoutes.delete, { params: { id } });
      };
      await expect(syncDatasource(server.services, id)).resolves.toBeUndefined();
    } finally {
      delete server.fake.beforePage;
    }
  });
});

describe("an administrator's edits during a sync", () => {
  it("keeps both of two edits to one field made at once, so sync keeps the semantic type", async () => {
    const { database, gate } = await openGatedDatabase();
    const local = await createTestServer({ database });
    try {
      local.fake.password = "pw";
      local.fake.tables = [table("a", "orders")];
      const owner = await local.setupAdmin();
      const source = await owner.ok(datasourceRoutes.create, {
        body: {
          name: "Shop",
          engine: "fake",
          settings: { host: "h", database: "d", password: "pw" },
          access: "query",
        },
      });
      await local.services.jobs.runDue();
      const fieldOf = async () => {
        const answer = await owner.ok(metadataRoutes.tables, { params: { id: source.id } });
        const orders = answer.tables.find((each: TableMetadata) => each.name === "orders");
        const found = orders?.fields.find((each) => each.name === "status");
        if (!found) throw new Error("No status field.");
        return found;
      };
      const status = await fieldOf();

      // One edit has read the field and waits to write; another is made meanwhile.
      const held = gate.hold({ transaction: true });
      const describing = owner.call(metadataRoutes.updateField, {
        params: { id: status.id },
        body: { description: "Where the order is" },
      });
      await held.reached;
      await owner.ok(metadataRoutes.updateField, {
        params: { id: status.id },
        body: { semanticType: "name" },
      });
      held.release();
      expect((await describing).status).toBe(200);

      expect((await fieldOf()).edited).toEqual(["description", "semanticType"]);
      await syncDatasource(local.services, source.id);
      expect(await fieldOf()).toMatchObject({
        semanticType: "name",
        description: "Where the order is",
      });
    } finally {
      await local.stop();
    }
  });
});
