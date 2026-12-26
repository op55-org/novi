import { randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type Pull,
  type PullBatch,
  type PullEnd,
  type SyncedKind,
  type SyncedRow,
  type SyncedTable,
  throttled,
} from "@novi/connectors";
import {
  call,
  datasourceRoutes,
  type Json,
  type Query,
  resultRows,
  runRoutes,
  type StructuredQuery,
} from "@novi/core";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { queueDueSyncs } from "../src/datasources/sync.ts";
import { MARKER } from "../src/datasources/sync-folder.ts";
import { tidyCopies } from "../src/datasources/synced.ts";
import { jobs, syncedCopies } from "../src/db/schema.ts";
import { syncedEngine } from "../src/engines.ts";
import { connect, makeToken, structured, turnOnAgents } from "./support/agents.ts";
import { rawRequest, runError, runResult } from "./support/sample-world.ts";
import { createTestServer, type TestClient, type TestServer } from "./support/server.ts";

/**
 * A synced source through the whole server: added with its kind's form,
 * synced by the job queue into a copy, asked questions through the
 * pipeline (which say how old the copy is), stopped, made to wait, and
 * removed with its copies. The kind is made here, in memory.
 */

const ENTRIES: SyncedTable = {
  name: "entries",
  key: ["id"],
  columns: [
    { name: "id", type: "integer" },
    { name: "account", type: "text" },
    { name: "amount", type: "decimal", scale: 2 },
    { name: "booked", type: "instant" },
  ],
};

/** The key the ledger takes: a value no answer may hold. */
const LEDGER_KEY = "ledger-key-5c81e0f3";

/** The service the ledger kind reads: rows by id, and when each last changed. */
class Ledger {
  version = 0;
  rows = new Map<number, { row: SyncedRow; version: number }>();
  /** Pulls wait here before their first batch while it is set. */
  hold: Promise<void> | null = null;
  /** Told when a pull is waiting at the hold. */
  holding: (() => void) | null = null;
  /** The next pull asks Novi to wait this many seconds. */
  throttleNext: number | null = null;
  pulls = 0;
  /** Whether each connection was told the operator lets a source sign in as the server. */
  serverCredentials: (boolean | undefined)[] = [];

  put(...rows: SyncedRow[]): void {
    for (const row of rows) this.rows.set(Number(row.id), { row, version: ++this.version });
  }

  /** The rows changed since a version, or every row. */
  changedSince(since: number | null): SyncedRow[] {
    return [...this.rows.values()]
      .filter((each) => since === null || each.version > since)
      .map((each) => each.row);
  }
}

function ledgerKind(ledger: Ledger): SyncedKind {
  return {
    id: "ledger",
    displayName: "Ledger",
    experimental: false,
    form: {
      sections: [
        {
          controls: [
            { key: "book", kind: "text", label: "Book", required: true },
            { key: "key", kind: "secret", label: "Key", required: true },
            { key: "address", kind: "text", label: "Address" },
          ],
        },
      ],
    },
    limits: { defaultIntervalMinutes: 30, minIntervalMinutes: 10 },
    // Two keys, out of order: the copy's scope is read back from jsonb, which orders them its own way.
    scope: (config) => ({
      zone: "eu",
      book: String(config.book ?? ""),
      address: String(config.address ?? ""),
    }),
    async connect(config, context) {
      ledger.serverCredentials.push(context.serverCredentials);
      return {
        async test() {
          if (config.key !== LEDGER_KEY) throw new Error("wrong key");
          return { version: "ledger 1" };
        },
        tables: async () => [ENTRIES],
        async pull(_table, request): Promise<Pull> {
          ledger.pulls++;
          if (ledger.throttleNext !== null) {
            const seconds = ledger.throttleNext;
            ledger.throttleNext = null;
            throw throttled(seconds, "The ledger asked Novi to wait.");
          }
          const since = typeof request.mark === "number" ? request.mark : null;
          const changed = ledger.changedSince(since);
          const version = ledger.version;
          async function* batches(): AsyncGenerator<PullBatch, PullEnd> {
            if (ledger.hold) {
              ledger.holding?.();
              await Promise.race([
                ledger.hold,
                new Promise((_, reject) =>
                  request.signal.addEventListener("abort", () => reject(request.signal.reason)),
                ),
              ]);
            }
            yield { rows: changed, resume: version as Json };
            return { mark: version };
          }
          return {
            replaces: since === null ? { kind: "table" } : { kind: "rows" },
            batches: batches(),
          };
        },
        async close() {},
      };
    },
  };
}

