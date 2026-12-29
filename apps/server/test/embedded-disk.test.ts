import childProcess, { spawnSync } from "node:child_process";
import fs from "node:fs";
import { cp, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { PGlite } from "@electric-sql/pglite";
import { sql } from "drizzle-orm";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  inject,
  it,
  vi,
} from "vitest";
import { loadConfig } from "../src/config.ts";
import { startParams } from "../src/db/buffers.ts";
import { rowsOf } from "../src/db/database.ts";
import { waitingDisk } from "../src/db/disk.ts";
import { openEmbeddedDatabase } from "../src/db/embedded.ts";
import { ensureDatabase } from "../src/db/new-database.ts";
import { openDataDirectory } from "../src/platform/data-dir.ts";
import { memoryLogger } from "../src/platform/logger.ts";
import { openRuntime } from "../src/runtime.ts";
import { mustHold, prepare, randomOf, work } from "./support/cut-saves.ts";
import { put, Recording } from "./support/power-cut.ts";

/** That an embedded database waits for the disk: what it answered as saved survives a power cut. */

const FAILING_DISK = fileURLToPath(new URL("./support/failing-disk.ts", import.meta.url));

let root: string;
/** A database made for `work`, which each test copies. */
let start: string;
let folder: string;
beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), "novi-disk-"));
  start = join(root, "start");
  await prepare(start, new Blob([await readFile(inject("template").file)]));
});
afterAll(() => rm(root, { recursive: true, force: true }));
beforeEach(async () => {
  folder = await mkdtemp(join(root, "test-"));
});
afterEach(() => {
  vi.restoreAllMocks();
  syncBuiltinESMExports();
});

/** A database of the test's own, at this path. */
async function database(within = folder): Promise<string> {
  const path = join(within, "db");
  await cp(start, path, { recursive: true });
  return path;
}

/** Watches or replaces a function of `fs`, for the library as for Novi. */
function spyOn<Name extends "fsync" | "fsyncSync" | "writeSync" | "closeSync">(name: Name) {
  const spy = vi.spyOn(fs, name);
  syncBuiltinESMExports();
  return spy;
}

const failure = Object.assign(new Error("EIO: i/o error, fsync"), { code: "EIO" });
const save = sql`insert into work_first (k) values (1)`;

describe("a power cut", () => {
  it.each([1, 2])("leaves all that was answered and no save in part (%i)", async (seed) => {
    const random = randomOf(seed);
    const path = await database();
    const recording = await Recording.of(path, join(folder, "base"));
    // Killed, and started again: what it wrote is with the system then, not on the disk.
    await work(path, recording, { saves: 5, random, leave: true });
    await work(path, recording, { saves: 10, random });
    recording.stop();
    const { events } = recording;
    const told = events.flatMap(({ kind }, at) => (kind === "note" ? [at + 1] : []));
    const behind = recording.logBehind();
    const cuts = [
      ...[0.2, 0.5, 0.8].map((at) => [told[Math.floor(told.length * at)], "none"] as const),
      ...[0.1, 0.4, 0.9].map((at) => [behind[Math.floor(behind.length * at)], "others"] as const),
      ...[1, 2, 3].map(() => [Math.ceil(random() * events.length), "some"] as const),
    ];
    for (const [at = 0, kept] of cuts) {
      const answered = events
        .slice(0, at)
        .map((event) => (event.kind === "note" ? Number(event.note) : 0));
      await mustHold(recording.cut(at, kept, random), Math.max(0, ...answered));
    }
  });

  it.each([
    ["the first start", false],
    ["one after a start that was cut off as it had made the folder", true],
  ])(
    "leaves a new installation whole once anything was saved, and able to start before: %s",
    async (_, wasMade) => {
      const disk = join(folder, "disk");
      await mkdir(disk);
      const recording = await Recording.of(disk, join(folder, "base"));
      if (wasMade) await mkdir(join(disk, "new/data"), { recursive: true });
      const opened = async (on: string) => {
        const lock = { heartbeatMs: 100, watchMs: 400, pollMs: 25 };
        const directory = await openDataDirectory(join(on, "new/data"), [], memoryLogger(), lock);
        const { databasePath: path, held, secretKeys } = directory;
        await ensureDatabase(path, held);
        const { db, close } = await openEmbeddedDatabase(path, { held });
        return {
          db,
          key: secretKeys[0]?.toString("hex"),
          close: () => close().then(() => directory.release()),
        };
      };
      const first = await opened(disk);
      await first.db.execute(sql`create table told as select 'saved' as word`);
      recording.note("saved");
      recording.stop();
      await first.close();
      const { events } = recording;
      const named = (name: string) =>
        1 + events.findIndex((event) => event.kind === "name" && event.path === name);

      const after = join(folder, "after");
      for (const [at, kept] of [
        [events.length, "none"],
        [named("new/data/secret.key"), "names"],
        [named("new/data/db"), "names"],
      ] as const) {
        await put(recording.cut(at, kept, randomOf(at)), after);
        const { db, key, close } = await opened(after);
        try {
          expect(await db.execute(sql`select count(*) from settings`)).toBeDefined();
          if (at !== events.length) continue;
          expect(key).toBe(first.key);
          expect(rowsOf(await db.execute(sql`select word from told`))).toEqual([{ word: "saved" }]);
        } finally {
          await close();
        }
      }
    },
  );

  it.each([
    ["at this start", false],
    ["at one before it, which was cut off", true],
  ])(
    "leaves what PGlite made in a folder that was there and empty, as a volume is: %s",
    async (_, wasMade) => {
      const path = join(folder, "db");
      await mkdir(path);
      const recording = await Recording.of(path, join(folder, "base"));
      if (wasMade) await (await PGlite.create(path)).close();
      const { db, close } = await openEmbeddedDatabase(path);
      await db.execute(sql`create table told as select 'saved' as word`);
      const at = recording.events.length;
      recording.stop();
      await close();
      await put(recording.cut(at, "none", Math.random), join(folder, "after"));
      const after = await openEmbeddedDatabase(join(folder, "after"));
      expect(rowsOf(await after.db.execute(sql`select word from told`))).toEqual([
        { word: "saved" },
      ]);
      await after.close();
    },
  );

  it("as it starts, leaves no lock of PostgreSQL's own that keeps it from starting", async () => {
    const path = await database();
    await writeFile(join(path, "postmaster.pid"), "");
    const { close } = await openEmbeddedDatabase(path);
    await close();
  });
});

