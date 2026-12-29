import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  Connection,
  PullBatch,
  PullEnd,
  SyncedKind,
  SyncedRow,
  SyncedTable,
} from "@novi/connectors";
import {
  call,
  col,
  datasourceRoutes,
  type Query,
  type RunEvent,
  resultRows,
  runEventSchema,
  runRoutes,
  type TableView,
  type ViewWindow,
} from "@novi/core";
import { and, eq, sql } from "drizzle-orm";
import { afterEach, describe, expect, it, vi } from "vitest";
import { dataSources, storedResults } from "../src/db/schema.ts";
import { type EngineDefinition, syncedEngine } from "../src/engines.ts";
import { tidyStoredResults } from "../src/pipeline/store.ts";
import { CLUSTER_DATABASES, type Cluster, startCluster } from "./support/cluster.ts";
import { run } from "./support/cluster-runs.ts";
import { opening, waitFor } from "./support/waiting.ts";

/**
 * A synced source on servers that share the application database and the
 * folder of copies: one server syncs, every server reads the copy it
 * published. Each server reads the copy on its own disk, so the source's
 * statement limit holds on each server rather than being divided among
 * them; and a result read from one copy is never kept or served as the
 * next copy's, on the server that synced or another.
 */

const ENTRIES: SyncedTable = {
  name: "entries",
  key: ["id"],
  columns: [
    { name: "id", type: "integer" },
    { name: "amount", type: "integer" },
  ],
};

/** Rows the service holds; every pull reads them all. */
const service = { rows: [] as SyncedRow[] };

const ledger: SyncedKind = {
  id: "ledger",
  displayName: "Ledger",
  experimental: false,
  form: {
    sections: [{ controls: [{ key: "book", kind: "text", label: "Book", required: true }] }],
  },
  limits: { defaultIntervalMinutes: 30, minIntervalMinutes: 10 },
  scope: (config) => ({ book: String(config.book ?? "") }),
  async connect() {
    return {
      test: async () => ({ version: "ledger 1" }),
      tables: async () => [ENTRIES],
      async pull() {
        const rows = [...service.rows];
        async function* batches(): AsyncGenerator<PullBatch, PullEnd> {
          yield { rows, resume: null };
          return { mark: null };
        }
        return { replaces: { kind: "table" }, batches: batches() };
      },
      async close() {},
    };
  },
};

/** Statements at the copy: how many are in the engine at once, and a hold for the next. */
const statements = {
  running: 0,
  peak: 0,
  /** Statements that reached the copy, ever. */
  started: 0,
  /** Every statement waits here while it is set. */
  hold: null as Promise<void> | null,
  /** The next statement alone waits here; then it is cleared. */
  holdNext: null as Promise<void> | null,
};

/** The synced engine, its statements counted and held as they reach the copy. */
function countedLedger(): EngineDefinition {
  const engine = syncedEngine(ledger);
  const driver = engine.driver;
  return {
    ...engine,
    driver: {
      ...driver,
      async connect(config, context): Promise<Connection> {
        const connection = await driver.connect(config, context);
        return {
          test: () => connection.test(),
          introspect: (options) => connection.introspect(options),
          close: () => connection.close(),
          async run(request, options) {
            statements.started++;
            statements.running++;
            statements.peak = Math.max(statements.peak, statements.running);
            try {
              const next = statements.holdNext;
              statements.holdNext = null;
              if (next) await next;
              if (statements.hold) await statements.hold;
              return await connection.run(request, options);
            } finally {
              statements.running--;
            }
          },
        };
      },
    },
  };
}

let cluster: Cluster | null = null;
let syncDir: string | null = null;
afterEach(async () => {
  vi.restoreAllMocks();
  await cluster?.stop();
  cluster = null;
  if (syncDir) rmSync(syncDir, { recursive: true, force: true });
  syncDir = null;
});

