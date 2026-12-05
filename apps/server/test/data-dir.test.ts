import { type ChildProcess, spawn } from "node:child_process";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import { DataDirectoryError, openDataDirectory } from "../src/platform/data-dir.ts";
import { memoryLogger } from "../src/platform/logger.ts";

/**
 * The embedded data directory's lock, against real second processes: it
 * admits one process however they race, never takes over from a running
 * process on this host, takes over from another host only after watching
 * the lock stay unchanged for the grace period, and a holder whose lock was
 * taken exits.
 */

const HOLDER = fileURLToPath(new URL("./support/lock-holder.ts", import.meta.url));
const KEY = [Buffer.alloc(32, 1)];
/** Short times, so a test waits a fraction of a second where a server waits twenty. */
const FAST = { heartbeatMs: 100, graceMs: 400, pollMs: 25 };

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

describe("the data directory's lock", () => {
  it("admits exactly one of several processes starting at once", async () => {
    const dir = await temp();
    const holders = Array.from({ length: 4 }, () => startHolder(dir));
    const outcomes = await Promise.all(holders.map((holder) => holder.outcome));
    expect(outcomes.filter((outcome) => outcome === "HELD")).toHaveLength(1);
    expect(outcomes.filter((outcome) => outcome === "REFUSED")).toHaveLength(3);
    for (const holder of holders) await stop(holder);
  }, 30_000);

  it("lets exactly one of several processes take over an abandoned lock", async () => {
    const dir = await temp();
    await writeFile(
      join(dir, "novi.lock.7"),
      JSON.stringify({
        pid: 999_999_999,
        host: hostname(),
        holder: "gone",
        startedAt: "",
        beat: 3,
      }),
    );
    const holders = Array.from({ length: 4 }, () => startHolder(dir));
    const outcomes = await Promise.all(holders.map((holder) => holder.outcome));
    expect(outcomes.filter((outcome) => outcome === "HELD")).toHaveLength(1);
    expect(await locks(dir)).toEqual(["novi.lock.8"]);
    for (const holder of holders) await stop(holder);
  }, 30_000);

  it("never takes over from a process on this host that is running, however stale its heartbeat", async () => {
    const dir = await temp();
    const holder = startHolder(dir);
    expect(await holder.outcome).toBe("HELD");
    holder.child.kill("SIGSTOP");
    await sleep(FAST.graceMs * 3);
    await expect(openDataDirectory(dir, KEY, memoryLogger(), FAST)).rejects.toThrow(
      DataDirectoryError,
    );
    const contender = startHolder(dir);
    expect(await contender.outcome).toBe("REFUSED");
    holder.child.kill("SIGCONT");
    await sleep(FAST.heartbeatMs * 3);
    expect(holder.child.exitCode).toBeNull();
    await stop(holder);
  }, 30_000);

  it("takes over from another host only once the lock stops changing, and the old holder exits", async () => {
    const dir = await temp();
    const holder = startHolder(dir, { ...FAST, host: "another-host" });
    expect(await holder.outcome).toBe("HELD");

    // Its heartbeat keeps the lock changing: it is running.
    await expect(openDataDirectory(dir, KEY, memoryLogger(), FAST)).rejects.toThrow(/another-host/);

    holder.child.kill("SIGSTOP");
    const started = Date.now();
    const directory = await openDataDirectory(dir, KEY, memoryLogger(), FAST);
    expect(Date.now() - started).toBeGreaterThanOrEqual(FAST.graceMs);

    // Woken, the old holder finds a newer lock at its next heartbeat and stops writing.
    holder.child.kill("SIGCONT");
    expect(await holder.exited).toBe(1);
    expect(holder.output()).toMatch(/Another process has taken over the data directory/);
    const [lock] = await locks(dir);
    const content = JSON.parse(await readFile(join(dir, lock!), "utf8")) as { pid: number };
    expect(content.pid).toBe(process.pid);
    await directory.release();
    expect(await locks(dir)).toEqual([]);
  }, 30_000);

  it("holds a lock it cannot read until it has stayed unreadable and unchanged for the grace period", async () => {
    const dir = await temp();
    await writeFile(join(dir, "novi.lock.1"), '{"pid": 12');
    const started = Date.now();
    const directory = await openDataDirectory(dir, KEY, memoryLogger(), FAST);
    expect(Date.now() - started).toBeGreaterThanOrEqual(FAST.graceMs);
    expect(await locks(dir)).toEqual(["novi.lock.2"]);
    await directory.release();
  }, 30_000);

  it("refuses a lock it cannot read that keeps changing", async () => {
    const dir = await temp();
    let n = 0;
    await writeFile(join(dir, "novi.lock.1"), `{"pid": ${n++}`);
    const scribble = setInterval(() => {
      void writeFile(join(dir, "novi.lock.1"), `{"pid": ${n++}`);
    }, FAST.heartbeatMs);
    try {
      await expect(openDataDirectory(dir, KEY, memoryLogger(), FAST)).rejects.toThrow(
        /cannot be read/,
      );
    } finally {
      clearInterval(scribble);
    }
  }, 30_000);

  it("takes over the lock file of an earlier release whose process is gone", async () => {
    const dir = await temp();
    await writeFile(
      join(dir, "novi.lock"),
      JSON.stringify({ pid: 999_999_999, host: hostname(), holder: "x" }),
    );
    const directory = await openDataDirectory(dir, KEY, memoryLogger(), FAST);
    expect(await locks(dir)).toEqual(["novi.lock.1"]);
    await directory.release();
  });
});
