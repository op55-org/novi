import { existsSync, truncateSync } from "node:fs";
import { join } from "node:path";
import { and, eq } from "drizzle-orm";
import { afterEach, describe, expect, it, vi } from "vitest";
import { syncKey } from "../src/datasources/sync.ts";
import { stopCopySync, syncCopy, tidyCopies } from "../src/datasources/synced.ts";
import { dataSources, jobs, syncedCopies } from "../src/db/schema.ts";
import { WouldRepeat } from "../src/jobs/queue.ts";
import { CLUSTER_DATABASES, type ClusterDatabaseKind } from "./support/cluster.ts";
import {
  gateLedger,
  holdAfterFinish,
  type LedgerWorld,
  ledgerService,
  ledgerWorld,
} from "./support/ledger-cluster.ts";
import { databaseNow, JOB, listing, ownFolder, queued, signal } from "./support/own-disks.ts";
import { waitFor } from "./support/waiting.ts";

/**
 * What may still happen between reading the last of the service and
 * publishing, on two servers that share the application database and the
 * folder of copies: where working copies are written in that folder, and
 * where each server writes its own on its own disk.
 */

let world: LedgerWorld | null = null;
afterEach(async () => {
  vi.restoreAllMocks();
  await world?.stop();
  world = null;
});

async function startWorld(database: ClusterDatabaseKind, ownDisks: boolean): Promise<LedgerWorld> {
  world = await ledgerWorld(database, { ownDisks });
  return world;
}

/** Where a server writes its working copies. */
const workFolder = async (w: LedgerWorld, server: number) =>
  w.disks.length === 0 ? w.folder : ownFolder(w, server);

/**
 * The job `id`, being run, given to another run, as the queue does once its
 * lease has run out: the run under way has yet to notice, and the other to
 * take the copy's claim.
 */
async function givenAway(w: LedgerWorld, id: string): Promise<void> {
  const given = await w.on.db
    .update(jobs)
    .set({ claimToken: "another run's", lockedBy: "another server", attempts: 2 })
    .where(and(eq(jobs.id, id), eq(jobs.status, "running")))
    .returning({ id: jobs.id });
  expect(given).toHaveLength(1);
}

/** Runs the job `id` to its end as the run it was given to (`givenAway`), on whichever server may take it. */
async function runByTheOther(w: LedgerWorld, id: string): Promise<void> {
  await w.on.db
    .update(jobs)
    .set({ status: "queued", claimToken: null, lockedBy: null, attempts: 1 })
    .where(eq(jobs.id, id));
  if (!(await w.services(1).jobs.runNext())) await w.services(0).jobs.runNext();
  const [job] = await w.on.db.select().from(jobs).where(eq(jobs.id, id));
  expect(job).toMatchObject({ status: "done", attempts: 2 });
}

