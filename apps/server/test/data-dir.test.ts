import { type ChildProcess, spawn } from "node:child_process";
import fs, { readFileSync, writeFileSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, utimes, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it, onTestFinished, vi } from "vitest";
import { DataDirectoryError, openDataDirectory } from "../src/platform/data-dir.ts";
import { memoryLogger } from "../src/platform/logger.ts";
import { opening } from "./support/waiting.ts";

/**
 * The embedded data directory's lock, against real second processes. A
 * holder is alive if, and only if, its lock is seen to change: a process
 * that finds a lock watches it on its monotonic clock, is refused when it
 * changes and takes it over when it does not, whatever process and host it
 * names. Taking it is a hard link, so of two processes placing the same
 * lock at once one gets it; a holder stopped past the watch finds its lock
 * taken before it writes anything more.
 */

const HOLDER = fileURLToPath(new URL("./support/lock-holder.ts", import.meta.url));
const KEY = [Buffer.alloc(32, 1)];
/** Short times, so a test waits a fraction of a second where a server waits four. */
const FAST = { heartbeatMs: 100, watchMs: 400, pollMs: 25 };
/**
 * For a lock whose holder lives: whoever watches it is refused at its first
 * change, a heartbeat away, so a watch no stalled process outlasts costs a
 * test nothing.
 */
const LIVE = { ...FAST, watchMs: 20_000 };
/** For several that contend for a lock left behind: they wait out the watch, once. */
const CONTENDED = { ...FAST, watchMs: 2_000 };

const roots: string[] = [];
const children: ChildProcess[] = [];

afterAll(async () => {
  for (const child of children) {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill("SIGCONT");
      child.kill("SIGKILL");
    }
  }
  for (const dir of roots) await rm(dir, { recursive: true, force: true });
});

async function temp(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "novi-lock-"));
  roots.push(dir);
  return dir;
}

interface Holder {
  child: ChildProcess;
  output: () => string;
  /** Resolves with `HELD` or `REFUSED` once the process says which. */
  outcome: Promise<"HELD" | "REFUSED">;
  exited: Promise<number | null>;
}

function startHolder(dir: string, options: Record<string, unknown> = FAST): Holder {
  const child = spawn(process.execPath, [HOLDER, dir, JSON.stringify(options)], {
    stdio: ["ignore", "pipe", "pipe"],
  });
  children.push(child);
  let text = "";
  const outcome = new Promise<"HELD" | "REFUSED">((resolve, reject) => {
    const look = () => {
      if (/^HELD$/m.test(text)) resolve("HELD");
      else if (/^REFUSED /m.test(text)) resolve("REFUSED");
    };
    child.stdout?.on("data", (chunk: Buffer) => {
      text += chunk.toString();
      look();
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      text += chunk.toString();
    });
    child.on("exit", () => {
      look();
      reject(new Error(`The holder exited without an answer: ${text}`));
    });
  });
  outcome.catch(() => {});
  const exited = new Promise<number | null>((resolve) => child.on("exit", (code) => resolve(code)));
  return { child, output: () => text, outcome, exited };
}

/**
 * Counts, from now on, how often this process looks again at a lock it
 * watches, until what it returns is asked. Looks are `pollMs` apart at the
 * least, so on any machine one watch has at most as many as fit in it, and
 * a lock watched twice over has more.
 */
function looksAt(times: { watchMs: number; pollMs: number }): () => number {
  const timers = vi.spyOn(globalThis, "setTimeout");
  return () => {
    const looks = timers.mock.calls.filter(([, ms]) => ms === times.pollMs).length;
    timers.mockRestore();
    return looks;
  };
}
/** The most looks one watch has, with room for a timer that fires a little early. */
const oneWatch = (times: { watchMs: number; pollMs: number }) =>
  Math.ceil((1.25 * times.watchMs) / times.pollMs);

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function stop(holder: Holder): Promise<void> {
  holder.child.kill("SIGCONT");
  holder.child.kill("SIGTERM");
  await holder.exited;
}

