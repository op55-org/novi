import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import {
  type PullBatch,
  type PullEnd,
  type SyncedKind,
  type SyncedRow,
  type SyncedTable,
  WorkingCopy,
} from "@novi/connectors";
import { datasourceRoutes, type Query, resultRows } from "@novi/core";
import { eq } from "drizzle-orm";
import { afterEach, describe, expect, it, vi } from "vitest";
import { syncCopy } from "../src/datasources/synced.ts";
import { dataSources, syncedCopies } from "../src/db/schema.ts";
import { syncedEngine } from "../src/engines.ts";
import { CLUSTER_DATABASES, type Cluster, startCluster } from "./support/cluster.ts";
import { opening, run } from "./support/cluster-runs.ts";

/**
 * A synced source's copy is owned by the sync that holds its claim, on
 * servers that share the application database and the folder of copies:
 * a server that stalled and woke after another took its sync over writes
 * nothing, publishes nothing, and never writes the file the other writes;
 * a published copy never changes under its generation; and no published
 * copy is ever opened for writing.
 */

/** Every path anything opened for writing: working copies' writers, renames' and copies' targets, writes. */
const writes = vi.hoisted(() => ({ paths: [] as { how: string; path: string }[] }));
vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...actual,
    async rename(from: string, to: string) {
      writes.paths.push({ how: "rename", path: String(to) });
      return actual.rename(from, to);
    },
    async copyFile(from: string, to: string, mode?: number) {
      writes.paths.push({ how: "copyFile", path: String(to) });
      return actual.copyFile(from, to, mode);
    },
    async writeFile(...args: Parameters<typeof actual.writeFile>) {
      writes.paths.push({ how: "writeFile", path: String(args[0]) });
      return actual.writeFile(...args);
    },
  };
});

const ENTRIES: SyncedTable = {
  name: "entries",
  key: ["id"],
  columns: [
    { name: "id", type: "integer" },
    { name: "amount", type: "integer" },
  ],
};

/** What the test steers: the rows, and a gate the pull of `entries` waits at between its batches. */
const service = {
  rows: [] as SyncedRow[],
  gate: null as Promise<void> | null,
  atGate: null as (() => void) | null,
};

const ledger: SyncedKind = {
  id: "ledger",
  displayName: "Ledger",
  form: {
    sections: [{ controls: [{ key: "book", kind: "text", label: "Book", required: true }] }],
  },
  limits: { defaultIntervalMinutes: 30, minIntervalMinutes: 10 },
  scope: (config) => ({ book: String(config.book ?? "") }),
  async connect() {
    return {
      test: async () => ({ version: "ledger 1" }),
      tables: async () => [ENTRIES],
      async pull(_table, request) {
        const rows = [...service.rows];
        const half = Math.ceil(rows.length / 2);
        const from = request.resume === 1 ? 1 : 0;
        async function* batches(): AsyncGenerator<PullBatch, PullEnd> {
          if (from === 0) yield { rows: rows.slice(0, half), resume: 1 };
          if (service.gate) {
            service.atGate?.();
            const gate = service.gate;
            await new Promise<void>((resolve, reject) => {
              gate.then(resolve);
              request.signal.addEventListener("abort", () => reject(request.signal.reason), {
                once: true,
              });
            });
          }
          yield { rows: rows.slice(half), resume: 2 };
          return { mark: null };
        }
        return { replaces: { kind: "table" }, batches: batches() };
      },
      async close() {},
    };
  },
};

const JOB_A = "0193b000-0000-7000-8000-00000000000a";
const JOB_B = "0193b000-0000-7000-8000-00000000000b";
const TOTAL = "SELECT count(*) AS n, sum(amount) AS total FROM entries";

interface World {
  on: Cluster;
  id: string;
  syncDir: string;
  ask(server: number): Promise<{ n: unknown; total: unknown }>;
  row(): Promise<typeof syncedCopies.$inferSelect>;
}

/** Records every file a working copy's writer opens: the one way anything opens a copy to write. */
function watchWriters(): void {
  const open = WorkingCopy.open.bind(WorkingCopy);
  vi.spyOn(WorkingCopy, "open").mockImplementation(async (options) => {
    writes.paths.push({ how: "duckdb", path: options.file });
    return open(options);
  });
}

let world: World | null = null;
afterEach(async () => {
  vi.restoreAllMocks();
  service.gate = null;
  service.atGate = null;
  if (world) {
    await world.on.stop();
    rmSync(world.syncDir, { recursive: true, force: true });
  }
  world = null;
});

