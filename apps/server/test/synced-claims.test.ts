import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { basename, join } from "node:path";
import { WorkingCopy } from "@novi/connectors";
import { eq } from "drizzle-orm";
import { afterEach, describe, expect, it, vi } from "vitest";
import { syncCopy } from "../src/datasources/synced.ts";
import { dataSources, syncedCopies } from "../src/db/schema.ts";
import { CLUSTER_DATABASES } from "./support/cluster.ts";
import {
  gateLedger as gate,
  holdAfterFinish,
  type LedgerWorld,
  ledgerService as service,
  ledgerWorld as startLedgerWorld,
} from "./support/ledger-cluster.ts";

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

const JOB_A = "0193b000-0000-7000-8000-00000000000a";
const JOB_B = "0193b000-0000-7000-8000-00000000000b";

let world: LedgerWorld | null = null;
afterEach(async () => {
  vi.restoreAllMocks();
  await world?.stop();
  world = null;
});

async function ledgerWorld(database: "pglite" | "postgres"): Promise<LedgerWorld> {
  world = await startLedgerWorld(database);
  return world;
}

const services = (w: LedgerWorld, server: number) => w.services(server);

/** Records every file a working copy's writer opens: the one way anything opens a copy to write. */
function watchWriters(): void {
  const open = WorkingCopy.open.bind(WorkingCopy);
  vi.spyOn(WorkingCopy, "open").mockImplementation(async (options) => {
    writes.paths.push({ how: "duckdb", path: options.file });
    return open(options);
  });
}

const digest = (path: string) => createHash("sha256").update(readFileSync(path)).digest("hex");

/** Every path written that was a copy questions read (`copy-…`), as anything but its making. */
async function writesToPublished(w: LedgerWorld): Promise<{ how: string; path: string }[]> {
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
