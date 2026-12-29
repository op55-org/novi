import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  renameSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { eq } from "drizzle-orm";
import { afterEach, describe, expect, it, vi } from "vitest";
import { syncDatasource } from "../src/datasources/sync.ts";
import { syncCopy, tidyCopies } from "../src/datasources/synced.ts";
import { syncedCopies } from "../src/db/schema.ts";
import { CLUSTER_DATABASES, type ClusterDatabaseKind } from "./support/cluster.ts";
import {
  gateLedger,
  holdAfterFinish,
  type LedgerWorld,
  ledgerService,
  ledgerWorld,
} from "./support/ledger-cluster.ts";
import { opening } from "./support/waiting.ts";

/**
 * Who may write a synced source's copy row and its files, on two servers
 * sharing the application database and the folder of copies: every write
 * to the row holds it and is conditional on what its writer read there; a
 * file is removed only by a decision made holding the row; a publish whose
 * transaction throws is settled by the row; and what follows a publish is
 * written only while the sync that published still holds its claim. Each
 * test steps the servers through an interleaving that went wrong.
 */

const hooks = vi.hoisted(() => ({
  /** A source folder whose listing waits (tidying's, before it holds the row). */
  holdListing: null as null | { folder: string; reached: () => void; released: Promise<void> },
  /** The next publish's transaction throws once its COMMIT is made: the answer was lost. */
  loseCommitAnswer: false,
  armed: false,
  /** Writing the next published copy's declaration throws, after the rename. */
  failDeclaration: false,
  /** Called as it throws. */
  onFail: null as (() => void) | null,
}));

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...actual,
    async readdir(...args: Parameters<typeof actual.readdir>) {
      const hold = hooks.holdListing;
      if (hold && String(args[0]) === hold.folder) {
        hooks.holdListing = null;
        hold.reached();
        await hold.released;
      }
      return actual.readdir(String(args[0]));
    },
    async rename(from: string, to: string) {
      await actual.rename(from, to);
      if (
        hooks.loseCommitAnswer &&
        String(from).includes("/work-") &&
        String(to).includes("/copy-")
      ) {
        hooks.loseCommitAnswer = false;
        hooks.armed = true;
      }
    },
    async writeFile(...args: Parameters<typeof actual.writeFile>) {
      if (hooks.failDeclaration && /\/copy-[^/]*\.duckdb\.json$/.test(String(args[0]))) {
        hooks.failDeclaration = false;
        hooks.onFail?.();
        throw Object.assign(new Error("no space left on device"), { code: "ENOSPC" });
      }
      return actual.writeFile(...args);
    },
  };
});

vi.mock("../src/db/transactions.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/db/transactions.ts")>();
  return {
    ...actual,
    async transaction(...args: Parameters<typeof actual.transaction>) {
      const result = await actual.transaction(...args);
      if (hooks.armed) {
        hooks.armed = false;
        // The COMMIT was made; the connection broke before its answer came.
        throw new Error("Connection terminated unexpectedly");
      }
      return result;
    },
  };
});

const JOB = (n: number) => `0193b000-0000-7000-8000-0000000000${String(n).padStart(2, "0")}`;
const signal = () => new AbortController().signal;

let world: LedgerWorld | null = null;
afterEach(async () => {
  vi.restoreAllMocks();
  hooks.holdListing = null;
  hooks.loseCommitAnswer = false;
  hooks.armed = false;
  hooks.failDeclaration = false;
  hooks.onFail = null;
  await world?.stop();
  world = null;
});

async function startWorld(database: ClusterDatabaseKind): Promise<LedgerWorld> {
  world = await ledgerWorld(database);
  return world;
}

/** Holds the listing of `folder` (tidying's) until `release`. */
function holdListingOf(folder: string): { reached: Promise<void>; release: () => void } {
  const reached = opening();
  const released = opening();
  hooks.holdListing = { folder, reached: reached.open, released: released.promise };
  return { reached: reached.promise, release: released.open };
}

