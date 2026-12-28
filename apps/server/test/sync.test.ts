import {
  datasourceRoutes,
  EVERYONE_GROUP_ID,
  metadataRoutes,
  NoviError,
  permissionRoutes,
  type TableMetadata,
} from "@novi/core";
import { postgres } from "@novi/sql";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  queueDueSyncs,
  queueSync,
  SYNC_ROUND_MS,
  syncDatasource,
} from "../src/datasources/sync.ts";
import { dataSources, fields, jobs, tables } from "../src/db/schema.ts";
import { createFakeDriver, type FakeTable, fakeState } from "./support/fake-driver.ts";
import {
  changeSource,
  createTestServer,
  type TestClient,
  type TestServer,
} from "./support/server.ts";
import { readField, tablesWithFields } from "./support/tables.ts";
import { opening, waitFor } from "./support/waiting.ts";

/**
 * Sync in passes: a pass that stops early (out of time, stopped, or the
 * database failing) leaves the source incomplete and everything it has not
 * read as it was; later passes go on; only tables missing from a schema read
 * in full are marked gone. A table the listing could not read is kept as it
 * was, and named. An administrator may limit a source to schemas.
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

/** The active columns of one table of a source. */
async function columnsOf(id: string, schema: string, name: string): Promise<string[]> {
  const rows = await server.services.db
    .select({ name: fields.name, active: fields.active, table: tables.name, schema: tables.schema })
    .from(fields)
    .innerJoin(tables, eq(tables.id, fields.tableId))
    .where(eq(tables.datasourceId, id));
  return rows
    .filter((row) => row.active && row.schema === schema && row.table === name)
    .map((row) => row.name)
    .sort();
}

describe("syncs of several sources", () => {
  it("run two at a time, the others waiting, and hold up no other work", async () => {
    server.fake.tables = [...SIX];
    const { services } = server;
    const ids: string[] = [];
    for (const name of ["Slow", "Slower", "Quick"]) ids.push(await addSource(name));
    const [slow, slower, quick] = ids as [string, string, string];
    const release = opening();
    const held: string[] = [];
    const lease = services.connections.lease.bind(services.connections);
    const spy = vi.spyOn(services.connections, "lease").mockImplementation(async (id, ...rest) => {
      if (id !== quick) {
        held.push(id);
        await release.promise;
      }
      return lease(id, ...rest);
    });
    let working: Promise<number> | null = null;
    try {
      for (const id of ids) {
        await queueSync(services, services.db, id);
        server.clock.advance(1);
      }
      const other = await services.jobs.enqueue(services.db, { kind: "prune" });
      working = services.jobs.runDue();
      const status = async (id: string | null) =>
        (
          await services.db
            .select()
            .from(jobs)
            .where(eq(jobs.id, id ?? ""))
        )[0]?.status;
      await waitFor(async () => (await status(other)) === "done", "the other work");
      await waitFor(() => held.length === 2, "both slow syncs");
      expect(held.sort()).toEqual([slow, slower].sort());
      expect((await sync(quick)).status).toBe("pending");
      release.open();
      await working;
      for (const id of ids) expect((await sync(id)).status).toBe("ok");
    } finally {
      release.open();
      await working;
      spy.mockRestore();
      await services.db.delete(jobs);
    }
  });
});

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
  });
});

