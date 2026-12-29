import { channel } from "node:diagnostics_channel";
import { getEventListeners } from "node:events";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { availableParallelism, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { setImmediate } from "node:timers/promises";
import { afterEach, expect, it, vi } from "vitest";
import { createConnectContext } from "../src/context.ts";
import { IdleHosts } from "../src/host/idle.ts";
import { endedForMemory, freeMemory, oneProcessor } from "../src/host/memory.ts";
import { type Connection, hostedDriver, sqliteDriver } from "../src/index.ts";
import { TEST_RUN } from "./support/run-id.ts";

const MB = 1024 ** 2;

/** Sources on a machine with memory for so many of their processes, each counted as it really lives. */
function machine(places: number) {
  const pids: number[] = [];
  const started = (event: unknown) => void pids.push((event as { pid: number }).pid);
  const hosts = channel("novi.engine.host");
  hosts.subscribe(started);
  const alive = (pid: number) => {
    try {
      return process.kill(pid, 0);
    } catch {
      return false;
    }
  };
  // Half a place over, so that no count is a tie.
  let looked: (() => void) | undefined;
  const free = () => {
    looked?.();
    looked = undefined;
    return (places + 0.5 - pids.filter(alive).length) * 128 * MB;
  };
  const driver = hostedDriver(sqliteDriver(), {
    entry: new URL("./support/host-engine.ts", import.meta.url),
    languages: [],
    configure: () => ({}),
    idle: new IdleHosts(free),
  });
  const opened: Connection[] = [];
  return {
    alive,
    /** Calls `then` the next time a start looks at what memory is left. */
    onLook(then: () => void) {
      looked = then;
    },
    async source() {
      const connection = await driver.connect(
        {},
        { ...createConnectContext(), resolveFile: async (path) => path },
      );
      opened.push(connection);
      return {
        connection,
        ask: async () => Number((await connection.test()).version),
        read: async () => {
          const options = { runId: TEST_RUN, timeoutMs: 20_000 };
          const signal = new AbortController().signal;
          const { engineId, batches } = await connection.run(
            { kind: "ok" },
            { ...options, signal },
          );
          return { pid: Number(engineId), rows: batches[Symbol.asyncIterator]() };
        },
      };
    },
    async close() {
      hosts.unsubscribe(started);
      await Promise.all(opened.map((connection) => connection.close()));
    },
  };
}

let running: ReturnType<typeof machine>;
afterEach(async () => {
  vi.restoreAllMocks();
  await running?.close();
});

it("ends the longest idle process for one that needs its room, and none where there is room", async () => {
  running = machine(3);
  const [a, b, c, d] = [
    await running.source(),
    await running.source(),
    await running.source(),
    await running.source(),
  ];
  const first = await a.ask();
  const second = await b.ask();
  // Idle later than the second's, though started before it.
  expect(await a.ask()).toBe(first);
  const third = await c.ask();
  expect([first, second, third].map(running.alive)).toEqual([true, true, true]);
  await d.ask();
  expect([first, second, third].map(running.alive)).toEqual([true, false, true]);
});

it("starts beside processes at work, and ends none with rows still to read", async () => {
  running = machine(1);
  const reading = await running.source();
  // Idle for a moment, then given work again.
  const idle = await reading.ask();
  const { pid, rows } = await reading.read();
  expect(pid).toBe(idle);
  expect((await rows.next()).done).toBe(false);
  const other = await running.source();
  await other.ask();
  expect(running.alive(pid)).toBe(true);
  expect((await rows.next()).done).toBe(false);
  expect((await rows.next()).done).toBe(true);
});

it("answers work that comes as its idle process is chosen to end", async () => {
  running = machine(1);
  const [chosen, other] = [await running.source(), await running.source()];
  const before = await chosen.ask();
  // Asked once the other's start has chosen the process, before it is gone: a new one answers.
  const after = new Promise<number>((resolve) => {
    running.onLook(() => queueMicrotask(() => resolve(chosen.ask())));
  });
  await other.ask();
  expect(await after).not.toBe(before);
  expect(running.alive(before)).toBe(false);
});

/** Two idle processes, and memory for `spare` more; each is gone once its `leave` is called. */
function crowded(spare: number) {
  const machine = { spare, told: [false, false] };
  const hosts = new IdleHosts(() => machine.spare);
  const leave = machine.told.map((_, which) => {
    let left = () => {};
    const gone = new Promise<void>((resolve) => {
      left = resolve;
    });
    hosts.rest(() => {
      machine.told[which] = true;
      return gone;
    }, 60_000);
    return () => {
      machine.spare++;
      left();
    };
  });
  return { hosts, machine, leave };
}

it("has a second start wait for the process a first is ending", async () => {
  const { hosts, machine, leave } = crowded(0);
  const ready: string[] = [];
  hosts.starting(1);
  const first = hosts.makeRoom().then(() => ready.push("first"));
  hosts.starting(1);
  const second = hosts.makeRoom().then(() => ready.push("second"));
  await setImmediate();
  expect([machine.told, ready]).toEqual([[true, false], []]);
  leave[0]?.();
  await setImmediate();
  expect([machine.told, ready]).toEqual([[true, true], []]);
  leave[1]?.();
  await Promise.all([first, second]);
});

it("waits no more, and ends no more, for a start that was cancelled", async () => {
  const { hosts, machine, leave } = crowded(0);
  const run = new AbortController();
  hosts.starting(1, run.signal);
  const cancelled = hosts.makeRoom(run.signal);
  hosts.starting(1);
  const other = hosts.makeRoom();
  run.abort();
  await cancelled;
  expect(machine.told).toEqual([true, false]);
  leave[0]?.();
  await other;
  expect(machine.told).toEqual([true, false]);
});

it("leaves nothing listening to the signal of a start that had its room", async () => {
  let free = 0;
  const idle = new IdleHosts(() => free);
  idle.rest(async () => {
    free = MB;
  }, 60_000);
  const { signal } = new AbortController();
  const started = idle.starting(MB, signal);
  await idle.makeRoom(signal);
  started();
  expect(free).toBe(MB);
  expect(getEventListeners(signal, "abort")).toEqual([]);
});

/** A folder that stands in for the system's files. */
function system() {
  const root = mkdtempSync(join(tmpdir(), "novi-memory-"));
  const write = (files: Record<string, string>) => {
    rmSync(root, { recursive: true, force: true });
    for (const [path, text] of Object.entries(files)) {
      mkdirSync(dirname(join(root, path)), { recursive: true });
      writeFileSync(join(root, path), text);
    }
  };
  return { root, write };
}

it("knows a container held to one processor or a share of one", () => {
  const { root, write } = system();
  const held = (max: string, around = "max 100000") => {
    write({
      "proc/self/cgroup": "0::/system.slice/novi.service\n",
      "sys/fs/cgroup/system.slice/novi.service/cpu.max": `${max}\n`,
      "sys/fs/cgroup/system.slice/cpu.max": `${around}\n`,
    });
    return oneProcessor(root);
  };
  const machine = availableParallelism() === 1;
  try {
    expect(held("25000 100000")).toBe(true);
    expect(held("100000 100000")).toBe(true);
    expect(held("max 100000", "50000 100000")).toBe(true);
    expect(held("150000 100000")).toBe(machine);
    expect(held("max 100000")).toBe(machine);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

it("reads what a container has left from its own group's files, without what is only cache", () => {
  const { root, write } = system();
  const v2 = `anon ${200 * MB}\ninactive_file ${50 * MB}\nactive_file ${30 * MB}\nslab_reclaimable ${20 * MB}\n`;
  const v1 = `inactive_file 1\ntotal_inactive_file ${60 * MB}\ntotal_active_file ${40 * MB}\n`;
  const group = (at: string, max: number | "max", current: number, stat?: string) => ({
    [`sys/fs/cgroup${at}/memory.max`]: `${max === "max" ? max : max * MB}\n`,
    [`sys/fs/cgroup${at}/memory.current`]: `${current * MB}\n`,
    ...(stat && { [`sys/fs/cgroup${at}/memory.stat`]: stat }),
  });
  try {
    // A container's own namespace, as Docker gives one.
    const container = { "proc/self/cgroup": "0::/\n", ...group("", 512, 400, v2) };
    write({ ...container, "sys/fs/cgroup/memory.events": "oom 3\noom_kill 2\n" });
    expect(freeMemory(root)).toBe(212 * MB);
    expect(endedForMemory(root)).toBe(2);
    // One that does not say which of it is cache, nor what the system ended there.
    write({
      "proc/self/cgroup": "0::/\n",
      ...group("", 512, 400),
      "proc/vmstat": "nr_free_pages 9\noom_kill 7\n",
    });
    expect(freeMemory(root)).toBe(112 * MB);
    expect(endedForMemory(root)).toBe(7);
    // A service of the machine's, whose group has a path, over its limit.
    const service = "/system.slice/novi.service";
    write({ "proc/self/cgroup": `0::${service}\n`, ...group(service, 512, 700, v2) });
    expect(freeMemory(root)).toBe(0);
    // One without a limit in a group that has one, which others fill.
    write({
      "proc/self/cgroup": `0::${service}\n`,
      ...group(service, "max", 100),
      ...group("/system.slice", 512, 500),
    });
    expect(freeMemory(root)).toBe(12 * MB);
    // Version 1, where a container sees its group at the root and reads the machine's path of it.
    write({
      "proc/self/cgroup": "5:cpu,cpuacct:/docker/a1\n4:memory:/docker/a1\n0::/system.slice\n",
      "sys/fs/cgroup/memory/memory.limit_in_bytes": `${512 * MB}\n`,
      "sys/fs/cgroup/memory/memory.usage_in_bytes": `${400 * MB}\n`,
      "sys/fs/cgroup/memory/memory.stat": v1,
    });
    expect(freeMemory(root)).toBe(212 * MB);
    // No limit: the machine's own, whatever the group holds.
    write({ "proc/self/cgroup": "0::/\n", ...group("", "max", 400, v2) });
    expect(freeMemory(root)).toBeGreaterThan(212 * MB);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