describe("waiting for the disk", () => {
  it("has one wait serve all that was saved before it, and what only reads wait for them", async () => {
    const { db, close } = await openEmbeddedDatabase(await database());
    // The first time each makes files, which the log goes before.
    const fails = sql`select 1 / 0`;
    for (const each of [save, sql`select count(*) from work_first`]) await db.execute(each);
    await expect(db.execute(fails)).rejects.toThrow();
    await db.execute(sql`checkpoint`);
    const [aside, standingStill] = [spyOn("fsync"), spyOn("fsyncSync")];
    let letGo = () => {};
    const told: string[] = [];
    aside.mockImplementationOnce((_, done) => {
      letGo = () => done(null);
    });
    const tell = (word: string) => () => void told.push(word);
    const all = [db.execute(save).then(tell("saved"))];
    await vi.waitFor(() => expect(aside).toHaveBeenCalled());
    all.push(
      db.execute(sql`select count(*) from work_first`).then(tell("read")),
      db.execute(fails).then(tell("answered"), tell("failed")),
      ...[1, 2, 3].map(() => db.execute(save).then(tell("saved"))),
    );
    for (let turn = 0; turn < 50; turn++) await new Promise(setImmediate);
    expect(told).toEqual([]);
    letGo();
    await Promise.all(all);
    expect(told.sort()).toEqual(["failed", "read", "saved", "saved", "saved", "saved"]);
    expect(aside).toHaveBeenCalledTimes(2);
    // All is on the disk: a read asks nothing of it.
    await db.execute(sql`select count(*) from work_first`);
    expect(aside).toHaveBeenCalledTimes(2);
    expect(standingStill).not.toHaveBeenCalled();
    await close();
  });

  it("stands still for no file that a killed server left, as it starts", async () => {
    const path = await database();
    const recording = await Recording.of(path, join(folder, "base"));
    const killed = await openEmbeddedDatabase(path);
    await killed.db.execute(sql`create table told as select 'saved' as word`);
    const { events } = recording;
    const written = events.flatMap((event) => (event.kind === "write" ? [event.of] : []));
    const left = events.length;
    const standingStill = spyOn("fsyncSync");
    const { close } = await openEmbeddedDatabase(path);
    expect(fs.readdirSync(path, { recursive: true }).length).toBeGreaterThan(500);
    expect(standingStill.mock.calls.length).toBeLessThan(100);
    vi.restoreAllMocks();
    recording.stop();
    // All that the one before wrote is on the disk before the log is taken up: its first change.
    const synced = new Set<unknown>();
    const from = events.findIndex(
      (event, at) => at >= left && event.kind === "synced" && event.of.folder,
    );
    for (const event of events.slice(0, from)) if (event.kind === "synced") synced.add(event.of);
    expect(written.filter((file) => !synced.has(file))).toEqual([]);
    await close();
  });

  it("syncs the whole folder at a start, unless the database closed there since its last change", async () => {
    const path = await database();
    const syncs = vi.spyOn(childProcess, "spawn");
    syncBuiltinESMExports();
    const started = async (at: string) => {
      syncs.mockClear();
      const { db, close } = await openEmbeddedDatabase(at);
      const synced = syncs.mock.calls.length;
      return { synced, db, close };
    };
    const inTurn: [string, number, () => Promise<void> | void][] = [
      ["copied into its place", 1, () => {}],
      ["closed", 0, () => {}],
      [
        "closed again, by a release that does not wait",
        1,
        async () => (await PGlite.create(path)).close(),
      ],
    ];
    // By a file system that keeps no moment of a change: what is in the file says it alone.
    const { stat } = fs.promises;
    const coarse = vi
      .spyOn(fs.promises, "stat")
      .mockImplementation((async (...given: Parameters<typeof stat>) =>
        Object.assign(await stat(...given), { ctimeNs: 0n })) as typeof stat);
    syncBuiltinESMExports();
    for (const [how, count, before] of inTurn) {
      await before();
      const { synced, db, close } = await started(path);
      expect(synced, how).toBe(count);
      await db.execute(save);
      await close();
    }
    coarse.mockRestore();
    syncBuiltinESMExports();
    await (await started(path)).close();
    const copy = join(folder, "copy");
    await cp(path, copy, { recursive: true, preserveTimestamps: true });
    const { synced, close } = await started(copy);
    expect(synced, "a copy of one that was closed").toBe(1);
    await close();
  });

  it.each([
    ["the data directory", "", 1],
    ["the database's folder", "db", 1],
    ["none", null, 0],
  ])("warns once where the file system has no sync for folders: %s", async (_, none, warnings) => {
    await database();
    const { open } = fs.promises;
    vi.spyOn(fs.promises, "open").mockImplementation(async (...given) => {
      const handle = await open(...given);
      if (none !== null && given[0] === join(folder, none)) {
        const error = Object.assign(new Error("EINVAL: invalid argument, fsync"), {
          code: "EINVAL",
        });
        handle.sync = () => Promise.reject(error);
      }
      return handle;
    });
    syncBuiltinESMExports();
    const logger = memoryLogger();
    const NOVI_SECRET_KEY = Buffer.alloc(32, 3).toString("base64");
    const config = loadConfig({ NOVI_DATA_DIR: folder, NOVI_SECRET_KEY });
    const { close } = await openRuntime(config, logger);
    await close();
    const warned = logger.lines.filter(({ msg }) => String(msg).includes("new files keep"));
    expect(warned).toHaveLength(warnings);
  });

  it("refuses a database that saves without waiting", async () => {
    const path = await database();
    await writeFile(join(path, "postgresql.auto.conf"), "synchronous_commit = off\n");
    await expect(openEmbeddedDatabase(path)).rejects.toThrow("does not wait for the disk");
  });
});