// Each place on one database, and both databases: neither says anything of the other.
for (const { database, ownDisks } of [
  { database: "pglite" as const, ownDisks: false },
  { database: CLUSTER_DATABASES.at(-1) ?? "pglite", ownDisks: true },
]) {
  const where = ownDisks ? "on its own disk" : "in the shared folder";
  describe(`a finished copy ${where}, on ${database}`, () => {
    it("is not published once an administrator asked to stop, however late", async () => {
      const w = await startWorld(database, ownDisks);
      const before = listing(w.folder);
      ledgerService.rows.push({ id: 7, amount: 70 });
      const finished = holdAfterFinish();
      const pass = syncCopy(w.services(0), w.id, { jobId: JOB(1), signal: signal() });
      await finished.reached;
      await w.on.db
        .update(syncedCopies)
        .set({ stopJobId: JOB(1) })
        .where(eq(syncedCopies.datasourceId, w.id));
      finished.release();
      expect(await pass).toBe("unfinished");
      expect(await w.row()).toMatchObject({
        generation: 1,
        claim: null,
        stopJobId: null,
        working: null,
        lastRun: { outcome: "stopped" },
      });
      // As any stopped sync: the next goes on at the source's interval.
      const { status, progress } = await w.source();
      expect({ status, stoppedBy: progress?.stoppedBy }).toEqual({
        status: "incomplete",
        stoppedBy: "requested",
      });
      expect(listing(w.folder)).toEqual(before);
      expect(listing(await workFolder(w, 0))).toEqual(ownDisks ? [] : before);
      expect(await w.ask(1)).toEqual({ n: 6, total: 210 });
      expect(await syncCopy(w.services(1), w.id, { jobId: JOB(2), signal: signal() })).toBe(
        "published",
      );
      expect(await w.ask(1)).toEqual({ n: 7, total: 280 });
    });

    it("is published once by a job another run was given, by the run that has it", async () => {
      const w = await startWorld(database, ownDisks);
      const { lastRun } = await w.row();
      ledgerService.rows.push({ id: 7, amount: 70 });
      const id = await queued(w);
      const finished = holdAfterFinish();
      const first = w.services(0).jobs.runNext();
      await finished.reached;
      await givenAway(w, id);
      finished.release();
      expect(await first).toBe(true);
      // It neither published nor said how the sync ended, and let the copy go.
      expect(await w.row()).toMatchObject({ generation: 1, claim: null, lastRun });
      expect(await w.ask(1)).toEqual({ n: 6, total: 210 });
      await runByTheOther(w, id);
      expect(await w.row()).toMatchObject({ generation: 2, lastRun: { outcome: "published" } });
      expect(await w.ask(0)).toEqual({ n: 7, total: 280 });
    });

    it.each(["while it is read", "once it is finished"])(
      "leaves a stop asked for %s to the run that has the job",
      async (when) => {
        const w = await startWorld(database, ownDisks);
        ledgerService.rows.push({ id: 7, amount: 70 });
        const id = await queued(w);
        const held = when === "once it is finished" ? holdAfterFinish() : gateLedger();
        const first = w.services(0).jobs.runNext();
        await held.reached;
        await givenAway(w, id);
        await stopCopySync(w.services(1), w.id, syncKey(w.id));
        // One still reading sees the stop by itself, within a second.
        if (when === "once it is finished") held.release();
        expect(await first).toBe(true);
        ledgerService.gate = null;
        expect(await w.row()).toMatchObject({ generation: 1, claim: null, stopJobId: id });

        await runByTheOther(w, id);
        expect(await w.row()).toMatchObject({
          generation: 1,
          stopJobId: null,
          lastRun: { outcome: "stopped" },
        });
        expect((await w.source()).progress?.stoppedBy).toBe("requested");
        expect(await w.ask(1)).toEqual({ n: 6, total: 210 });
      },
    );

    it("is not begun by a run that no longer has the job", async () => {
      const w = await startWorld(database, ownDisks);
      const [row, source] = [await w.row(), await w.source()];
      const options = { jobId: JOB(1), holdsJob: async () => false, signal: signal() };
      expect(await syncCopy(w.services(0), w.id, options)).toBe("unfinished");
      expect(await w.row()).toEqual(row);
      expect(await w.source()).toEqual(source);
    });

    it("is watched for a stop until it is published, not only while it is read", async () => {
      const w = await startWorld(database, ownDisks);
      ledgerService.rows.push({ id: 7, amount: 70 });
      const finished = holdAfterFinish();
      const pass = syncCopy(w.services(0), w.id, { jobId: JOB(1), signal: signal() });
      await finished.reached;
      // Still written each second, by what looks whether it was asked to stop.
      await w.on.db.update(dataSources).set({ syncProgress: null }).where(eq(dataSources.id, w.id));
      await waitFor(async () => (await w.source()).progress !== null, "the next progress");
      finished.release();
      expect(await pass).toBe("published");
    });

    it("keeps the copy before for readers from when it is replaced, by the database's clock", async () => {
      const w = await startWorld(database, ownDisks);
      const before = (await w.row()).file ?? "";
      ledgerService.rows.push({ id: 7, amount: 70 });
      const finished = holdAfterFinish();
      // A server whose own clock is an hour behind the database's.
      const slow = { now: () => new Date(Date.now() - 3_600_000) };
      const pass = syncCopy({ ...w.services(0), clock: slow }, w.id, {
        jobId: JOB(1),
        signal: signal(),
      });
      await finished.reached;
      // Readers begin on the copy before until the next is published, however long that takes.
      await new Promise((resolve) => setTimeout(resolve, 200));
      const stillRead = await databaseNow(w);
      finished.release();
      expect(await pass).toBe("published");
      const [retired] = (await w.row()).superseded.files;
      expect(retired?.file).toBe(before);
      expect(Date.parse(retired?.at ?? "")).toBeGreaterThanOrEqual(stillRead);
      // Nor does one whose clock is ahead remove it early.
      const fast = { now: () => new Date(Date.now() + 3 * 3_600_000) };
      await tidyCopies({ ...w.services(1), clock: fast });
      expect(existsSync(join(w.folder, before))).toBe(true);
    });

    it("is held to the source's largest copy, as large as closing it made it", async () => {
      const w = await startWorld(database, ownDisks);
      const before = listing(w.folder);
      await w.on.db.update(dataSources).set({ copyLimitGb: 1 }).where(eq(dataSources.id, w.id));
      ledgerService.rows.push({ id: 7, amount: 70 });
      const finished = holdAfterFinish();
      const pass = syncCopy(w.services(0), w.id, { jobId: JOB(1), signal: signal() }).then(
        (outcome) => outcome,
        (error: unknown) => error,
      );
      await finished.reached;
      const { working } = await w.row();
      // Its last statements and the log folded in: a file with a hole, which takes no room.
      truncateSync(join(await workFolder(w, 0), working?.file ?? ""), 1024 ** 3 + 1);
      finished.release();
      expect(await pass).toBeInstanceOf(WouldRepeat);
      expect((await w.source()).status).toBe("failed");
      expect((await w.row()).working).toBeNull();
      expect(listing(w.folder)).toEqual(before);
      expect(listing(await workFolder(w, 0))).toEqual(ownDisks ? [] : before);
      expect(await w.ask(1)).toEqual({ n: 6, total: 210 });
    });
  });
}