/** The lock files in a directory. */
async function locks(dir: string): Promise<string[]> {
  return (await readdir(dir)).filter((name) => /^novi\.lock(\.\d+)?$/.test(name)).sort();
}

/** A lock as a process that died left it: last written three days ago. */
async function abandonedLock(dir: string, name: string, pid: number): Promise<void> {
  const path = join(dir, name);
  await writeFile(
    path,
    JSON.stringify({ pid, host: hostname(), holder: "gone", startedAt: "", beat: 3 }),
  );
  const old = new Date(Date.now() - 3 * 24 * 3600_000);
  await utimes(path, old, old);
}

/** Two arrivals that wait for each other, so two contenders place their locks together. */
function meeting(): () => Promise<void> {
  let arrived = 0;
  let open!: () => void;
  const both = new Promise<void>((resolve) => {
    open = resolve;
  });
  return async () => {
    arrived++;
    if (arrived === 2) open();
    await both;
  };
}

it("warns where it is made in a folder that may not be read, whose names cannot be synced", async () => {
  const parent = join(await temp(), "closed");
  await mkdir(parent, { mode: 0o300 });
  const logs = memoryLogger();
  for (const name of ["made", "there"]) {
    const dir = join(parent, name);
    if (name === "there") await mkdir(dir);
    await (await openDataDirectory(dir, KEY, logs, FAST)).release();
  }
  const warned = logs.lines.filter(({ msg }) => String(msg).includes("may not read"));
  expect(warned).toEqual([expect.objectContaining({ folder: parent })]);
  await chmod(parent, 0o700);
});