describe("a data directory that another process took over", () => {
  const lost = new Error("The directory is another's.");
  /** What is asked for the lock, which is lost the `nth` time; what is written from then on is seen. */
  function losing(nth: number) {
    let asked = 0;
    let write: { mock: { calls: unknown[] } } | undefined;
    const held = async () => {
      if (++asked < nth) return;
      write ??= spyOn("writeSync");
      throw lost;
    };
    return { held, written: () => write?.mock.calls.length };
  }

  it("is left as it is by a start: once its files are synced, and before each step after", async () => {
    // PostgreSQL's start, the save that checks the wait, and the first statement.
    for (const nth of [1, 2, 3]) {
      const path = await database(await mkdtemp(join(folder, "each-")));
      await writeFile(join(path, "postmaster.pid"), "another's");
      const { held, written } = losing(nth);
      await expect(openEmbeddedDatabase(path, { held })).rejects.toBe(lost);
      expect(written()).toBe(0);
      if (nth === 1) {
        expect(await readFile(join(path, "postmaster.pid"), "utf8")).toBe("another's");
      }
      vi.restoreAllMocks();
    }
  });

  it("is not taken by a start that waited for its files to be synced", async () => {
    const path = await database();
    await writeFile(join(path, "postmaster.pid"), "another's");
    let isLost = false;
    const { spawn } = childProcess;
    vi.spyOn(childProcess, "spawn").mockImplementation(((...given: Parameters<typeof spawn>) =>
      spawn(...given).once("close", () => {
        isLost = true;
      })) as typeof spawn);
    syncBuiltinESMExports();
    const held = async () => {
      if (isLost) throw lost;
    };
    await expect(openEmbeddedDatabase(path, { held })).rejects.toBe(lost);
    expect(await readFile(join(path, "postmaster.pid"), "utf8")).toBe("another's");
  });

  it("is not said to be on the disk by a close that lost it since", async () => {
    const path = await database();
    let left = Number.POSITIVE_INFINITY;
    const held = async () => {
      if (left-- <= 0) throw lost;
    };
    const { close } = await openEmbeddedDatabase(path, { held });
    left = 1;
    await close();
    expect(await readdir(path)).not.toContain("novi-on-disk");
  });

  it("is left as it is by a close", async () => {
    const path = await database();
    let isLost = false;
    const held = async () => {
      if (isLost) throw lost;
    };
    const { db, close } = await openEmbeddedDatabase(path, { held });
    await db.execute(save);
    isLost = true;
    const write = spyOn("writeSync");
    await close();
    // By their number alone: what is written is the engine's whole memory, too much to print.
    expect(write.mock.calls.length).toBe(0);
    expect(await readdir(path)).toContain("postmaster.pid");
  });
});