/** Sets a file, what is kept beside it, and its temporary folder's files `hours` back. */
function age(folder: string, stem: string, hours: number, only?: string[]): void {
  const then = new Date(Date.now() - hours * 3_600_000);
  const base = join(folder, stem);
  const paths = only ?? [base, `${base}.json`, `${base}.wal`, `${base}.tmp`];
  if (only === undefined && existsSync(`${base}.tmp`)) {
    for (const entry of readdirSync(`${base}.tmp`)) paths.push(join(`${base}.tmp`, entry));
  }
  for (const path of paths) if (existsSync(path)) utimesSync(path, then, then);
}

const listing = (folder: string) => readdirSync(folder).sort();

for (const database of CLUSTER_DATABASES) {
  describe(`who writes a synced source's copy, on ${database}`, () => {
    it("tidying leaves a working copy a sync adopted while tidying listed its folder", async () => {
      const w = await startWorld(database);
      // A pass an administrator stopped after its first batch: its working copy kept, its claim let go.
      ledgerService.rows.push({ id: 7, amount: 70 });
      const firstGate = gateLedger();
      const first = syncCopy(w.services(0), w.id, { jobId: JOB(1), signal: signal() });
      await firstGate.reached;
      await w.on.db
        .update(syncedCopies)
        .set({ stopJobId: JOB(1) })
        .where(eq(syncedCopies.datasourceId, w.id));
      expect(await first).toBe("unfinished");
      ledgerService.gate = null;
      const stopped = await w.row();
      expect(stopped.claim).toBeNull();
      // Stopped long ago: its file, log, and temporary files are old.
      age(w.folder, stopped.working?.file ?? "", 3);
      // Server 1 tidies, and is slow to list the folder; meanwhile server 0 adopts the working copy.
      const listingHeld = holdListingOf(w.folder);
      const tidying = tidyCopies(w.services(1));
      await listingHeld.reached;
      const secondGate = gateLedger();
      const second = syncCopy(w.services(0), w.id, { jobId: JOB(2), signal: signal() });
      await secondGate.reached;
      const adopted = (await w.row()).working?.file ?? "";
      expect(adopted).not.toBe(stopped.working?.file);
      // Renamed, it keeps its age: the claim in its name is the row's, so tidying keeps it.
      expect(Date.now() - statSync(join(w.folder, adopted)).mtimeMs).toBeGreaterThan(3_000_000);
      listingHeld.release();
      await tidying;
      expect(existsSync(join(w.folder, adopted))).toBe(true);
      secondGate.release();
      expect(await second).toBe("published");
      expect(await w.ask(1)).toEqual({ n: 7, total: 280 });
    });

    it("tidying removes a working copy no sync holds only once it and its log have not changed for a while", async () => {
      const w = await startWorld(database);
      const published = (await w.row()).file ?? "";
      // A working copy of a claim the row does not hold: its server died, or stalled and lost it.
      const abandoned = "work-0a0b0c0d0e0f.duckdb";
      copyFileSync(join(w.folder, published), join(w.folder, abandoned));
      writeFileSync(join(w.folder, `${abandoned}.wal`), "written to of late");
      mkdirSync(join(w.folder, `${abandoned}.tmp`));
      writeFileSync(join(w.folder, `${abandoned}.tmp`, "spill"), "spilled");
      const spill = join(w.folder, `${abandoned}.tmp`, "spill");
      // Its file and temporary files are old, but its log was written to just now: a writer may
      // still be at it.
      age(w.folder, abandoned, 3, [
        join(w.folder, abandoned),
        join(w.folder, `${abandoned}.tmp`),
        spill,
      ]);
      await tidyCopies(w.services(1));
      expect(existsSync(join(w.folder, abandoned))).toBe(true);
      // Its log is old too, but a file in its temporary folder was just written.
      age(w.folder, abandoned, 3, [join(w.folder, `${abandoned}.wal`)]);
      utimesSync(spill, new Date(), new Date());
      await tidyCopies(w.services(1));
      expect(existsSync(join(w.folder, abandoned))).toBe(true);
      age(w.folder, abandoned, 3);
      await tidyCopies(w.services(1));
      expect(listing(w.folder).filter((entry) => entry.startsWith(abandoned))).toEqual([]);
      // What the row names stays, however old.
      age(w.folder, published, 3);
      await tidyCopies(w.services(1));
      expect(existsSync(join(w.folder, published))).toBe(true);
      expect(await w.ask(0)).toEqual({ n: 6, total: 210 });
    });

    it("tidying keeps a working copy of the claim the row holds, though the row does not name it yet", async () => {
      const w = await startWorld(database);
      const held = gateLedger();
      ledgerService.rows.push({ id: 7, amount: 70 });
      const pass = syncCopy(w.services(0), w.id, { jobId: JOB(11), signal: signal() });
      await held.reached;
      const working = (await w.row()).working?.file ?? "";
      // As between taking the claim and recording the working copy it begins.
      await w.on.db
        .update(syncedCopies)
        .set({ working: null })
        .where(eq(syncedCopies.datasourceId, w.id));
      age(w.folder, working, 3);
      await tidyCopies(w.services(1));
      expect(existsSync(join(w.folder, working))).toBe(true);
      held.release();
      await pass.catch(() => undefined);
    });

    it("tidying writes the list of superseded copies back only as it read it, holding the row", async () => {
      const w = await startWorld(database);
      const before = (await w.row()).file ?? "";
      await w.on.db
        .update(syncedCopies)
        .set({
          superseded: {
            version: 1,
            files: [
              { file: "copy-gone.duckdb", at: new Date(Date.now() - 86_400_000).toISOString() },
            ],
          },
        })
        .where(eq(syncedCopies.datasourceId, w.id));
      // A file no row names makes tidying look at it, and wait there, holding the row.
      writeFileSync(join(w.folder, "stray"), "");
      const inside = holdListingOf(join(w.folder, "stray.tmp"));
      const tidying = tidyCopies(w.services(1));
      await inside.reached;
      ledgerService.rows = ledgerService.rows.map((row) => ({
        ...row,
        amount: Number(row.amount) * 2,
      }));
      // A publish meanwhile waits for the row; given a moment, it would have gone ahead.
      const publishing = syncCopy(w.services(0), w.id, { jobId: JOB(12), signal: signal() });
      await new Promise((resolve) => setTimeout(resolve, 1_000));
      inside.release();
      await tidying;
      expect(await publishing).toBe("published");
      const after = await w.row();
      expect(after.superseded.files.map((entry) => entry.file)).toEqual([before]);
    });

    it("tidying keeps the copy a publish superseded while tidying listed its folder", async () => {
      const w = await startWorld(database);
      const before = (await w.row()).file ?? "";
      // An entry old enough to go, so tidying writes the list back.
      await w.on.db
        .update(syncedCopies)
        .set({
          superseded: {
            version: 1,
            files: [
              { file: "copy-gone.duckdb", at: new Date(Date.now() - 86_400_000).toISOString() },
            ],
          },
        })
        .where(eq(syncedCopies.datasourceId, w.id));
      const listingHeld = holdListingOf(w.folder);
      const tidying = tidyCopies(w.services(1));
      await listingHeld.reached;
      ledgerService.rows = ledgerService.rows.map((row) => ({
        ...row,
        amount: Number(row.amount) * 2,
      }));
      expect(await syncCopy(w.services(0), w.id, { jobId: JOB(3), signal: signal() })).toBe(
        "published",
      );
      listingHeld.release();
      await tidying;
      const after = await w.row();
      expect(after.superseded.files.map((entry) => entry.file)).toEqual([before]);
      // The copy before stays until no run can still be reading it, however old its file.
      age(w.folder, before, 3);
      await tidyCopies(w.services(1));
      expect(existsSync(join(w.folder, before))).toBe(true);
      expect(await w.ask(1)).toEqual({ n: 6, total: 420 });
    });

    it("a publish whose COMMIT was made but whose answer was lost is a publish", async () => {
      const w = await startWorld(database);
      ledgerService.rows = ledgerService.rows.map((row) => ({
        ...row,
        amount: Number(row.amount) * 100,
      }));
      hooks.loseCommitAnswer = true;
      expect(await syncCopy(w.services(0), w.id, { jobId: JOB(4), signal: signal() })).toBe(
        "published",
      );
      const after = await w.row();
      expect(after.generation).toBe(2);
      expect(after.claim).toBeNull();
      expect(existsSync(join(w.folder, after.file ?? ""))).toBe(true);
      expect(existsSync(join(w.folder, `${after.file}.json`))).toBe(true);
      expect(await w.ask(0)).toEqual({ n: 6, total: 21_000 });
      expect(await w.ask(1)).toEqual({ n: 6, total: 21_000 });
      expect(await syncCopy(w.services(1), w.id, { jobId: JOB(5), signal: signal() })).toBe(
        "published",
      );
      expect((await w.row()).generation).toBe(3);
    });

    it("a publish whose transaction failed puts its file back, and the next sync goes on with it", async () => {
      const w = await startWorld(database);
      const before = await w.row();
      ledgerService.rows = ledgerService.rows.map((row) => ({
        ...row,
        amount: Number(row.amount) * 3,
      }));
      hooks.failDeclaration = true;
      await expect(
        syncCopy(w.services(0), w.id, { jobId: JOB(6), signal: signal() }),
      ).rejects.toThrow(/no space left/);
      const failed = await w.row();
      expect(failed.file).toBe(before.file);
      expect(failed.lastRun?.outcome).toBe("failed");
      // Its working copy is under its own name again, and no copy-… file is left beside the row's.
      expect(existsSync(join(w.folder, failed.working?.file ?? ""))).toBe(true);
      expect(listing(w.folder).filter((entry) => entry.startsWith("copy-"))).toEqual(
        [before.file, `${before.file}.json`].sort(),
      );
      expect(await w.ask(1)).toEqual({ n: 6, total: 210 });
      expect(await syncCopy(w.services(1), w.id, { jobId: JOB(7), signal: signal() })).toBe(
        "published",
      );
      expect(await w.ask(0)).toEqual({ n: 6, total: 630 });
    });

    it("a publish that failed where the row cannot be read renames nothing, and the next sync settles it", async () => {
      const w = await startWorld(database);
      const before = await w.row();
      ledgerService.rows = ledgerService.rows.map((row) => ({
        ...row,
        amount: Number(row.amount) * 4,
      }));
      hooks.failDeclaration = true;
      const db = w.services(0).db;
      // The database is out of reach as the publish fails: the row cannot be read to decide. Every
      // read of the copies fails, for a server's own may come between.
      let refused = 0;
      const select = db.select.bind(db) as (...fields: unknown[]) => ReturnType<typeof db.select>;
      hooks.onFail = () => {
        vi.spyOn(db, "select").mockImplementation(((...fields: unknown[]) => {
          const reading = select(...fields);
          const from = reading.from.bind(reading);
          return Object.assign(reading, {
            from(table: Parameters<typeof from>[0]) {
              if (table !== syncedCopies) return from(table);
              refused++;
              throw new Error("Connection terminated unexpectedly");
            },
          });
        }) as typeof db.select);
      };
      await expect(
        syncCopy(w.services(0), w.id, { jobId: JOB(13), signal: signal() }),
      ).rejects.toThrow(/no space left/);
      vi.restoreAllMocks();
      expect(refused).toBeGreaterThan(0);
      // Renamed and not put back: nothing is renamed on what the row might say.
      const orphans = listing(w.folder).filter(
        (entry) => entry.startsWith("copy-") && entry.endsWith(".duckdb") && entry !== before.file,
      );
      expect(orphans).toHaveLength(1);
      expect((await w.row()).file).toBe(before.file);
      expect(await w.ask(1)).toEqual({ n: 6, total: 210 });
      expect(await syncCopy(w.services(1), w.id, { jobId: JOB(14), signal: signal() })).toBe(
        "published",
      );
      expect(await w.ask(0)).toEqual({ n: 6, total: 840 });
      const orphan = orphans[0] ?? "";
      age(w.folder, orphan, 3);
      await tidyCopies(w.services(0));
      expect(listing(w.folder).filter((entry) => entry.startsWith(orphan))).toEqual([]);
    });

    for (const state of ["not renamed", "renamed", "renamed and described"] as const) {
      it(`a sync that stopped before the row named its copy, ${state}, is settled by the next to take the claim`, async () => {
        const w = await startWorld(database);
        const before = await w.row();
        ledgerService.rows = ledgerService.rows.map((row) => ({
          ...row,
          amount: Number(row.amount) * 5,
        }));
        // Server 0 reads everything and stops for good before its publish is in the row.
        const stalled = holdAfterFinish();
        const dead = syncCopy(w.services(0), w.id, { jobId: JOB(8), signal: signal() });
        await stalled.reached;
        const working = (await w.row()).working?.file ?? "";
        const orphan = "copy-0f0e0d0c0b0a.duckdb";
        if (state !== "not renamed") {
          // As its publish's transaction does, before the row: renamed, then described.
          renameSync(join(w.folder, working), join(w.folder, orphan));
        }
        if (state === "renamed and described") {
          writeFileSync(join(w.folder, `${orphan}.json`), "{}");
        }
        // Its lease ran out: server 1 takes the sync over, and publishes.
        expect(await syncCopy(w.services(1), w.id, { jobId: JOB(9), signal: signal() })).toBe(
          "published",
        );
        const after = await w.row();
        expect(after.generation).toBe(before.generation + 1);
        expect(await w.ask(0)).toEqual({ n: 6, total: 1050 });
        // What no row names goes once old; what it names stays.
        for (const stem of [working, orphan]) age(w.folder, stem, 3);
        await tidyCopies(w.services(0));
        const left = listing(w.folder);
        expect(left.filter((entry) => entry.startsWith(working))).toEqual([]);
        expect(left).not.toContain(orphan);
        expect(left).not.toContain(`${orphan}.json`);
        expect(left).toContain(after.file);
        expect(left).toContain(before.file);
        // Server 0 wakes: it lost its claim, and writes nothing.
        stalled.release();
        expect(await dead).toBe("unfinished");
        expect(await w.row()).toMatchObject({ generation: after.generation, file: after.file });
        expect(await w.ask(1)).toEqual({ n: 6, total: 1050 });
      });
    }

    it("a server whose sync was taken after it published reads no tables and writes nothing over the sync that took it", async () => {
      const w = await startWorld(database);
      ledgerService.rows = ledgerService.rows.map((row) => ({
        ...row,
        amount: Number(row.amount) * 7,
      }));
      // Server 0 publishes, and is slow to begin reading the copy's tables.
      const slow = opening();
      const reached = opening();
      let wrote: boolean | null = null;
      const zero = syncCopy(w.services(0), w.id, {
        jobId: JOB(10),
        signal: signal(),
        afterPublish: async (hold) => {
          reached.open();
          await slow.promise;
          await syncDatasource(w.services(0), w.id, { hold });
          wrote = (await w.source()).status !== "running";
        },
      });
      await reached.promise;
      // Its lease ran out: server 1 takes the sync over and is mid-pass.
      const held = gateLedger();
      const one = syncCopy(w.services(1), w.id, {
        jobId: JOB(10),
        signal: signal(),
        afterPublish: (hold) => syncDatasource(w.services(1), w.id, { hold }),
      });
      await held.reached;
      const during = { row: await w.row(), source: await w.source() };
      expect(during.source.status).toBe("running");
      // Server 0 reads its tables now: under a claim it no longer holds, it records nothing.
      slow.open();
      expect(await zero).toBe("published");
      expect(wrote).toBe(false);
      expect(await w.source()).toEqual(during.source);
      expect((await w.row()).claim).toBe(during.row.claim);
      // Server 1 publishes and reads its tables.
      held.release();
      expect(await one).toBe("published");
      expect(await w.source()).toMatchObject({ status: "ok", progress: null });
      expect((await w.row()).claim).toBeNull();
    });
  });
}