const syncDir = mkdtempSync(join(tmpdir(), "novi-synced-server-"));
const ledger = new Ledger();
let server: TestServer;
let admin: TestClient;

beforeAll(async () => {
  server = await createTestServer({
    engines: [syncedEngine(ledgerKind(ledger))],
    env: { NOVI_SYNC_DIR: syncDir, NOVI_SYNC_LOOPBACK_HTTP: "127.0.0.1:3241, [::1]:3242" },
  });
  admin = await server.setupAdmin();
});
afterAll(async () => {
  await server.stop();
  rmSync(syncDir, { recursive: true, force: true });
});
beforeEach(async () => {
  ledger.rows.clear();
  ledger.hold = null;
  ledger.throttleNext = null;
  ledger.put(
    { id: 1, account: "Rent", amount: "1200.00", booked: "2026-03-01T08:00:00Z" },
    { id: 2, account: "Coffee", amount: "4.50", booked: "2026-03-01T09:30:00+01:00" },
  );
});

async function addLedger(name: string, extra: Record<string, unknown> = {}): Promise<string> {
  const source = await admin.ok(datasourceRoutes.create, {
    body: {
      name,
      engine: "ledger",
      settings: { book: name, key: LEDGER_KEY },
      access: "query",
      ...extra,
    },
  });
  return source.id;
}

/** Runs queued jobs until none is left. */
async function runJobs(): Promise<void> {
  while (await server.services.jobs.runNext()) {
    // Next.
  }
}

const native = (datasourceId: string, text: string): Query => ({
  type: "native",
  version: 1,
  language: "sql",
  datasourceId,
  text,
  tags: [],
});

const detail = (id: string) => admin.ok(datasourceRoutes.get, { params: { id } });