describe("the log", () => {
  type Files = Record<string, (...given: unknown[]) => unknown>;
  type Open = { fd: number; stream_ops: Files };
  const at = "/pglite/data/changed";
  let disk: ReturnType<typeof waitingDisk>;
  let client: PGlite;
  let files: Files;
  /** Called as the lock on the folder is looked at. */
  let asked = () => {};
  beforeAll(async () => {
    const path = await database(root);
    disk = waitingDisk(path, { heldNow: () => asked(), onFailure: () => {} });
    client = await PGlite.create({
      ...disk.options,
      startParams: [...(await startParams(path)), ...disk.startParams],
    });
    await disk.check(client);
    files = client.Module.FS as unknown as Files;
    files.mkdir?.(`${at}.old`);
  });
  afterAll(() => client.close());
  /** The file at `path`, made and open, and then a save whose sync is put off. */
  async function putOff(path: string): Promise<Open> {
    const open = files.open?.(path, "w+") as Open;
    await client.exec("insert into work_first (k) values (1)");
    return open;
  }

  it.each<[string, keyof typeof fs, (open: Open) => void]>([
    ["a write", "writeSync", (open) => files.write?.(open, Buffer.from("x"), 0, 1, 0)],
    ["a cut of an open file", "ftruncateSync", ({ fd }) => files.ftruncate?.(fd, 1)],
    ["a cut of a file", "truncateSync", () => files.truncate?.(at, 1)],
    ["a new file", "writeFileSync", () => files.create?.(`${at}.new`)],
    ["a new folder", "mkdirSync", () => files.mkdir?.(`${at}.folder`)],
    ["a folder's removal", "rmdirSync", () => files.rmdir?.(`${at}.old`)],
    ["a link", "symlinkSync", () => files.symlink?.("changed", `${at}.link`)],
    ["a rename", "renameSync", () => files.rename?.(at, `${at}.renamed`)],
    ["a removal", "unlinkSync", () => files.unlink?.(at)],
  ])("is on the disk before %s, and the lock looked at since", async (_, name, change) => {
    const open = await putOff(at);
    const order: string[] = [];
    asked = () => void order.push("lock");
    for (const each of ["fsyncSync", name] as const) {
      const own = fs[each] as (...given: unknown[]) => unknown;
      vi.spyOn(fs, each as "fsyncSync").mockImplementation((...given: unknown[]) => {
        order.push(each);
        return own(...given) as undefined;
      });
    }
    syncBuiltinESMExports();
    change(open);
    expect(order.slice(0, 3)).toEqual(["fsyncSync", "lock", name]);
    // Once is enough.
    expect(order.filter((each) => each === "fsyncSync")).toHaveLength(1);
    await disk.saved();
  });

  it("is on the disk up to one of its files before the next is waited for", async () => {
    const next = await putOff("/pglite/data/pg_wal/0000000100000000000000F0");
    const standingStill = spyOn("fsyncSync");
    next.stream_ops.fsync?.(next);
    expect(standingStill).toHaveBeenCalledTimes(1);
    await disk.saved();
  });

  it("goes from file to file", async () => {
    const path = await database();
    const failed = vi.fn();
    const { db, close } = await openEmbeddedDatabase(path, { onDiskFailure: failed });
    for (let turn = 0; turn < 2; turn++) {
      await Promise.all([db.execute(save), db.execute(sql`select pg_switch_wal()`)]);
    }
    await db.execute(save);
    await close();
    expect(failed).not.toHaveBeenCalled();
  });
});