/** Two servers sharing a folder of copies, and a ledger source on them, synced once by server 0. */
async function withLedger(options: {
  database: (typeof CLUSTER_DATABASES)[number];
  statementLimit: number;
  cacheTtlSeconds?: number;
}) {
  Object.assign(statements, { running: 0, peak: 0, started: 0, hold: null, holdNext: null });
  service.rows = [
    { id: 1, amount: 10 },
    { id: 2, amount: 20 },
  ];
  syncDir = mkdtempSync(join(tmpdir(), "novi-shared-synced-"));
  cluster = await startCluster({
    servers: 2,
    database: options.database,
    statementLimit: 4,
    engines: [countedLedger()],
    env: { NOVI_SYNC_DIR: syncDir },
  });
  const on = cluster;
  const source = await on.client(0, "admin").ok(datasourceRoutes.create, {
    body: {
      name: "Ledger",
      engine: "ledger",
      settings: { book: "main" },
      access: "none",
      profiling: false,
      statementLimit: options.statementLimit,
      // Kept only where a test says for how long.
      cacheTtlSeconds: options.cacheTtlSeconds ?? null,
    },
  });
  /** Runs `server`'s due jobs (the source's sync among them) until none is left. */
  const sync = async (server: number) => {
    const jobs = on.servers[server]?.novi.services.jobs;
    while (await jobs?.runNext()) {
      // Next.
    }
  };
  /** Queues the source's next sync and runs it on `server`. */
  const syncAgain = async (server: number) => {
    await on.client(0, "admin").ok(datasourceRoutes.sync, { params: { id: source.id } });
    await sync(server);
  };
  await sync(0);
  const copy = async () =>
    (await on.client(0, "admin").ok(datasourceRoutes.get, { params: { id: source.id } })).copy;
  expect((await copy())?.lastRun).toMatchObject({ outcome: "published" });
  const native = (text: string): Query => ({
    type: "native",
    version: 1,
    language: "sql",
    datasourceId: source.id,
    text,
    tags: [],
  });
  /** What `server` answers, as the administrator, to `text`: its rows and the copy's moment. */
  const ask = async (server: number, text: string) => {
    const answer = await run(on, server, "admin", native(text));
    if (answer.error || !answer.result) throw new Error(JSON.stringify(answer.error));
    return { rows: resultRows(answer.result), asOf: answer.result.asOf };
  };
  return { on, id: source.id, sync, syncAgain, copy, ask, native };
}

/** Reads windows of the table of `query`, SQL written by hand, on `server` as the administrator. */
async function tableOn(on: Cluster, server: number, query: Query) {
  const limits = on.servers[server]?.novi.services.pipeline.limits;
  if (limits === undefined) throw new Error("No such server.");
  // Cut by the row limit, the answer carries its columns sealed, so its table reads on.
  const maxRows = limits.maxRows;
  limits.maxRows = 1;
  const ran = await run(on, server, "admin", query).finally(() => {
    limits.maxRows = maxRows;
  });
  const columns = ran.result?.sealedColumns;
  if (columns === undefined) throw new Error(JSON.stringify(ran));
  const view: TableView = {
    version: 1,
    sort: [{ column: "id", direction: "asc" }],
    totals: [{ name: "n", of: { kind: "rows" } }],
  };
  return async (window: ViewWindow, reading: string | null): Promise<RunEvent[]> => {
    const response = await on.client(server, "admin").call(runRoutes.queryWindow, {
      body: { query, columns, view, window, reading },
    });
    if (typeof response.body !== "string") throw new Error(JSON.stringify(response.body));
    return response.body
      .split("\n")
      .filter((line) => line.trim() !== "")
      .map((line) => runEventSchema.parse(JSON.parse(line)) as RunEvent);
  };
}