/** Two servers sharing a folder of copies, a ledger source synced once by server 0. */
async function ledgerWorld(database: "pglite" | "postgres"): Promise<World> {
  service.rows = Array.from({ length: 6 }, (_, i) => ({ id: i + 1, amount: (i + 1) * 10 }));
  const syncDir = mkdtempSync(join(tmpdir(), "novi-synced-claims-"));
  const on = await startCluster({
    servers: 2,
    database,
    statementLimit: 4,
    engines: [syncedEngine(ledger)],
    env: { NOVI_SYNC_DIR: syncDir },
  });
  const created = await on.client(0, "admin").ok(datasourceRoutes.create, {
    body: { name: "Ledger", engine: "ledger", settings: { book: "main" }, access: "query" },
  });
  const jobs = on.servers[0]?.novi.services.jobs;
  while (await jobs?.runNext()) {
    // The first sync, and what it queues.
  }
  const native = (text: string): Query => ({
    type: "native",
    version: 1,
    language: "sql",
    datasourceId: created.id,
    text,
    tags: [],
  });
  world = {
    on,
    id: created.id,
    syncDir,
    async ask(server) {
      const answer = await run(on, server, "admin", native(TOTAL), true);
      if (!answer.result) throw new Error(`The question failed: ${answer.error?.message}`);
      const [row] = resultRows(answer.result) as { n: unknown; total: unknown }[];
      return { n: Number(row?.n), total: Number(row?.total) };
    },
    async row() {
      const [row] = await on.db
        .select()
        .from(syncedCopies)
        .where(eq(syncedCopies.datasourceId, created.id));
      if (!row) throw new Error("The source has no copy.");
      return row;
    },
  };
  return world;
}

const services = (w: World, server: number) => {
  const found = w.on.servers[server]?.novi.services;
  if (!found) throw new Error(`There is no server ${server}.`);
  return found;
};

/** Holds every working copy's `finish` until `release` is called: a server stalled after it read everything. */
function holdAfterFinish(): { reached: Promise<void>; release: () => void } {
  const reached = opening();
  const released = opening();
  const finish = WorkingCopy.prototype.finish;
  vi.spyOn(WorkingCopy.prototype, "finish").mockImplementationOnce(async function (
    this: WorkingCopy,
  ) {
    const declaration = await finish.call(this);
    reached.open();
    await released.promise;
    return declaration;
  });
  return { reached: reached.promise, release: released.open };
}

/** Holds the pull of `entries` between its two batches; says when it got there. */
function gate(): { reached: Promise<void>; release: () => void } {
  const reached = opening();
  const released = opening();
  service.atGate = reached.open;
  service.gate = released.promise;
  return { reached: reached.promise, release: released.open };
}

const digest = (path: string) => createHash("sha256").update(readFileSync(path)).digest("hex");

/** Every path written that was a copy questions read (`copy-…`), as anything but its making. */
async function writesToPublished(w: World): Promise<{ how: string; path: string }[]> {
  // A copy's file is made once (its working copy renamed to it) and its declaration written once.
  const made = new Map<string, number>();
  const wrong: { how: string; path: string }[] = [];
  for (const write of writes.paths) {
    if (!write.path.startsWith(w.syncDir)) continue;
    const name = basename(write.path);
    if (!name.startsWith("copy-")) continue;
    if (write.how === "duckdb" || write.how === "copyFile") {
      wrong.push(write);
      continue;
    }
    const times = (made.get(write.path) ?? 0) + 1;
    made.set(write.path, times);
    if (times > 1) wrong.push(write);
  }
  return wrong;
}