describe("a synced source", () => {
  it("offers its kind as an engine, with its form and how often it may sync", async () => {
    const { engines, syncLoopback } = await admin.ok(datasourceRoutes.engines, {});
    // The places on this machine the operator opened, which the data source's page shows.
    expect(syncLoopback).toEqual(["127.0.0.1:3241", "[::1]:3242"]);
    expect(engines.find((engine) => engine.id === "ledger")).toMatchObject({
      displayName: "Ledger",
      experimental: false,
      synced: { defaultIntervalMinutes: 30, minIntervalMinutes: 10 },
    });
    const id = await addLedger("Intervals");
    expect((await detail(id)).syncIntervalMinutes).toBe(30);
    const refused = await admin.call(datasourceRoutes.update, {
      params: { id },
      body: { syncIntervalMinutes: 5 },
    });
    expect(refused.status).toBe(400);
    expect(JSON.stringify(refused.body)).toContain("at most every 10 minutes");
  });

  it("syncs into a copy questions read, and says how old the copy is", async () => {
    const id = await addLedger("Books");
    // Before its first copy, questions are refused plainly.
    const early = await runError(admin, runRoutes.adHoc, {
      body: { query: native(id, "SELECT * FROM entries") },
    });
    expect(early.message).toContain("making this data source's copy");

    const syncedAt = server.clock.now();
    await runJobs();
    const synced = await detail(id);
    expect(synced.sync.status).toBe("ok");
    expect(synced.copy).toMatchObject({
      asOf: syncedAt.toISOString(),
      lastRun: { outcome: "published", rows: 2 },
      stopping: false,
      waitUntil: null,
    });
    expect(synced.copy?.bytes).toBeGreaterThan(0);

    const result = await runResult(admin, runRoutes.adHoc, {
      body: { query: native(id, "SELECT account, amount FROM entries ORDER BY id") },
    });
    expect(resultRows(result)).toEqual([
      { account: "Rent", amount: 1200 },
      { account: "Coffee", amount: 4.5 },
    ]);
    expect(result.asOf).toBe(syncedAt.toISOString());

    // A download is named for when its copy was taken, on the report zone's clock.
    const file = await rawRequest(server, admin, runRoutes.downloadAdHoc, {
      body: { query: native(id, "SELECT * FROM entries"), format: "csv" },
    });
    expect(file.headers.get("content-disposition")).toContain("(as of 2026-03-02 09.00)");

    // The next sync reads what changed, publishes a new copy, and questions read it.
    server.clock.advance(60 * 60_000);
    ledger.put({ id: 3, account: "Books", amount: "30.00", booked: "2026-03-02T10:00:00Z" });
    await admin.ok(datasourceRoutes.sync, { params: { id } });
    await runJobs();
    const later = await runResult(admin, runRoutes.adHoc, {
      body: { query: native(id, "SELECT count(*) AS n FROM entries") },
    });
    expect(resultRows(later)).toEqual([{ n: 3 }]);
    expect(later.asOf).toBe(server.clock.now().toISOString());
    expect((await detail(id)).copy?.lastRun).toMatchObject({ outcome: "published", rows: 1 });
  });

  it("stops when an administrator asks, keeping the copy before, and goes on with the next sync", async () => {
    const id = await addLedger("Stopping");
    await runJobs();
    const before = (await detail(id)).copy?.asOf;

    server.clock.advance(60 * 60_000);
    ledger.put({ id: 4, account: "Taxes", amount: "99.00", booked: "2026-03-02T11:00:00Z" });
    let release = () => {};
    ledger.hold = new Promise<void>((resolve) => {
      release = resolve;
    });
    const waiting = new Promise<void>((resolve) => {
      ledger.holding = resolve;
    });
    await admin.ok(datasourceRoutes.sync, { params: { id } });
    const running = runJobs();
    await waiting;
    await admin.ok(datasourceRoutes.stopSync, { params: { id } });
    expect((await detail(id)).copy?.stopping).toBe(true);
    await running;
    release();
    ledger.hold = null;

    const stopped = await detail(id);
    expect(stopped.sync).toMatchObject({
      status: "incomplete",
      progress: { stoppedBy: "requested" },
      lastError: expect.stringContaining("Stopped."),
    });
    expect(stopped.copy).toMatchObject({
      asOf: before,
      stopping: false,
      lastRun: { outcome: "stopped" },
    });
    // A stopped sync waits for its interval, not the next minute.
    await queueDueSyncs(server.services);
    expect(await server.services.jobs.pending(server.services.db, `sync:${id}`)).toBeNull();
    // Questions read the copy before meanwhile.
    const meanwhile = await runResult(admin, runRoutes.adHoc, {
      body: { query: native(id, "SELECT count(*) AS n FROM entries") },
    });
    expect(resultRows(meanwhile)).toEqual([{ n: 2 }]);

    await admin.ok(datasourceRoutes.sync, { params: { id } });
    await runJobs();
    expect((await detail(id)).copy?.lastRun?.outcome).toBe("published");
    const after = await runResult(admin, runRoutes.adHoc, {
      body: { query: native(id, "SELECT count(*) AS n FROM entries") },
    });
    expect(resultRows(after)).toEqual([{ n: 3 }]);
  });

  it("waits as long as the service asks before it syncs again", async () => {
    const id = await addLedger("Throttled");
    ledger.throttleNext = 300;
    await runJobs();
    const waiting = await detail(id);
    expect(waiting.sync.status).toBe("incomplete");
    expect(waiting.copy).toMatchObject({ asOf: null, lastRun: { outcome: "waiting" } });
    expect(waiting.copy?.waitUntil).toBe(
      new Date(server.clock.now().getTime() + 300_000).toISOString(),
    );

    await server.services.db.delete(jobs);
    await queueDueSyncs(server.services);
    expect(await server.services.jobs.pending(server.services.db, `sync:${id}`)).toBeNull();
    server.clock.advance(301_000);
    await queueDueSyncs(server.services);
    expect(await server.services.jobs.pending(server.services.db, `sync:${id}`)).not.toBeNull();
    await runJobs();
    expect((await detail(id)).copy).toMatchObject({
      lastRun: { outcome: "published" },
      waitUntil: null,
    });
  });

  it("refuses plainly to read a copy that is not in this server's folder", async () => {
    const id = await addLedger("Elsewhere");
    await runJobs();
    // As on a second server whose folder of copies is another of this installation's.
    const marker = join(syncDir, MARKER);
    const ours = readFileSync(marker, "utf8");
    writeFileSync(marker, JSON.stringify({ ...JSON.parse(ours), folder: randomUUID() }));
    try {
      await server.services.connections.closeAll();
      rmSync(join(syncDir, id), { recursive: true, force: true });
      const error = await runError(admin, runRoutes.adHoc, {
        body: { query: native(id, "SELECT 1") },
      });
      expect(error.message).toMatch(
        /not in this server's folder of copies: it was made in another/,
      );
      expect(error.message).toContain("NOVI_SYNC_DIR");
      await admin.ok(datasourceRoutes.sync, { params: { id } });
      await runJobs();
      expect((await detail(id)).sync).toMatchObject({
        status: "failed",
        lastError: expect.stringContaining("NOVI_SYNC_DIR"),
      });
      // Nor does it start the copy over in a folder the other servers cannot see.
      const before = (await detail(id)).copy?.asOf;
      await admin.ok(datasourceRoutes.update, {
        params: { id },
        body: {
          settings: { book: "Elsewhere too" },
          settingsVersion: (await detail(id)).settingsVersion,
        },
      });
      // The sync that failed is tried again later: past then.
      server.clock.advance(60 * 60_000);
      await runJobs();
      const after = await detail(id);
      expect(after.sync).toMatchObject({
        status: "failed",
        lastError: expect.stringContaining("NOVI_SYNC_DIR"),
      });
      expect(after.copy?.asOf).toBe(before);
      expect(existsSync(join(syncDir, id))).toBe(false);
    } finally {
      writeFileSync(marker, ours);
    }
  });

  it("says a copy gone from the folder it was made in is missing, and starting it over makes it again", async () => {
    const id = await addLedger("Gone");
    await runJobs();
    await server.services.connections.closeAll();
    rmSync(join(syncDir, id), { recursive: true, force: true });
    const error = await runError(admin, runRoutes.adHoc, {
      body: { query: native(id, "SELECT 1") },
    });
    expect(error.message).toMatch(
      /missing from the folder Novi keeps copies in, the one it was made in/,
    );
    expect(error.message).not.toMatch(/this server/);
    await admin.ok(datasourceRoutes.sync, { params: { id } });
    await runJobs();
    expect((await detail(id)).sync.lastError).toMatch(/missing from the folder/);
    await admin.ok(datasourceRoutes.startCopyOver, { params: { id } });
    // The sync that failed is tried again later: past then.
    server.clock.advance(60 * 60_000);
    await runJobs();
    await runResult(admin, runRoutes.adHoc, { body: { query: native(id, "SELECT 1") } });
  });

  it("tells its kind whether the operator lets a source sign in as the server, off unless set", async () => {
    ledger.serverCredentials = [];
    const id = await addLedger("Own role");
    await admin.ok(datasourceRoutes.testSaved, { params: { id } });
    await runJobs();
    expect(ledger.serverCredentials.length).toBeGreaterThanOrEqual(2);
    expect(new Set(ledger.serverCredentials)).toEqual(new Set([false]));

    const folder = mkdtempSync(join(tmpdir(), "novi-synced-own-"));
    const allowing = await createTestServer({
      engines: [syncedEngine(ledgerKind(ledger))],
      env: { NOVI_SYNC_DIR: folder, NOVI_SYNC_SERVER_CREDENTIALS: "true" },
    });
    try {
      const its = await allowing.setupAdmin();
      ledger.serverCredentials = [];
      const source = await its.ok(datasourceRoutes.create, {
        body: {
          name: "Own role",
          engine: "ledger",
          settings: { book: "own", key: LEDGER_KEY },
          access: "query",
        },
      });
      await its.ok(datasourceRoutes.testSaved, { params: { id: source.id } });
      while (await allowing.services.jobs.runNext()) {
        // Next.
      }
      expect(ledger.serverCredentials.length).toBeGreaterThanOrEqual(2);
      expect(new Set(ledger.serverCredentials)).toEqual(new Set([true]));
    } finally {
      await allowing.stop();
      rmSync(folder, { recursive: true, force: true });
    }
  });

  it("removes the copies with the source, and the copies no run reads any more", async () => {
    const id = await addLedger("Removed");
    await runJobs();
    ledger.put({ id: 5, account: "Gifts", amount: "10.00", booked: "2026-03-02T12:00:00Z" });
    await admin.ok(datasourceRoutes.sync, { params: { id } });
    await runJobs();
    const folder = join(syncDir, id);
    const copies = () => readdirSync(folder).filter((name) => name.endsWith(".duckdb"));
    expect(copies()).toHaveLength(2);
    // The copy before is kept while a run may still read it, then removed.
    await tidyCopies(server.services);
    expect(copies()).toHaveLength(2);
    const [row] = await server.services.db
      .select({ file: syncedCopies.file, superseded: syncedCopies.superseded })
      .from(syncedCopies)
      .where(eq(syncedCopies.datasourceId, id));
    // Replaced a day ago, by the database's clock.
    const files = (row?.superseded.files ?? []).map((entry) => ({
      ...entry,
      at: new Date(Date.parse(entry.at) - 24 * 60 * 60_000).toISOString(),
    }));
    await server.services.db
      .update(syncedCopies)
      .set({ superseded: { version: 1, files } })
      .where(eq(syncedCopies.datasourceId, id));
    await tidyCopies(server.services);
    expect(copies()).toEqual([row?.file]);

    await admin.ok(datasourceRoutes.delete, { params: { id } });
    expect(existsSync(folder)).toBe(false);
  });
});