for (const database of CLUSTER_DATABASES) {
  describe(`a synced source on two servers sharing its copies, on ${database}`, () => {
    it("holds its statement limit on each server, which reads the copy on its own disk", async () => {
      const LIMIT = 2;
      const { on, id, ask } = await withLedger({ database, statementLimit: LIMIT });
      const gate = opening();
      statements.hold = gate.promise;
      const asked = Array.from({ length: 8 }, (_, index) =>
        ask(index % 2, `SELECT count(*) + ${index} AS n FROM entries`),
      );
      // Each server runs its limit at once: nothing they share is divided.
      await waitFor(() => statements.running === 2 * LIMIT);
      const eachThen = on.servers.map((server) =>
        server.novi.services.pipeline.gate.running(`source:${id}`),
      );
      gate.open();
      const answers = await Promise.all(asked);
      expect(eachThen).toEqual([LIMIT, LIMIT]);
      expect(answers.map((answer) => answer.rows)).toEqual(
        Array.from({ length: 8 }, (_, index) => [{ n: 2 + index }]),
      );
      expect(statements.peak).toBeLessThanOrEqual(2 * LIMIT);
      expect(on.servers.every((server) => !server.dead)).toBe(true);
    });

    it("serves no result of the copy before as the next copy's, on the server that synced or another", async () => {
      const { ask, syncAgain } = await withLedger({
        database,
        statementLimit: 4,
        cacheTtlSeconds: 600,
      });
      const COUNT = "SELECT count(*) AS n FROM entries";
      const first = await ask(1, COUNT);
      expect(first.rows).toEqual([{ n: 2 }]);
      expect(first.asOf).toBeTruthy();
      // Kept: server 0 is answered from what server 1 stored.
      expect(await ask(0, COUNT)).toEqual(first);

      service.rows.push({ id: 3, amount: 30 });
      await syncAgain(0);
      for (const server of [1, 0]) {
        const after = await ask(server, COUNT);
        expect(after.rows).toEqual([{ n: 3 }]);
        expect(Date.parse(after.asOf as string)).toBeGreaterThan(Date.parse(first.asOf as string));
      }
    });

    it("keeps an answer with its copy for every server, no lifetime set, and lets it go with the copy", async () => {
      const { on, id, syncAgain } = await withLedger({ database, statementLimit: 4 });
      const total: Query = {
        type: "structured",
        version: 1,
        datasourceId: id,
        source: { type: "table", schema: null, table: "entries" },
        stages: [{ aggregations: [{ name: "total", expr: call("sum", [col("amount")]) }] }],
      };
      const ask = async (server: number) => {
        const before = statements.started;
        const { result, error } = await run(on, server, "admin", total);
        if (!result) throw new Error(JSON.stringify(error));
        return { rows: resultRows(result), ran: statements.started - before };
      };
      const kept = () =>
        on.db
          .select({ generation: storedResults.metadataGeneration, kind: storedResults.kind })
          .from(storedResults);
      expect(await ask(1)).toEqual({ rows: [{ total: 30 }], ran: 1 });
      for (const server of [0, 1])
        expect(await ask(server)).toEqual({ rows: [{ total: 30 }], ran: 0 });
      const [before] = await kept();
      expect(before?.kind).toBe("cache");

      service.rows.push({ id: 3, amount: 5 });
      await syncAgain(0);
      expect(await ask(1)).toEqual({ rows: [{ total: 35 }], ran: 1 });
      for (const server of [0, 1])
        expect(await ask(server)).toEqual({ rows: [{ total: 35 }], ran: 0 });
      // What the copy before answered is not left in the store.
      await tidyStoredResults(on.db, Number.MAX_SAFE_INTEGER);
      const after = await kept();
      expect(after).toHaveLength(1);
      expect(after[0]?.generation).toBeGreaterThan(before?.generation ?? 0);
    });

    it("ends a window's reading on a copy published while the window waited, before its statement runs", async () => {
      const { on, id, native, syncAgain, ask } = await withLedger({ database, statementLimit: 1 });
      const table = await tableOn(on, 1, native("SELECT id, amount FROM entries"));
      const window = (after: string | null, reading: string | null) =>
        table({ part: "rows", parent: [], after, skip: 0, limit: 1 }, reading);
      const first = (await window(null, null)).find((event) => event.type === "window");
      if (first?.type !== "window" || first.next === null) throw new Error("No first window.");
      // Server 1's one place is held, so the next window waits for it, its reading already checked.
      const gate = opening();
      statements.holdNext = gate.promise;
      const holding = ask(1, "SELECT 'holds the place' AS seen");
      await waitFor(() => statements.running === 1);
      const gateOf1 = on.servers[1]?.novi.services.pipeline.gate;
      const waiting = window(first.next, first.reading.token);
      await waitFor(() => gateOf1?.waiting(`source:${id}`) === 1);
      // Server 0 publishes the next copy while it waits.
      service.rows.push({ id: 3, amount: 30 });
      await syncAgain(0);
      const before = statements.started;
      gate.open();
      await holding;
      const next = await waiting;
      expect(next.find((event) => event.type === "error")).toMatchObject({
        error: { code: "conflict", details: { reading: "expired" } },
      });
      // Its statement never reached the copy.
      expect(statements.started).toBe(before);
    });

    it("reads a table on past the source's lifetime, its windows and totals asked again, not as kept", async () => {
      const { on, native } = await withLedger({
        database,
        statementLimit: 4,
        cacheTtlSeconds: 600,
      });
      const table = await tableOn(on, 1, native("SELECT id, amount FROM entries"));
      const rows = (after: string | null): ViewWindow => ({
        part: "rows",
        parent: [],
        after,
        skip: 0,
        limit: 1,
      });
      const first = (await table(rows(null), null)).find((event) => event.type === "window");
      if (first?.type !== "window" || first.next === null) throw new Error("No first window.");
      const later: ViewWindow[] = [rows(first.next), { part: "totals" }];
      const read = async (window: ViewWindow) => {
        const events = await table(window, first.reading.token);
        const answer = events.find((event) => event.type === "result");
        if (answer?.type !== "result") throw new Error(JSON.stringify(events));
        const { fromCache, computedAt } = answer.result;
        return { fromCache, computedAt };
      };
      for (const window of later) {
        const { computedAt } = await read(window);
        expect(await read(window)).toEqual({ fromCache: true, computedAt });
      }
      // The lifetime passes: by the database's clock what it keeps, by the servers' what they hold.
      const then = Date.now() + 601_000;
      await on.db.update(storedResults).set({ expiresAt: sql`now()` });
      for (const { novi } of on.servers) {
        vi.spyOn(novi.services.clock, "now").mockImplementation(() => new Date(then));
      }
      const asked = { fromCache: false, computedAt: new Date(then).toISOString() };
      for (const window of later) expect(await read(window)).toEqual(asked);
    });

    it("answers a run that waited through a publish from the copy it read, and keeps it for no copy", async () => {
      const { on, id, ask, syncAgain, copy } = await withLedger({
        database,
        statementLimit: 1,
        cacheTtlSeconds: 600,
      });
      const before = (await copy())?.asOf as string;
      // Server 1's one place is held by another statement, so its question waits for it.
      const gate = opening();
      statements.holdNext = gate.promise;
      const holding = ask(1, "SELECT 'holds the place' AS seen");
      await waitFor(() => statements.running === 1);
      const gateOf1 = on.servers[1]?.novi.services.pipeline.gate;
      const waiting = ask(1, "SELECT count(*) AS n FROM entries");
      await waitFor(() => gateOf1?.waiting(`source:${id}`) === 1);

      // Server 0 publishes the next copy while the question waits, having read the source before it.
      service.rows.push({ id: 3, amount: 30 });
      await syncAgain(0);
      gate.open();
      await holding;
      const answer = await waiting;
      // It read the copy published while it waited, and says so: rows and moment agree.
      expect(answer.rows).toEqual([{ n: 3 }]);
      expect(Date.parse(answer.asOf as string)).toBeGreaterThan(Date.parse(before));
      // Neither it nor the statement held through the publish was kept under the generation each began with.
      const [current] = await on.db
        .select({ generation: dataSources.metadataGeneration })
        .from(dataSources)
        .where(eq(dataSources.id, id));
      const kept = await on.db
        .select({ generation: storedResults.metadataGeneration, kind: storedResults.kind })
        .from(storedResults)
        .where(and(eq(storedResults.datasourceId, id), eq(storedResults.kind, "cache")));
      expect(kept.filter((entry) => entry.generation !== current?.generation)).toEqual([]);
      // Asked again, on either server, it is the new copy's answer.
      for (const server of [0, 1]) {
        expect((await ask(server, "SELECT count(*) AS n FROM entries")).rows).toEqual([{ n: 3 }]);
      }
    });
  });
}