for (const database of CLUSTER_DATABASES) {
  describe(`a synced source's sync on two servers, on ${database}`, () => {
    it("publishes nothing from a server that stalled after its read while another took the sync over", async () => {
      const w = await ledgerWorld(database);
      writes.paths = [];
      watchWriters();
      const first = await w.row();
      expect(first.generation).toBe(1);
      expect(await w.ask(0)).toEqual({ n: 6, total: 210 });
      // The service's data changes; server 0 reads it all and stalls before it publishes.
      service.rows = service.rows.map((row) => ({ ...row, amount: Number(row.amount) * 100 }));
      const stalled = holdAfterFinish();
      const a = syncCopy(services(w, 0), w.id, {
        jobId: JOB_A,
        signal: new AbortController().signal,
      });
      await stalled.reached;
      // Its lease ran out: server 1 takes the sync over and is held between its batches.
      const held = gate();
      const b = syncCopy(services(w, 1), w.id, {
        jobId: JOB_B,
        signal: new AbortController().signal,
      });
      await held.reached;
      const during = await w.row();
      expect(during.claim).not.toBe(first.claim);
      expect(during.working?.file).not.toBeUndefined();
      // Server 0 wakes: it may no longer publish.
      stalled.release();
      expect(await a).toBe("unfinished");
      const after = await w.row();
      expect(after.generation).toBe(1);
      expect(after.file).toBe(first.file);
      expect(after.claim).toBe(during.claim);
      expect(after.working).toEqual(during.working);
      // Both servers still answer from the copy before, whole.
      expect(await w.ask(0)).toEqual({ n: 6, total: 210 });
      expect(await w.ask(1)).toEqual({ n: 6, total: 210 });
      const published = join(w.syncDir, w.id, first.file ?? "");
      const before = digest(published);
      // Server 1 finishes and publishes the new data, as of its own read.
      held.release();
      expect(await b).toBe("published");
      const next = await w.row();
      expect(next.generation).toBe(2);
      expect(next.claim).toBeNull();
      expect(await w.ask(0)).toEqual({ n: 6, total: 21_000 });
      expect(await w.ask(1)).toEqual({ n: 6, total: 21_000 });
      // The copy before never changed while it was published, and nothing wrote a published copy
      // (of the writes seen: working copies opened, and the rename that made the new copy).
      expect(digest(published)).toBe(before);
      expect(writes.paths.filter((write) => write.how === "duckdb").length).toBeGreaterThan(1);
      expect(writes.paths.some((write) => basename(write.path) === next.file)).toBe(true);
      expect(await writesToPublished(w)).toEqual([]);
      const [source] = await w.on.db
        .select({ status: dataSources.syncStatus })
        .from(dataSources)
        .where(eq(dataSources.id, w.id));
      expect(source?.status).not.toBe("failed");
    });

    it("writes neither the stop nor the status of a sync that lost its job over the one that took it", async () => {
      const w = await ledgerWorld(database);
      service.rows.push({ id: 7, amount: 70 });
      const heldA = gate();
      const lost = new AbortController();
      const a = syncCopy(services(w, 0), w.id, { jobId: JOB_A, signal: lost.signal });
      await heldA.reached;
      const aWorking = (await w.row()).working?.file;
      // Server 1 takes the sync over and is held mid-pass; an administrator asks it to stop.
      const heldB = gate();
      const b = syncCopy(services(w, 1), w.id, {
        jobId: JOB_B,
        signal: new AbortController().signal,
      });
      await heldB.reached;
      const taken = await w.row();
      // Server 0 never let its claim go, so server 1 begins a working copy of its own and
      // leaves server 0's where it is, never renaming or writing it.
      expect(taken.working?.file).not.toBe(aWorking);
      expect(existsSync(join(w.syncDir, w.id, aWorking ?? ""))).toBe(true);
      await w.on.db
        .update(syncedCopies)
        .set({ stopJobId: JOB_B })
        .where(eq(syncedCopies.datasourceId, w.id));
      // Server 0 learns it lost its lease: its pass stops and records nothing.
      lost.abort(new Error("Its lease ran out and another server may be running it."));
      expect(await a).toBe("unfinished");
      const after = await w.row();
      expect(after.stopJobId).toBe(JOB_B);
      expect(after.claim).toBe(taken.claim);
      expect(after.working).toEqual(taken.working);
      expect(after.lastRun).toEqual(taken.lastRun);
      // Server 1 sees the stop meant for it while it waits on the service, and records it.
      expect(await b).toBe("unfinished");
      heldB.release();
      const stopped = await w.row();
      expect(stopped.stopJobId).toBeNull();
      expect(stopped.lastRun?.outcome).toBe("stopped");
      expect(stopped.claim).toBeNull();
      expect(stopped.generation).toBe(1);
      const [source] = await w.on.db
        .select({ progress: dataSources.syncProgress })
        .from(dataSources)
        .where(eq(dataSources.id, w.id));
      expect(source?.progress?.stoppedBy).toBe("requested");
    });

    it("publishes nothing from a sync whose job ended as it finished, and the next goes on", async () => {
      const w = await ledgerWorld(database);
      writes.paths = [];
      watchWriters();
      service.rows = service.rows.map((row) => ({ ...row, amount: Number(row.amount) * 2 }));
      const stalled = holdAfterFinish();
      const ended = new AbortController();
      const a = syncCopy(services(w, 0), w.id, { jobId: JOB_A, signal: ended.signal });
      await stalled.reached;
      ended.abort(new Error("It ran past its time limit."));
      stalled.release();
      expect(await a).toBe("unfinished");
      const after = await w.row();
      expect(after.generation).toBe(1);
      expect(after.claim).toBeNull();
      expect(await w.ask(1)).toEqual({ n: 6, total: 210 });
      expect(
        await syncCopy(services(w, 1), w.id, {
          jobId: JOB_B,
          signal: new AbortController().signal,
        }),
      ).toBe("published");
      expect(await w.ask(1)).toEqual({ n: 6, total: 420 });
      expect(await writesToPublished(w)).toEqual([]);
    });
  });
}