describe("choosing schemas", () => {
  it("reads only the chosen schemas, marks the others gone, and brings them back", async () => {
    server.fake.tables = [...SIX];
    server.fake.pageSize = 2;
    const id = await addSource("Chosen");
    await syncDatasource(server.services, id);
    const before = await admin.ok(datasourceRoutes.get, { params: { id } });
    expect(before.schemas).toBeNull();
    const limited = await changeSource(admin, id, { schemas: ["b"] });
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

    await changeSource(admin, id, { schemas: null });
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
    return (await tablesWithFields(admin, id))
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

  it("ends a pass whose job was given to another run, whatever that one said", async () => {
    server.fake.tables = [...SIX];
    server.fake.pageSize = 2;
    const id = await addSource("Taken over");
    const { db } = server.services;
    try {
      await queueSync(server.services, db, id);
      server.fake.beforePage = async (page) => {
        if (page !== 1) return;
        delete server.fake.beforePage;
        // Its server was paused after the first page. Another went on in the same round, and
        // could not reach the database.
        await db.update(jobs).set({ claimToken: "another's", attempts: 2 });
        await db
          .update(dataSources)
          .set({ syncStatus: "failed", lastSyncError: "Unreachable." })
          .where(eq(dataSources.id, id));
      };
      await server.services.jobs.runNext();
      expect(server.fake.beforePage).toBeUndefined();
      expect(await sync(id)).toMatchObject({ status: "failed", lastError: "Unreachable." });
      expect(await shown(id)).toEqual(["a.t1", "a.t2"]);
    } finally {
      delete server.fake.beforePage;
      await db.delete(jobs);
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
        await changeSource(admin, id, { schemas: ["b"] });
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

describe("a round that cannot finish", () => {
  beforeEach(() => {
    delete server.fake.introspectError;
    delete server.fake.introspectFailAfter;
    delete server.fake.introspectFailAt;
  });
  const withColumn = (each: FakeTable, column: string): FakeTable => ({
    ...each,
    columns: [...each.columns, { name: column, baseType: "string" }],
  });

  it.each([
    { was: "running", is: "failed", says: /^The server stopped before the sync .* Sync now/ },
    { was: "ok", is: "ok", says: null },
  ] as const)(
    "whose server was killed at its last attempt, the source $was, is told so where the attempt did not say, and waits for its interval",
    async ({ was, is, says }) => {
      const id = await addSource(`Killed while ${was}`);
      const { db } = server.services;
      const job = await queueSync(server.services, db, id);
      await db
        .update(jobs)
        .set({ status: "running", attempts: 3, leaseExpiresAt: new Date("2999-01-01") })
        .where(eq(jobs.id, job ?? ""));
      // Where it had got to would have it go on within a minute, to stop the server again.
      const syncProgress =
        was === "ok"
          ? null
          : ({ tables: 1, schemas: 0, through: null, stoppedBy: "time-limit" } as const);
      await db
        .update(dataSources)
        .set({ syncStatus: was, syncStartedAt: server.clock.now(), syncProgress })
        .where(eq(dataSources.id, id));
      await server.start();
      await db.delete(jobs);
      await queueDueSyncs(server.services);
      expect(await sync(id)).toMatchObject({
        status: is,
        lastError: says === null ? null : expect.stringMatching(says),
      });
      const queued = await db.select().from(jobs).where(eq(jobs.kind, "sync"));
      expect(queued.map((each) => each.payload.datasourceId)).not.toContain(id);
      await db.delete(jobs);
    },
  );

  it("goes on from where its round stopped, rather than listing from the start", async () => {
    server.fake.tables = [...SIX];
    server.fake.pageSize = 2;
    const id = await addSource("Resumes");
    await syncDatasource(server.services, id);
    server.fake.starts.length = 0;
    await shortPass(id);
    await shortPass(id);
    await shortPass(id);
    expect(await sync(id)).toMatchObject({ status: "ok" });
    expect(server.fake.starts).toEqual([
      undefined,
      { schema: "a", name: "t2" },
      { schema: "b", name: "t1" },
    ]);
  });

  it("ends a round whose listing fails at the same place, and the next reads every table again", async () => {
    // The reviewer's case: a table already read changes while a later part of the listing fails.
    server.fake.tables = [...SIX];
    server.fake.pageSize = 2;
    const id = await addSource("Stuck");
    await syncDatasource(server.services, id);
    server.fake.introspectError = new NoviError(
      "datasource-unavailable",
      "The catalog could not be read past a.t2.",
    );
    server.fake.introspectFailAt = { schema: "b", name: "t1" };
    await expect(syncDatasource(server.services, id)).rejects.toThrow("past a.t2");
    expect(await sync(id)).toMatchObject({ status: "incomplete", progress: { tables: 2 } });

    server.fake.tables = SIX.filter((each) => !(each.schema === "a" && each.name === "t2")).map(
      (each) =>
        each.schema === "a" && each.name === "t1" ? withColumn(each, "added_later") : each,
    );
    // Going on from where it stopped, the listing fails before giving a table: no progress.
    await expect(syncDatasource(server.services, id)).rejects.toThrow("past a.t2");
    const ended = await sync(id);
    expect(ended).toMatchObject({ status: "unfinished", progress: null });
    expect(ended.lastError).toMatch(
      /^Its last pass read no table it had not read: The catalog could not be read past a\.t2\. The tables it read are kept as it read them, and the next sync reads every table from the start\.$/,
    );

    // The next round reads from the start: a.t1's new column arrives though the fault remains.
    await expect(syncDatasource(server.services, id)).rejects.toThrow("past a.t2");
    expect(await columnsOf(id, "a", "t1")).toEqual(["added_later", "id", "status"]);

    // The fault clears: the round finishes, and ok means it read every table since it began.
    delete server.fake.introspectError;
    delete server.fake.introspectFailAt;
    await syncDatasource(server.services, id);
    expect(await sync(id)).toMatchObject({ status: "ok", progress: null });
    expect(await shown(id)).toEqual(["a.t1", "a.t2 (gone)", "a.t3", "b.t1", "b.t2", "b.t3"]);
    expect(await columnsOf(id, "a", "t1")).toEqual(["added_later", "id", "status"]);
  });

  it("ends a round of a driver that lists from the start once a pass makes no progress", async () => {
    const own = await createTestServer();
    try {
      own.fake.resumes = false;
      own.fake.password = "pw";
      own.fake.tables = [...SIX];
      own.fake.pageSize = 1;
      const owner = await own.setupAdmin();
      const source = await owner.ok(datasourceRoutes.create, {
        body: {
          name: "Lists from the start",
          engine: "fake",
          settings: { host: "h", database: "d", password: "pw" },
          access: "query",
        },
      });
      await own.services.db.delete(jobs);
      own.fake.introspectError = new NoviError("datasource-unavailable", "Timed out at b.t1.");
      own.fake.introspectFailAt = { schema: "b", name: "t1" };
      await expect(syncDatasource(own.services, source.id)).rejects.toThrow("Timed out");
      const state = () => owner.ok(datasourceRoutes.get, { params: { id: source.id } });
      expect((await state()).sync).toMatchObject({ status: "incomplete", progress: { tables: 3 } });
      // It lists from the start, every table it gives was read already, and then it fails.
      await expect(syncDatasource(own.services, source.id)).rejects.toThrow("Timed out");
      expect(own.fake.starts).toEqual([undefined, undefined]);
      expect((await state()).sync).toMatchObject({ status: "unfinished", progress: null });
    } finally {
      await own.stop();
    }
  });

  it("ends a round that began more than a day ago, keeping what it read", async () => {
    server.fake.tables = [...SIX];
    server.fake.pageSize = 2;
    const id = await addSource("Too long");
    await syncDatasource(server.services, id);
    await shortPass(id);
    expect(await sync(id)).toMatchObject({ status: "incomplete" });
    server.clock.advance(SYNC_ROUND_MS);
    await shortPass(id);
    const ended = await sync(id);
    expect(ended).toMatchObject({ status: "unfinished", progress: null });
    expect(ended.lastError).toMatch(
      /^It was still reading after 24 hours\. The tables it read are kept/,
    );
    expect(await shown(id)).toEqual(["a.t1", "a.t2", "a.t3", "b.t1", "b.t2", "b.t3"]);
    // The next pass begins a round from the start.
    server.fake.starts.length = 0;
    await shortPass(id);
    expect(server.fake.starts).toEqual([undefined]);
  });
});

describe("a table the listing cannot read", () => {
  const WHY = "The table's metadata file is missing: s3://lake/t2/v3.json";
  /** The six, with some of them unreadable: listed without columns, as a driver lists one. */
  const lacking = (reasons: Record<string, string>, from: readonly FakeTable[] = SIX) =>
    from.map((each): FakeTable => {
      const unread = reasons[`${each.schema}.${each.name}`];
      return unread === undefined ? each : { ...each, columns: [], unread };
    });
  const described = async (client: TestClient, id: string, schema: string, name: string) => {
    const found = (await tablesWithFields(client, id)).find(
      (each) => each.schema === schema && each.name === name,
    );
    if (!found) throw new Error(`${schema}.${name} is not listed.`);
    return found;
  };

  beforeEach(() => {
    server.fake.tables = [...SIX];
    server.fake.pageSize = 2;
  });

  it("keeps it whole, an administrator's edits with it, and syncs every other", async () => {
    const id = await addSource("One unreadable");
    await syncDatasource(server.services, id);
    const table = await described(admin, id, "a", "t2");
    const status = table.fields.find((field) => field.name === "status");
    if (!status) throw new Error("a.t2 has a status.");
    await admin.ok(metadataRoutes.updateTable, {
      params: { id: table.id },
      body: { expected: table, displayName: "Second", visible: false },
    });
    await admin.ok(metadataRoutes.updateField, {
      params: { id: status.id },
      body: { expected: await readField(admin, id, status.id), description: "Where it stands" },
    });
    const { revision, grants } = await admin.ok(permissionRoutes.data, { params: { id } });
    const own = {
      groupId: EVERYONE_GROUP_ID,
      datasourceId: id,
      scope: { kind: "table" as const, tableId: table.id },
      level: "none" as const,
    };
    await admin.ok(permissionRoutes.replaceData, {
      params: { id },
      body: { revision, grants: [...grants, own] },
    });
    const before = await described(admin, id, "a", "t2");

    // Beside it, in its own page and in later schemas, a column is added and a table dropped.
    server.fake.tables = lacking({ "a.t2": WHY })
      .filter((each) => !(each.schema === "b" && each.name === "t3"))
      .map((each) =>
        each.name === "t1"
          ? { ...each, columns: [...each.columns, { name: "region", baseType: "string" as const }] }
          : each,
      );
    // However many syncs in a row cannot read it, it is kept.
    for (let round = 0; round < 3; round++) {
      await syncDatasource(server.services, id);
      expect(await sync(id)).toMatchObject({
        status: "ok",
        progress: null,
        lastSyncedAt: expect.any(String),
        lastError: `1 table could not be read. What Novi had of it is kept as it was, and the next sync tries it again. "a.t2": ${WHY}`,
      });
      expect(await described(admin, id, "a", "t2")).toEqual({
        ...before,
        unread: true,
        unreadReason: WHY,
      });
    }
    expect(await shown(id)).toEqual(["a.t1", "a.t2", "a.t3", "b.t1", "b.t2", "b.t3 (gone)"]);
    expect(await columnsOf(id, "a", "t1")).toEqual(["id", "region", "status"]);
    expect(await columnsOf(id, "b", "t1")).toEqual(["id", "region", "status"]);

    // Read again, it is what the database says it is now, with the edits still on it.
    server.fake.tables = SIX.map((each) =>
      each.schema === "a" && each.name === "t2"
        ? { ...each, columns: [...each.columns, { name: "total", baseType: "integer" as const }] }
        : each,
    );
    await syncDatasource(server.services, id);
    expect(await sync(id)).toMatchObject({ status: "ok", lastError: null });
    const after = await described(admin, id, "a", "t2");
    expect(after).toMatchObject({ id: table.id, displayName: "Second", visible: false });
    expect(after).not.toHaveProperty("unread");
    expect(after).not.toHaveProperty("unreadReason");
    expect(after.fields.map((field) => field.name)).toEqual(["id", "status", "total"]);
    expect(after.fields[1]).toMatchObject({ id: status.id, description: "Where it stands" });
    // What was granted on it was so all along.
    const { grants: still } = await admin.ok(permissionRoutes.data, { params: { id } });
    expect(still).toHaveLength(grants.length + 1);
    expect(still).toContainEqual(expect.objectContaining(own));
  });

  it("does not add one it never had, until it can be read", async () => {
    server.fake.tables = lacking({ "a.t2": WHY });
    const id = await addSource("Never read");
    await syncDatasource(server.services, id);
    expect(await shown(id)).toEqual(["a.t1", "a.t3", "b.t1", "b.t2", "b.t3"]);
    expect(await sync(id)).toMatchObject({
      status: "ok",
      lastError: expect.stringMatching(/^1 table could not be read\..* "a\.t2": The table's/),
    });
    server.fake.tables = [...SIX];
    await syncDatasource(server.services, id);
    expect(await shown(id)).toContain("a.t2");
    expect(await sync(id)).toMatchObject({ status: "ok", lastError: null });
  });

  it("marks it gone once a listing that read the catalog does not name it", async () => {
    const id = await addSource("Unreadable, then dropped");
    await syncDatasource(server.services, id);
    server.fake.tables = lacking({ "a.t2": WHY });
    await syncDatasource(server.services, id);
    expect(await shown(id)).toContain("a.t2");
    server.fake.tables = SIX.filter((each) => !(each.schema === "a" && each.name === "t2"));
    await syncDatasource(server.services, id);
    expect(await shown(id)).toContain("a.t2 (gone)");
    expect(await sync(id)).toMatchObject({ status: "ok", lastError: null });
  });

  it("does not bring back one that is gone, until it can be read", async () => {
    const id = await addSource("Gone, then unreadable");
    await syncDatasource(server.services, id);
    server.fake.tables = SIX.filter((each) => !(each.schema === "a" && each.name === "t2"));
    await syncDatasource(server.services, id);
    expect(await shown(id)).toContain("a.t2 (gone)");
    server.fake.tables = lacking({ "a.t2": WHY });
    await syncDatasource(server.services, id);
    expect(await shown(id)).toContain("a.t2 (gone)");
    server.fake.tables = [...SIX];
    await syncDatasource(server.services, id);
    expect(await shown(id)).toContain("a.t2");
  });

  it.each([
    ["goes on where the last stopped", true],
    ["lists from the start", false],
  ])("is counted once where a pass fails after it and the retry %s", async (_, resumes) => {
    const id = await addSource(`Unreadable, then failing, ${resumes}`);
    await syncDatasource(server.services, id);
    // One known and one never had, both in the first page, before what fails.
    server.fake.tables = lacking({ "a.t2": "First.", "a.t0": "Second." }, [
      ...SIX,
      table("a", "t0"),
    ]);
    server.fake.pageSize = 3;
    server.fake.resumes = resumes;
    server.fake.introspectError = new NoviError("datasource-unavailable", "Lost.");
    server.fake.introspectFailAt = { schema: "b", name: "t1" };
    try {
      await expect(syncDatasource(server.services, id)).rejects.toThrow("Lost.");
      expect(await sync(id)).toMatchObject({
        status: "incomplete",
        progress: { tables: 1, unread: { tables: 2 } },
      });
      delete server.fake.introspectError;
      delete server.fake.introspectFailAt;
      await syncDatasource(server.services, id);
      expect(await sync(id)).toMatchObject({
        status: "ok",
        lastError: expect.stringMatching(
          /^2 tables could not be read\..*"a\.t0": Second\. · "a\.t2": /,
        ),
      });
    } finally {
      delete server.fake.resumes;
      delete server.fake.introspectError;
      delete server.fake.introspectFailAt;
    }
  });

  it.each([
    [
      "every table",
      SIX,
      /^None of the 6 tables found could be read\. What Novi had of them is kept/,
    ],
    [
      "the only table",
      SIX.slice(0, 1),
      /^The one table found could not be read\. What Novi had of it/,
    ],
  ])("is the source's failure, and no list of tables, where it is %s", async (what, all, words) => {
    server.fake.tables = [...all];
    const id = await addSource(`Unreadable: ${what}`);
    await syncDatasource(server.services, id);
    const before = await shown(id);
    server.fake.tables = lacking(
      Object.fromEntries(all.map((each) => [`${each.schema}.${each.name}`, WHY])),
      all,
    );
    server.logs.lines.length = 0;
    const { lastSyncedAt } = await sync(id);
    // Tried again as any other failure is.
    await expect(syncDatasource(server.services, id)).rejects.toThrow(
      /^None of the tables found could be read\.$/,
    );
    expect(await sync(id)).toMatchObject({
      status: "failed",
      progress: null,
      lastSyncedAt,
      lastError: expect.stringMatching(words),
    });
    expect(await shown(id)).toEqual(before);
    expect(JSON.stringify(server.logs.lines)).not.toContain("s3:");
    server.fake.tables = [...all];
    await syncDatasource(server.services, id);
    expect(await sync(id)).toMatchObject({ status: "ok", lastError: null });
  });

  it.each([
    ["goes on where the last stopped", true],
    ["lists from the start", false],
  ])("is named once by a round of several passes whose driver %s", async (_, resumes) => {
    const id = await addSource(`Unreadable over passes, ${resumes}`);
    await syncDatasource(server.services, id);
    // One known, one never had, in different passes.
    server.fake.tables = lacking({ "a.t2": "First.", "b.t0": "Second." }, [
      ...SIX,
      table("b", "t0"),
    ]);
    server.fake.pageSize = 1;
    server.fake.resumes = resumes;
    try {
      let passes = 0;
      do {
        await shortPass(id);
        expect(++passes).toBeLessThan(10);
      } while ((await sync(id)).status !== "ok");
      expect(passes).toBeGreaterThan(4);
      expect((await sync(id)).lastError).toBe(
        '2 tables could not be read. What Novi had of them is kept as it was, and the next sync tries them again. "a.t2": First. · "b.t0": Second.',
      );
      expect(await shown(id)).toEqual(["a.t1", "a.t2", "a.t3", "b.t1", "b.t2", "b.t3"]);
    } finally {
      delete server.fake.resumes;
    }
  });

  it("is read in the same round when a later pass of it can", async () => {
    const id = await addSource("Read by the second pass");
    await syncDatasource(server.services, id);
    server.fake.tables = lacking({ "a.t1": WHY });
    server.fake.pageSize = 1;
    server.fake.resumes = false;
    try {
      await shortPass(id);
      expect(await sync(id)).toMatchObject({
        status: "incomplete",
        progress: { tables: 0, unread: { tables: 1, named: [{ schema: "a", name: "t1" }] } },
      });
      server.fake.tables = [...SIX];
      await syncDatasource(server.services, id);
      expect(await sync(id)).toMatchObject({ status: "ok", lastError: null });
      expect(await described(admin, id, "a", "t1")).not.toHaveProperty("unread");
    } finally {
      delete server.fake.resumes;
    }
  });

  it("names ten and counts the rest, with the start of why, and logs only how many", async () => {
    const long = `Unlike\n  any\0 other: ${"é".repeat(300)}`;
    const many = Array.from({ length: 13 }, (_, index) => table("c", `t${10 + index}`));
    server.fake.tables = [...SIX, ...many];
    const id = await addSource("Many unreadable");
    await syncDatasource(server.services, id);
    server.fake.tables = lacking(
      Object.fromEntries(many.map((each) => [`${each.schema}.${each.name}`, long])),
      server.fake.tables,
    );
    server.logs.lines.length = 0;
    await syncDatasource(server.services, id);
    const { status, lastError } = await sync(id);
    expect(status).toBe("ok");
    const said = lastError ?? "";
    expect(said).toMatch(/^13 tables could not be read\. /);
    expect(said.match(/"c\.t\d\d": /g)).toHaveLength(10);
    expect(said).toMatch(/ · and 3 more\.$/);
    expect(said).toContain(`"c.t10": Unlike any\uFFFD other: ${"é".repeat(181)}… · "c.t11"`);
    // The table's own page has all of it.
    expect((await described(admin, id, "c", "t22")).unreadReason).toBe(
      long.replace("\0", "\uFFFD"),
    );
    expect(server.logs.lines).toContainEqual(
      expect.objectContaining({ msg: "Synced a data source.", tables: 6, unread: 13 }),
    );
    expect(JSON.stringify(server.logs.lines)).not.toContain("Unlike any");
    expect(JSON.stringify(server.logs.lines)).not.toContain("ééé");
  });

  it("holds none of the source's saved secrets in a sync's state, whichever name or reason repeats one", async () => {
    const secret = "AKIA0000000000000000";
    const long = "n".repeat(5000);
    server.fake.password = secret;
    server.fake.pageSize = 1;
    try {
      const source = await admin.ok(datasourceRoutes.create, {
        body: {
          name: "Echoes",
          engine: "fake",
          settings: { host: "h", database: "d", password: secret },
          access: "query",
        },
      });
      const { id } = source;
      await server.services.db.delete(jobs);
      server.fake.tables = [table("a", "t1"), table("b", "t2")];
      await syncDatasource(server.services, id);
      const said = `The key ${secret} may not read it.`;
      server.fake.tables = lacking(
        { [`${secret}.x${secret}`]: said, [`a.${long}`]: "Too long.", "b.t2": said },
        [...server.fake.tables, table(secret, `x${secret}`), table("a", long)],
      );
      const stored = async () => {
        const [row] = await server.services.db
          .select({ error: dataSources.lastSyncError, progress: dataSources.syncProgress })
          .from(dataSources)
          .where(eq(dataSources.id, id));
        return row;
      };
      // Page by page: how far it got is told on the way, where the last table listed is the secret too.
      let seen = 0;
      do {
        await shortPass(id);
        const state = JSON.stringify(await sync(id));
        expect(state).not.toContain(secret);
        if (state.includes("[hidden]")) seen += 1;
        // What is stored holds it nowhere but in the place the listing goes on from.
        const { error, progress } = (await stored()) ?? {};
        const { through: _through, ...rest } = progress ?? { through: null };
        expect(JSON.stringify([error, rest])).not.toContain(secret);
      } while ((await sync(id)).status !== "ok");
      expect(seen).toBeGreaterThan(1);
      const { lastError } = await sync(id);
      expect(lastError).toContain('"[hidden].x[hidden]": The key [hidden] may not read it.');
      expect(lastError).toContain(`"a.${"n".repeat(200)}…": Too long.`);
      expect(lastError?.length).toBeLessThan(1000);
      expect((await described(admin, id, "b", "t2")).unreadReason).toBe(
        "The key [hidden] may not read it.",
      );
    } finally {
      server.fake.password = "pw";
    }
  });

  it("says so to administrators alone", async () => {
    const member = await server.addUser(admin, { email: "reads@example.com", name: "Reads" });
    const id = await addSource("Seen by others");
    await syncDatasource(server.services, id);
    server.fake.tables = lacking({ "a.t2": WHY });
    await syncDatasource(server.services, id);
    const listed = async (client: TestClient) =>
      (await client.ok(metadataRoutes.tableList, { params: { id }, query: {} })).tables.find(
        (each) => each.schema === "a" && each.name === "t2",
      );
    expect(await listed(admin)).toMatchObject({ unread: true });
    expect(await listed(admin)).not.toHaveProperty("unreadReason");
    expect(await described(admin, id, "a", "t2")).toMatchObject({ unreadReason: WHY });
    // Anyone else uses it as they did.
    expect(await listed(member)).toMatchObject({ name: "t2" });
    expect(JSON.stringify(await listed(member))).not.toContain("unread");
    expect(JSON.stringify(await described(member, id, "a", "t2"))).not.toMatch(/unread|s3:/);
  });
});