describe("a synced source to agents", () => {
  it("is a data source like any other; answers say how old the copy is and hold nothing of its connection", async () => {
    const address = "https://ledger.example.com/contoso-books";
    const id = await addLedger("Agent books", {
      settings: { book: "Agent books", key: LEDGER_KEY, address },
    });
    await runJobs();
    const asOf = (await detail(id)).copy?.asOf;
    expect(asOf).toBe(server.clock.now().toISOString());

    await turnOnAgents(admin, { results: "rows" });
    const token = await makeToken(admin, ["content:read", "data:read", "data:sql"]);
    const client = await connect(server, token.secret);
    // Every answer as the client received it, text and structured content alike.
    const answers: unknown[] = [];
    const ask = async (name: string, args: Record<string, unknown>) => {
      const result = await client.callTool({ name, arguments: args });
      answers.push(result);
      return structured(result);
    };
    try {
      const listed = (await ask("list_data_sources", {})) as {
        data: { dataSources: { id: string }[] };
      };
      expect(listed.data.dataSources.find((each) => each.id === id)).toEqual({
        id,
        name: "Agent books",
        description: null,
        engine: "Ledger",
        access: "query",
        sql: true,
        // Its copy is read by DuckDB, so it takes DuckDB's SQL and builds questions.
        structured: true,
        languages: [
          { id: "sql", name: "SQL", variables: ["value", "field-filter"], optionalClauses: true },
        ],
      });
      const tables = (await ask("list_tables", { dataSourceId: id })) as {
        data: { tables: { id: string; schema: string | null; name: string }[] };
      };
      expect(tables.data.tables.map((table) => table.name)).toEqual(["entries"]);
      const [entries] = tables.data.tables;
      if (!entries) throw new Error("The copy's table was not listed.");
      expect(await ask("describe_table", { tableId: entries.id })).toMatchObject({
        data: { table: { name: "entries", dataSourceId: id } },
      });

      const counted: StructuredQuery = {
        type: "structured",
        version: 1,
        datasourceId: id,
        source: { type: "table", schema: entries.schema, table: "entries" },
        stages: [{ aggregations: [{ name: "count", expr: call("count", []) }] }],
      };
      expect(await ask("run_query", { query: counted })).toMatchObject({
        data: { rows: [[2]] },
        asOf,
      });
      // SQL written by hand reaches the copy's own tables, and says how old they are too.
      const listedBySql = await ask("run_query", {
        query: native(id, "SELECT table_name FROM information_schema.tables ORDER BY 1"),
      });
      expect(listedBySql).toMatchObject({ data: { rows: [["entries"]] }, asOf });
    } finally {
      await client.close();
    }
    const text = JSON.stringify(answers);
    expect(text).toContain("Agent books");
    expect(text).not.toContain(LEDGER_KEY);
    expect(text).not.toContain("ledger.example.com");
    expect(text).not.toContain("contoso-books");
  });
});
