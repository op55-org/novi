import { existsSync, readdirSync, truncateSync, utimesSync } from "node:fs";
import { join } from "node:path";
import { WorkingCopy } from "@novi/connectors";
import { datasourceRoutes } from "@novi/core";
import { and, eq, sql } from "drizzle-orm";
import { afterEach, describe, expect, it, vi } from "vitest";
import { queueSync, syncKey } from "../src/datasources/sync.ts";
import { installationId } from "../src/datasources/sync-folder.ts";
import { stopCopySync, syncCopy, tidyCopies } from "../src/datasources/synced.ts";
import { rowsOf } from "../src/db/database.ts";
import { interval } from "../src/db/now.ts";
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

/**
 * Two servers that share the application database and the folder of
 * copies, each writing its working copies on a disk of its own
 * (`NOVI_SYNC_WORK_DIR`): no database is written in the shared folder, a
 * round stays on the server that has its working copy while that server is
 * up, and begins again, saying so, once it is not. And, there and in the
 * shared folder, what may still happen between reading the last of the
 * service and publishing.
 */

const JOB = (n: number) => `0193b000-0000-7000-8000-0000000000${String(n).padStart(2, "0")}`;
const signal = () => new AbortController().signal;
const BEGAN_AGAIN =
  "The sync before this one left no working copy this server can go on with, so this one began again.";

let world: LedgerWorld | null = null;
afterEach(async () => {
  vi.restoreAllMocks();
  await world?.stop();
  world = null;
});

async function startWorld(database: ClusterDatabaseKind, ownDisks = true): Promise<LedgerWorld> {
  world = await ledgerWorld(database, { ownDisks });
  return world;
}

/** Where a server writes its working copies. */
const workFolder = async (w: LedgerWorld, server: number) =>
  w.disks.length === 0 ? w.folder : ownFolder(w, server);

const databaseNow = async (w: LedgerWorld): Promise<number> => {
  const [row] = rowsOf(await w.on.db.execute(sql`select clock_timestamp()::text as now`));
  return Date.parse(String(row?.now));
};

/** The source's folder on a server's own disk. */
const ownFolder = async (w: LedgerWorld, server: number) =>
  join(w.disks[server] ?? "", await installationId(w.on.db), w.id);

const listing = (folder: string) => (existsSync(folder) ? readdirSync(folder).sort() : []);

/** The published copy's files, which alone belong in the shared folder; copies before it left out. */
async function published(w: LedgerWorld): Promise<string[]> {
  const row = await w.row();
  const before = row.superseded.files.flatMap(({ file }) => [file, `${file}.json`]);
  expect(listing(w.folder).filter((entry) => !before.includes(entry))).toEqual([
    row.file,
    `${row.file}.json`,
  ]);
  return listing(w.folder);
}

/** A pass on server 0 an administrator stopped after its first batch: its working copy kept. */
async function stoppedPass(w: LedgerWorld): Promise<void> {
  const gate = gateLedger();
  const pass = syncCopy(w.services(0), w.id, { jobId: JOB(1), signal: signal() });
  await gate.reached;
  await w.on.db
    .update(syncedCopies)
    .set({ stopJobId: JOB(1) })
    .where(eq(syncedCopies.datasourceId, w.id));
  expect(await pass).toBe("unfinished");
  ledgerService.gate = null;
  const { working, claim } = await w.row();
  expect(claim).toBeNull();
  expect(working?.server).toBe(w.services(0).membership?.id);
  expect(listing(await ownFolder(w, 0))).toContain(working?.file);
}

/**
 * As `minutes` later, for what the servers' wait for each other counts
 * from: the job's queueing and the last pass's end, and with `seenAt` when
 * the server that has the working copy was last known to be up.
 */