describe("the data directory's lock", () => {
  it("admits exactly one of several processes starting at once", async () => {
    const dir = await temp();
    const holders = Array.from({ length: 4 }, () => startHolder(dir, LIVE));
    const outcomes = await Promise.all(holders.map((holder) => holder.outcome));
    expect(outcomes.filter((outcome) => outcome === "HELD")).toHaveLength(1);
    expect(outcomes.filter((outcome) => outcome === "REFUSED")).toHaveLength(3);
    for (const holder of holders) await stop(holder);
  });

  it("gives a first lock to one of two processes placing it at the same moment", async () => {
    const dir = await temp();
    const meet = meeting();
    const outcomes = await Promise.allSettled([
      openDataDirectory(dir, KEY, memoryLogger(), { ...LIVE, beforePlace: meet }),
      openDataDirectory(dir, KEY, memoryLogger(), { ...LIVE, beforePlace: meet }),
    ]);
    const held = outcomes.flatMap((outcome) =>
      outcome.status === "fulfilled" ? [outcome.value] : [],
    );
    expect(held).toHaveLength(1);
    const refused = outcomes.find((outcome) => outcome.status === "rejected");
    expect(refused?.status === "rejected" && refused.reason).toBeInstanceOf(DataDirectoryError);
    expect(await locks(dir)).toEqual(["novi.lock.1"]);
    for (const directory of held) await directory.release();
  });

  it("gives an abandoned lock to one of two processes taking it over at the same moment", async () => {
    const dir = await temp();
    await abandonedLock(dir, "novi.lock.4", 999_999_999);
    const meet = meeting();
    const outcomes = await Promise.allSettled([
      openDataDirectory(dir, KEY, memoryLogger(), { ...CONTENDED, beforePlace: meet }),
      openDataDirectory(dir, KEY, memoryLogger(), { ...CONTENDED, beforePlace: meet }),
    ]);
    const held = outcomes.flatMap((outcome) =>
      outcome.status === "fulfilled" ? [outcome.value] : [],
    );
    expect(held).toHaveLength(1);
    expect(await locks(dir)).toEqual(["novi.lock.5"]);
    for (const directory of held) await directory.release();
  });

  it("lets exactly one of several processes take over an abandoned lock", async () => {
    const dir = await temp();
    await abandonedLock(dir, "novi.lock.7", 999_999_999);
    const holders = Array.from({ length: 4 }, () => startHolder(dir, CONTENDED));
    const outcomes = await Promise.all(holders.map((holder) => holder.outcome));
    expect(outcomes.filter((outcome) => outcome === "HELD")).toHaveLength(1);
    expect(await locks(dir)).toEqual(["novi.lock.8"]);
    for (const holder of holders) await stop(holder);
  });

  it("refuses a lock that changes, though it names this process's id on this host", async () => {
    // Two containers on one volume with one host name, each node as process 1.
    const dir = await temp();
    const holder = startHolder(dir, { ...LIVE, pid: process.pid, host: hostname() });
    expect(await holder.outcome).toBe("HELD");
    const looks = looksAt(LIVE);
    const refusal = await openDataDirectory(dir, KEY, memoryLogger(), LIVE).then(
      () => null,
      (error: unknown) => error,
    );
    expect(looks()).toBeLessThanOrEqual(oneWatch(LIVE));
    expect(refusal).toBeInstanceOf(DataDirectoryError);
    const message = (refusal as Error).message;
    // It names the lock file, who wrote it, and when it last changed; it never offers another directory.
    expect(message).toContain(join(dir, "novi.lock.1"));
    expect(message).toContain(`process ${process.pid} on host "${hostname()}"`);
    expect(message).toMatch(/changed at \d{4}-\d\d-\d\dT/);
    expect(message).not.toMatch(/NOVI_DATA_DIR|another directory/);
    expect(holder.child.exitCode).toBeNull();
    await stop(holder);
  });

  it("takes over a lock that does not change, though it names a running process on this host", async () => {
    // After a power loss, the id in the lock belongs to another program.
    const dir = await temp();
    const other = spawn("sleep", ["60"], { stdio: "ignore" });
    children.push(other);
    await abandonedLock(dir, "novi.lock.3", other.pid as number);
    const logs = memoryLogger();
    const started = performance.now();
    const looks = looksAt(FAST);
    const directory = await openDataDirectory(dir, KEY, logs, FAST);
    expect(performance.now() - started).toBeGreaterThanOrEqual(FAST.watchMs);
    expect(looks()).toBeLessThanOrEqual(oneWatch(FAST));
    expect(await locks(dir)).toEqual(["novi.lock.4"]);
    expect(logs.lines.map((line) => line.msg)).toContain(
      "Taking over a lock on the data directory that stopped changing.",
    );
    await directory.release();
    other.kill("SIGKILL");
  });

  it("watches on the monotonic clock: a wall clock stepped forward takes no live lock", async () => {
    const dir = await temp();
    const holder = startHolder(dir, { ...LIVE, host: "another-host" });
    expect(await holder.outcome).toBe("HELD");
    const realNow = Date.now;
    try {
      // The system's time is set 30 seconds ahead (an NTP step) while the contender watches.
      Date.now = () => realNow() + 30_000;
      await expect(openDataDirectory(dir, KEY, memoryLogger(), LIVE)).rejects.toThrow(
        /another-host/,
      );
    } finally {
      Date.now = realNow;
    }
    await stop(holder);
  });

  it("watches on the monotonic clock: a wall clock stepped back does not delay taking a stale lock", async () => {
    const dir = await temp();
    await abandonedLock(dir, "novi.lock.2", 999_999_999);
    const realNow = Date.now;
    const started = performance.now();
    const looks = looksAt(FAST);
    let directory: Awaited<ReturnType<typeof openDataDirectory>>;
    try {
      let step = 0;
      // The time is set back a minute, again and again, while the contender watches.
      Date.now = () => realNow() - step++ * 60_000;
      directory = await openDataDirectory(dir, KEY, memoryLogger(), FAST);
    } finally {
      Date.now = realNow;
    }
    // On that clock it would never be stale: each look sets it back a minute.
    expect(performance.now() - started).toBeGreaterThanOrEqual(FAST.watchMs);
    expect(looks()).toBeLessThanOrEqual(oneWatch(FAST));
    await directory.release();
  });

  it("takes over from a holder stopped past the watch, which writes nothing more and exits", async () => {
    const dir = await temp();
    const holder = startHolder(dir, { ...CONTENDED, work: true });
    expect(await holder.outcome).toBe("HELD");
    // Its heartbeat keeps the lock changing: it is running.
    await expect(openDataDirectory(dir, KEY, memoryLogger(), LIVE)).rejects.toThrow(
      DataDirectoryError,
    );

    holder.child.kill("SIGSTOP");
    const started = performance.now();
    const directory = await openDataDirectory(dir, KEY, memoryLogger(), CONTENDED);
    expect(performance.now() - started).toBeGreaterThanOrEqual(CONTENDED.watchMs);
    const takenAt = Date.now();

    // Woken, the old holder looks at its lock before its next write, finds it taken, and exits.
    holder.child.kill("SIGCONT");
    expect(await holder.exited).toBe(1);
    expect(holder.output()).toMatch(/Another process has taken over the data directory/);
    const written = (await readFile(join(dir, "work.log"), "utf8"))
      .split("\n")
      .filter((line) => line !== "")
      .map(Number);
    expect(written.length).toBeGreaterThan(0);
    expect(written.filter((at) => at >= takenAt)).toEqual([]);
    const [lock] = await locks(dir);
    const content = JSON.parse(await readFile(join(dir, lock as string), "utf8")) as {
      pid: number;
    };
    expect(content.pid).toBe(process.pid);
    await directory.held();
    await directory.release();
  });

  it("is taken at once after a clean release", async () => {
    const dir = await temp();
    // A watch of an hour: a clean release does not wait for it.
    const times = { ...FAST, watchMs: 3_600_000 };
    const first = await openDataDirectory(dir, KEY, memoryLogger(), times);
    await first.release();
    const looks = looksAt(times);
    const second = await openDataDirectory(dir, KEY, memoryLogger(), times);
    expect(looks()).toBe(0);
    await second.release();
  });

  it("holds a lock it cannot read until it has stayed unreadable and unchanged for the watch", async () => {
    const dir = await temp();
    await writeFile(join(dir, "novi.lock.1"), '{"pid": 12');
    const started = performance.now();
    const directory = await openDataDirectory(dir, KEY, memoryLogger(), FAST);
    expect(performance.now() - started).toBeGreaterThanOrEqual(FAST.watchMs);
    expect(await locks(dir)).toEqual(["novi.lock.2"]);
    await directory.release();
  });

  it("refuses a lock it cannot read that keeps changing", async () => {
    const dir = await temp();
    let n = 0;
    await writeFile(join(dir, "novi.lock.1"), `{"pid": ${n++}`);
    const scribble = setInterval(() => {
      void writeFile(join(dir, "novi.lock.1"), `{"pid": ${n++}`);
    }, FAST.heartbeatMs);
    try {
      await expect(openDataDirectory(dir, KEY, memoryLogger(), LIVE)).rejects.toThrow(
        /cannot be read/,
      );
    } finally {
      clearInterval(scribble);
    }
  });

  it("takes over the lock file of an earlier release that stopped changing", async () => {
    const dir = await temp();
    await writeFile(
      join(dir, "novi.lock"),
      JSON.stringify({ pid: 999_999_999, host: hostname(), holder: "x" }),
    );
    const directory = await openDataDirectory(dir, KEY, memoryLogger(), FAST);
    expect(await locks(dir)).toEqual(["novi.lock.1"]);
    await directory.release();
  });

  it("holds for a process that was busy past the watch while a heartbeat was on its way", async () => {
    const dir = await temp();
    const freshMs = CONTENDED.watchMs - CONTENDED.heartbeatMs;
    let busy = false;
    let held: Promise<void> | undefined;
    const directory = await openDataDirectory(dir, KEY, memoryLogger(), {
      ...CONTENDED,
      writeFile: async (path, data, options) => {
        if (busy) {
          busy = false;
          // The processor is taken for longer than a heartbeat holds for, as opening an embedded
          // database takes it on a slow machine; then something is written.
          const end = performance.now() + freshMs;
          while (performance.now() <= end);
          held = directory.held();
        }
        await writeFile(path, data, options);
      },
    });
    busy = true;
    await vi.waitFor(() => expect(held).toBeDefined(), 60_000);
    await held;
    await directory.release();
  });

  it("is lost to a process that took it as the one held up renewed it", async () => {
    const dir = await temp();
    const newer = join(dir, "novi.lock.2");
    const lost: string[] = [];
    let taken = false;
    const directory = await openDataDirectory(dir, KEY, memoryLogger(), {
      ...CONTENDED,
      onLost: (reason) => lost.push(reason),
      writeFile: async (path, data, options) => {
        // Between the holder's look at its lock and its renewal, the other places its own.
        if (taken) await writeFile(newer, JSON.stringify({ pid: 1, host: "b", holder: "b" }));
        await writeFile(path, data, options);
      },
    });
    taken = true;
    const end = performance.now() + CONTENDED.watchMs;
    while (performance.now() <= end);
    await expect(directory.held()).rejects.toThrow(/has taken over the data directory/);
    expect(lost).toEqual(["a newer lock file exists"]);
    await directory.release();
  });

  const TAKEN = ["has taken over the data directory", ["a newer lock file exists"]] as const;
  it.each([
    ["is seen to change", "never", "held", []],
    ["is found taken", "before", ...TAKEN],
    ["is found taken as it could not be renewed", "as it is renewed", ...TAKEN],
    ["holds as long as its last heartbeat does, unread", "unread", "held", []],
    ["holds no longer than that, unread", "unread for long", "EIO", []],
  ] as const)("%s, before a change by one that stands still", async (_, what, says, why) => {
    // The clocks move only as told, so a busy machine changes nothing.
    let clock = 1_000_000;
    vi.spyOn(performance, "now").mockImplementation(() => clock);
    vi.spyOn(Date, "now").mockImplementation(() => clock);
    onTestFinished(() => {
      vi.restoreAllMocks();
      syncBuiltinESMExports();
    });
    const dir = await temp();
    const lost: string[] = [];
    const directory = await openDataDirectory(dir, KEY, memoryLogger(), {
      ...CONTENDED,
      onLost: (reason) => lost.push(reason),
    });
    const own = join(dir, "novi.lock.1");
    const before = readFileSync(own, "utf8");
    const take = () => {
      const newer = JSON.stringify({ pid: 1, host: "b", holder: "b" });
      writeFileSync(join(dir, "novi.lock.2"), newer);
    };
    if (what === "before") take();
    if (what === "as it is renewed") {
      vi.spyOn(fs, "renameSync").mockImplementationOnce(() => {
        take();
        throw new Error("ENOSPC: no space left on device, rename");
      });
    }
    if (what === "unread" || what === "unread for long") {
      vi.spyOn(fs, "readFileSync").mockImplementationOnce(() => {
        if (what === "unread for long") clock += CONTENDED.watchMs - CONTENDED.heartbeatMs;
        throw new Error("EIO: i/o error, read");
      });
    }
    syncBuiltinESMExports();
    clock += 2 * CONTENDED.heartbeatMs;
    let said = "held";
    try {
      directory.heldNow();
    } catch (error) {
      said = String(error);
    }
    expect(said).toContain(says);
    expect(lost).toEqual(why);
    expect(readFileSync(own, "utf8") !== before).toBe(what === "never");
    await directory.release();
  });

  it("is given back by a process that took it as its holder went on", async () => {
    const dir = await temp();
    const held = join(dir, "novi.lock.1");
    const lock = (beat: number) => JSON.stringify({ pid: 1, host: "a", holder: "a", beat });
    await writeFile(held, lock(1));
    await expect(
      openDataDirectory(dir, KEY, memoryLogger(), {
        ...FAST,
        beforePlace: () => writeFile(held, lock(2)),
      }),
    ).rejects.toThrow(/is still changing/);
    expect((await readdir(dir)).filter((name) => name.startsWith("novi.lock"))).toEqual([
      "novi.lock.1",
    ]);
  });

  /** A process held up just before it writes its lock, once `about` it, until it may `goOn`. */
  function heldUp(dir: string) {
    const about = opening();
    const free = opening();
    const refused = expect(
      openDataDirectory(dir, KEY, memoryLogger(), {
        ...CONTENDED,
        beforePlace: () => {
          about.open();
          return free.promise;
        },
      }),
    ).rejects.toThrow(/is still changing/);
    return { about: about.promise, goOn: free.open, refused };
  }

  it.each([
    { found: "no lock", stale: 0 },
    { found: "an abandoned one", stale: 1 },
  ])(
    "is not taken by a process that found $found, and was held up while two others took it",
    async ({ stale }) => {
      const dir = await temp();
      if (stale > 0) await abandonedLock(dir, `novi.lock.${stale}`, 999_999_999);
      const { about, goOn, refused } = heldUp(dir);
      await about;
      // One took the name it is about to write, and died; the next holds the directory, tidied.
      await abandonedLock(dir, `novi.lock.${stale + 1}`, 999_999_998);
      const holder = await openDataDirectory(dir, KEY, memoryLogger(), CONTENDED);
      expect(await locks(dir)).toEqual([`novi.lock.${stale + 2}`]);
      goOn();
      await refused;
      expect(await locks(dir)).toEqual([`novi.lock.${stale + 2}`]);
      await holder.held();
      await holder.release();
    },
  );

  it("uses no number twice, whoever gave the directory up and however often", async () => {
    const dir = await temp();
    for (const number of [1, 2, 3]) {
      const directory = await openDataDirectory(dir, KEY, memoryLogger(), LIVE);
      expect(await locks(dir)).toEqual([`novi.lock.${number}`]);
      await directory.release();
      // Kept, so that the next is 4 for one held up since it saw this one, and for any other.
      expect(await locks(dir)).toEqual([`novi.lock.${number}`]);
    }
  });

  it("is not taken by a process held up while the lock it watched was given up and taken again", async () => {
    const dir = await temp();
    // A long time between heartbeats: to whoever watches for less, it is abandoned.
    const slow = { heartbeatMs: 60_000, watchMs: 180_000, pollMs: 20 };
    const first = await openDataDirectory(dir, KEY, memoryLogger(), slow);
    const { about, goOn, refused } = heldUp(dir);
    await about;
    await first.release();
    const holder = await openDataDirectory(dir, KEY, memoryLogger(), CONTENDED);
    goOn();
    await refused;
    expect(await locks(dir)).toEqual(["novi.lock.2"]);
    await holder.held();
    await holder.release();
  });

  it("is taken by a process that placed its own as the holder it had watched gave it up", async () => {
    const dir = await temp();
    const slow = { heartbeatMs: 60_000, watchMs: 180_000, pollMs: 20 };
    const first = await openDataDirectory(dir, KEY, memoryLogger(), slow);
    const second = await openDataDirectory(dir, KEY, memoryLogger(), {
      ...CONTENDED,
      beforePlace: () => first.release(),
    });
    expect(await locks(dir)).toEqual(["novi.lock.2"]);
    await second.held();
    await second.release();
  });

  it("leaves no temporary file behind when a heartbeat cannot be written whole", async () => {
    const dir = await temp();
    let full = false;
    const directory = await openDataDirectory(dir, KEY, memoryLogger(), {
      ...FAST,
      // Once the disk is full, a write puts part of the file down and fails.
      writeFile: async (path, data, options) => {
        await writeFile(path, full ? String(data).slice(0, 5) : data, options);
        if (full) throw Object.assign(new Error("no space left on device"), { code: "ENOSPC" });
      },
    });
    full = true;
    await sleep(FAST.heartbeatMs * 3);
    // One that a heartbeat writes just then is there for a moment; one left behind stays.
    await vi.waitFor(async () =>
      expect((await readdir(dir)).filter((name) => name.endsWith(".tmp"))).toEqual([]),
    );
    // It could not renew its lock, so nothing more is written under it.
    await sleep(FAST.watchMs);
    await expect(directory.held()).rejects.toThrow(/could not renew its lock/);
    await directory.release();
  });
});