it("changes nothing more in a folder taken as a statement ran, and says so once", async () => {
  let isTaken = false;
  const taken = new Error("Another process has taken over the data directory");
  const failed = vi.fn();
  const { db } = await openEmbeddedDatabase(await database(), {
    heldNow: () => {
      if (isTaken) throw taken;
    },
    onDiskFailure: failed,
  });
  await db.execute(save);
  const written = spyOn("writeSync");
  isTaken = true;
  await expect(db.execute(save)).rejects.toThrow();
  expect(written).not.toHaveBeenCalled();
  expect(failed.mock.calls).toEqual([[expect.objectContaining({ cause: taken })]]);
});

describe("a sync that fails", () => {
  it.each(["fsync", "fsyncSync"])(
    "ends the server, which says why and answers nothing (%s)",
    async (name) => {
      await database();
      const ran = spawnSync(process.execPath, [FAILING_DISK, folder, name], { encoding: "utf8" });
      expect(ran).toMatchObject({ status: 1, stdout: expect.stringContaining("Check the disk") });
      expect(ran.stdout).toContain("opened");
      expect(ran.stdout).not.toContain("answered");
      // The next start goes on from what the disk has.
      const { close } = await openEmbeddedDatabase(join(folder, "db"));
      await close();
    },
  );

  it("is not tried again and called a success", async () => {
    const failed = vi.fn();
    const { db } = await openEmbeddedDatabase(await database(), { onDiskFailure: failed });
    spyOn("fsync").mockImplementationOnce((_, done) => done(failure));
    for (const each of [save, sql`select 1`, save]) {
      await expect(db.execute(each)).rejects.toMatchObject({
        cause: { message: expect.stringContaining("to the disk failed"), cause: failure },
      });
    }
    expect(failed).toHaveBeenCalledTimes(1);
  });

  it("counts where the log reached the disk another way before the wait for it failed", async () => {
    const { db } = await openEmbeddedDatabase(await database());
    let fail = () => {};
    const aside = spyOn("fsync").mockImplementationOnce((_, done) => {
      fail = () => done(failure);
    });
    const told: string[] = [];
    const ask = (statement: typeof save) =>
      db.execute(statement).then(
        () => told.push("answered"),
        () => told.push("failed"),
      );
    const all = [ask(save)];
    await vi.waitFor(() => expect(aside).toHaveBeenCalled());
    const standingStill = spyOn("fsyncSync");
    all.push(ask(sql`checkpoint`), ask(sql`select 1`));
    await vi.waitFor(() => expect(standingStill).toHaveBeenCalled());
    for (let turn = 0; turn < 50; turn++) await new Promise(setImmediate);
    expect(told).toEqual([]);
    fail();
    await Promise.all(all);
    expect(told).toEqual(["failed", "failed", "failed"]);
  });

  it("is none of a folder's, where the file system has no sync for folders", async () => {
    const failed = vi.fn();
    const standingStill = spyOn("fsyncSync").mockImplementation((fd) => {
      if (fs.fstatSync(fd).isDirectory()) {
        throw Object.assign(new Error("EINVAL: invalid argument, fsync"), { code: "EINVAL" });
      }
    });
    const { db, close } = await openEmbeddedDatabase(await database(), { onDiskFailure: failed });
    await db.execute(sql`checkpoint`);
    await close();
    expect(standingStill.mock.results.some(({ type }) => type === "throw")).toBe(true);
    expect(failed).not.toHaveBeenCalled();
  });
});