async function waited(
  w: LedgerWorld,
  minutes: number,
  of: { leftAt?: boolean; seenAt?: boolean } = {},
): Promise<void> {
  const ms = minutes * 60_000;
  await w.on.db
    .update(jobs)
    .set({ createdAt: sql`${jobs.createdAt} - ${interval(ms)}` })
    .where(eq(jobs.dedupeKey, syncKey(w.id)));
  const { working } = await w.row();
  if (!working?.leftAt || !working.seenAt) return;
  const before = (at: string) => new Date(Date.parse(at) - ms).toISOString();
  await w.on.db
    .update(syncedCopies)
    .set({
      working: {
        ...working,
        leftAt: of.leftAt === false ? working.leftAt : before(working.leftAt),
        seenAt: of.seenAt === true ? before(working.seenAt) : working.seenAt,
      },
    })
    .where(eq(syncedCopies.datasourceId, w.id));
}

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

async function queued(w: LedgerWorld): Promise<string> {
  const id = await queueSync(w.services(1), w.on.db, w.id);
  if (id === null) throw new Error("A sync was queued already.");
  return id;
}

for (const database of CLUSTER_DATABASES) {
  describe(`working copies on each server's own disk, on ${database}`, () => {
    it("are made there and put in the shared folder finished", async () => {
      const opened: string[] = [];
      const open = WorkingCopy.open.bind(WorkingCopy);
      vi.spyOn(WorkingCopy, "open").mockImplementation(async (options, ...rest) => {
        opened.push(options.file);
        return open(options, ...rest);
      });
      const w = await startWorld(database);
      await published(w);
      expect(await w.ask(0)).toEqual({ n: 6, total: 210 });
      expect(await w.ask(1)).toEqual({ n: 6, total: 210 });

      ledgerService.rows.push({ id: 7, amount: 70 });
      const next = await syncCopy(w.services(1), w.id, { jobId: JOB(1), signal: signal() });
      expect(next).toBe("published");
      await published(w);
      expect(await w.ask(0)).toEqual({ n: 7, total: 280 });
      expect(await w.ask(1)).toEqual({ n: 7, total: 280 });
      expect((await w.row()).lastRun?.note).toBeUndefined();

      const own = [await ownFolder(w, 0), await ownFolder(w, 1)];
      expect(opened.map((file) => own.findIndex((folder) => file.startsWith(folder)))).toEqual([
        0, 1,
      ]);
      // Nothing is left on either disk.
      expect(own.map(listing)).toEqual([[], []]);
    });

    it("go on where they are, however the other server's polls fall", async () => {
      const w = await startWorld(database);
      ledgerService.rows.push({ id: 7, amount: 70 });
      await stoppedPass(w);
      const [row, source] = [await w.row(), await w.source()];

      const id = await queued(w);
      const left = async () => {
        // Just before each of the first server's, as a server started half a second earlier looks.
        for (let poll = 0; poll < 3; poll++) expect(await w.services(1).jobs.runNext()).toBe(false);
        const [job] = await w.on.db.select().from(jobs).where(eq(jobs.id, id));
        expect(job).toMatchObject({ status: "queued", attempts: 0 });
      };
      await left();
      // An administrator reads that it waits, whichever server answers.
      for (const server of [0, 1]) {
        const { sync } = await w.on
          .client(server, "admin")
          .ok(datasourceRoutes.get, { params: { id: w.id } });
        expect(sync).toMatchObject({ status: "incomplete", queued: true });
      }
      await waited(w, 14);
      await left();
      // A job queued long before its last pass ended (a second attempt) is as much the server's.
      await waited(w, 60, { leftAt: false });
      await left();
      // It did nothing: the source and its copy are as the pass before left them.
      const { working } = await w.row();
      const times = { leftAt: null, seenAt: null };
      expect({ ...working, ...times }).toEqual({ ...row.working, ...times });
      expect(await w.source()).toEqual(source);
      expect(listing(await ownFolder(w, 1))).toEqual([]);

      expect(await w.services(0).jobs.runNext()).toBe(true);
      const after = await w.row();
      expect(after.generation).toBe(2);
      expect(after.lastRun).toMatchObject({ outcome: "published" });
      // Begun again it would be as of now, and say so.
      expect(after.lastRun?.note).toBeUndefined();
      expect(after.asOf?.toISOString()).toBe(row.working?.startedAt);
      expect(await w.ask(1)).toEqual({ n: 7, total: 280 });
      const { datasources } = await w.on.client(1, "admin").ok(datasourceRoutes.list, {});
      const listed = datasources.find((each) => each.id === w.id);
      expect(listed?.sync).toMatchObject({ status: "ok" });
      expect(listed?.sync).not.toHaveProperty("queued");
    });

    it("begin again on another server once theirs is gone, not merely paused, and say so", async () => {
      const w = await startWorld(database);
      ledgerService.rows.push({ id: 7, amount: 70 });
      await stoppedPass(w);
      const { working } = await w.row();
      await queued(w);
      // The wait counts from when the first was last up, not from when the job was queued:
      // while it is, it says so again.
      await waited(w, 3, { seenAt: true });
      await vi.waitFor(async () => {
        const seenAt = (await w.row()).working?.seenAt ?? "";
        expect(Date.parse(seenAt)).toBeGreaterThan((await databaseNow(w)) - 10_000);
      }, 20_000);
      expect(await w.services(1).jobs.runNext()).toBe(false);

      // A server paused past its lease has no row either.
      await w.services(0).membership?.stop();
      expect(await w.services(1).jobs.runNext()).toBe(false);
      await waited(w, 1, { seenAt: true });
      expect(await w.services(1).jobs.runNext()).toBe(false);
      await waited(w, 2, { seenAt: true });
      expect(await w.services(1).jobs.runNext()).toBe(true);
      const after = await w.row();
      expect(after.generation).toBe(2);
      expect(after.lastRun).toMatchObject({ outcome: "published", note: BEGAN_AGAIN });
      expect(after.asOf?.getTime()).toBeGreaterThan(Date.parse(working?.startedAt ?? ""));
      expect(w.on.servers[1]?.logs.lines.map(({ msg }) => msg)).toContain(
        "A synced source's sync begins again: the one before left no working copy this server can go on with.",
      );
      expect(await w.ask(1)).toEqual({ n: 7, total: 280 });
      await published(w);

      // The first server, were it back on its disk, tidies what it left there once it is old.
      const folder = await ownFolder(w, 0);
      expect(listing(folder)).toContain(working?.file);
      await tidyCopies(w.services(0));
      expect(listing(folder)).toContain(working?.file);
      const then = new Date(Date.now() - 3 * 3_600_000);
      for (const entry of listing(folder)) utimesSync(join(folder, entry), then, then);
      await tidyCopies(w.services(0));
      expect(listing(folder)).toEqual([]);
      await published(w);
    });

    it("begin again on another server that has waited for theirs as long as a sync may run, in the round's own day", async () => {
      const w = await startWorld(database);
      ledgerService.rows.push({ id: 7, amount: 70 });
      await stoppedPass(w);
      const began = (await w.row()).working?.roundStartedAt;
      await queued(w);
      await waited(w, 16);
      const gate = gateLedger();
      const pass = w.services(1).jobs.runNext();
      await gate.reached;
      // Begun again, the round is as old as it was.
      const { working } = await w.row();
      expect(working?.server).toBe(w.services(1).membership?.id);
      expect(working?.roundStartedAt).toBe(began);
      gate.release();
      expect(await pass).toBe(true);
      ledgerService.gate = null;
      expect((await w.row()).lastRun).toMatchObject({ outcome: "published", note: BEGAN_AGAIN });
      expect(await w.ask(0)).toEqual({ n: 7, total: 280 });
      while (await w.services(1).jobs.runNext()) {
        // What a publish queues.
      }

      // One servers have taken from each other for a day ends as any round that old.
      ledgerService.rows.push({ id: 8, amount: 80 });
      await stoppedPass(w);
      const before = await w.row();
      if (before.working === null) throw new Error("The stopped pass kept no working copy.");
      const dayAgo = new Date(Date.now() - 25 * 3_600_000).toISOString();
      await w.on.db
        .update(syncedCopies)
        .set({ working: { ...before.working, roundStartedAt: dayAgo } })
        .where(eq(syncedCopies.datasourceId, w.id));
      await queued(w);
      await waited(w, 16);
      expect(await w.services(1).jobs.runNext()).toBe(true);
      expect((await w.source()).status).toBe("unfinished");
      expect((await w.row()).working).toBeNull();
      expect(await w.ask(0)).toEqual({ n: 7, total: 280 });
    });

    it("begin again after a server that died in a pass, and say so", async () => {
      const w = await startWorld(database);
      ledgerService.rows.push({ id: 7, amount: 70 });
      const gate = gateLedger();
      const died = new AbortController();
      const pass = syncCopy(w.services(0), w.id, { jobId: JOB(1), signal: died.signal });
      await gate.reached;
      ledgerService.gate = null;
      // Its claim never let go, another server takes the sync.
      expect(await syncCopy(w.services(1), w.id, { jobId: JOB(2), signal: signal() })).toBe(
        "published",
      );
      expect((await w.row()).lastRun).toMatchObject({ outcome: "published", note: BEGAN_AGAIN });
      died.abort(new Error("Its lease ran out."));
      expect(await pass).toBe("unfinished");
      expect(await w.ask(0)).toEqual({ n: 7, total: 280 });
    });

    it("leave nothing half copied when the server stops as it puts one in the shared folder", async () => {
      const w = await startWorld(database);
      const before = await published(w);
      ledgerService.rows.push({ id: 7, amount: 70 });
      const finished = holdAfterFinish();
      const stopping = new AbortController();
      const pass = syncCopy(w.services(0), w.id, { jobId: JOB(1), signal: stopping.signal });
      await finished.reached;
      stopping.abort(new Error("The server stopped while it ran."));
      finished.release();
      expect(await pass).toBe("unfinished");
      expect(listing(w.folder)).toEqual(before);
      const { claim, generation } = await w.row();
      expect({ claim, generation }).toEqual({ claim: null, generation: 1 });
      expect(await w.ask(1)).toEqual({ n: 6, total: 210 });

      // A finished copy cannot be gone on with: the next pass makes another.
      expect(await syncCopy(w.services(0), w.id, { jobId: JOB(2), signal: signal() })).toBe(
        "published",
      );
      expect(await w.ask(1)).toEqual({ n: 7, total: 280 });
      await published(w);
    });

    it("are finished by a pass with time for it: one that read the last late leaves it to the next", async () => {
      const w = await startWorld(database);
      ledgerService.rows.push({ id: 7, amount: 70 });
      const gate = gateLedger();
      const budgetMs = 4_000;
      const pass = syncCopy(w.services(0), w.id, { jobId: JOB(1), signal: signal(), budgetMs });
      await gate.reached;
      // Past half of its time. On a machine so busy that all of it passes, it ends no differently.
      await new Promise((resolve) => setTimeout(resolve, budgetMs / 2 + 100));
      gate.release();
      expect(await pass).toBe("unfinished");
      ledgerService.gate = null;
      const { working, claim, lastRun } = await w.row();
      expect(claim).toBeNull();
      expect(lastRun?.outcome).toBe("stopped");
      // Queued again within a minute, as any pass whose time ran out.
      expect((await w.source()).progress?.stoppedBy).toBe("time-limit");

      expect(await syncCopy(w.services(0), w.id, { jobId: JOB(2), signal: signal() })).toBe(
        "published",
      );
      // The same round: its data is as old as its first pass.
      expect((await w.row()).asOf?.toISOString()).toBe(working?.startedAt);
      expect(await w.ask(1)).toEqual({ n: 7, total: 280 });
    });
  });
}

for (const database of CLUSTER_DATABASES) {
  for (const ownDisks of [true, false]) {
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
        await w.on.db
          .update(dataSources)
          .set({ syncProgress: null })
          .where(eq(dataSources.id, w.id));
        await vi.waitFor(async () => expect((await w.source()).progress).not.toBeNull(), {
          timeout: 10_000,
          interval: 100,
        });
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
}
