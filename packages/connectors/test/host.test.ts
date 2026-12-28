import { fork } from "node:child_process";
import { channel } from "node:diagnostics_channel";
import { once } from "node:events";
import { setTimeout as wait } from "node:timers/promises";
import { describe, expect, it, vi } from "vitest";
import { BATCH_BYTES } from "../src/batch-bytes.ts";
import { EngineHost } from "../src/host/process.ts";
import {
  createConnectContext,
  type EngineEnd,
  HostGroup,
  hostedDriver,
  type RunOptions,
  type SourceEngineEnd,
  type StopOutcome,
  sqliteDriver,
} from "../src/index.ts";
import { RecordingRoom } from "./support/room.ts";
import { TEST_RUN } from "./support/run-id.ts";

const registration = (idleMs?: number) =>
  hostedDriver(sqliteDriver(), {
    entry: new URL("./support/host-engine.ts", import.meta.url),
    languages: [],
    configure: () => ({}),
    idleMs,
  });
const context = { ...createConnectContext(), resolveFile: async (path: string) => path };
const options = () => ({ runId: TEST_RUN, timeoutMs: 10000, signal: new AbortController().signal });
const restarted = {
  code: "query-failed",
  message: expect.stringMatching(/engine was restarted.*Run the question again/),
};

function alive(pid: number) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** Observe process transitions in rounds so a slow round costs no more than a fast one. */
async function untilEngine(ready: () => boolean) {
  for (let round = 0; round < 2000; round++) {
    if (ready()) return;
    await wait(5);
  }
  expect(ready()).toBe(true);
}

describe("a hosted driver", () => {
  it("shares one process per key and keeps unkeyed runs apart from them", async () => {
    const connection = await registration().connect(
      {},
      {
        ...context,
        engineKey: (id) => id.split("-")[0] || undefined,
      },
    );
    const run = (runId: string) => connection.run({ kind: "ok" }, { ...options(), runId });
    try {
      const [a, a2, b, unkeyed, unkeyed2] = await Promise.all(
        ["a-1", "a-2", "b-1", "-1", "-2"].map(run),
      );
      expect(a?.engineId).toBe(a2?.engineId);
      expect(unkeyed?.engineId).toBe(unkeyed2?.engineId);
      expect(new Set([a?.engineId, b?.engineId, unkeyed?.engineId]).size).toBe(3);
    } finally {
      await connection.close();
    }
  });

  it("bounds hosts apart across pools, waits without room and gives up a cancelled place", async () => {
    const waiting = new Set<string>();
    const together = new Set(["ordinary"]);
    const group = {
      ...context,
      hosts: new HostGroup(),
      engineKey: (id: string) => (together.has(id) ? undefined : id),
      waitingForEngine(id: string, message: string | undefined) {
        if (message) waiting.add(id);
        else waiting.delete(id);
      },
    };
    const driver = registration();
    const old = await driver.connect({}, group);
    const current = await driver.connect({}, group);
    const run = (runId: string, extra: Partial<RunOptions> = {}) =>
      current.run({ kind: "ok" }, { ...options(), runId, ...extra });
    try {
      const a = await old.run({ kind: "ok" }, { ...options(), runId: "a" });
      const b = await run("b");
      const room = new RecordingRoom(BATCH_BYTES);
      const abort = new AbortController();
      const cancelled = run("c", { room, signal: abort.signal });
      const queued = waiting.has("c");
      abort.abort();
      await expect(cancelled).rejects.toMatchObject({ code: "query-cancelled" });
      expect(queued).toBe(true);
      expect(waiting.size).toBe(0);
      await expect(run("d", { room, timeoutMs: 50 })).rejects.toMatchObject({
        code: "query-timeout",
        message: expect.stringContaining("waiting for this data source"),
      });
      const waitingForA = run("e", { room });
      const later = run("f");
      const ordinary = await run("ordinary");
      expect(waiting).toEqual(new Set(["e", "f"]));
      expect(room.firsts).toBe(0);
      await a.batches[Symbol.asyncIterator]().return?.();
      const e = await Promise.race([waitingForA, later]);
      expect(waiting).toEqual(new Set(["f"]));
      expect(room.firsts).toBe(1);
      // The later run can share again without waiting for either host to exit.
      together.add("f");
      group.hosts.changed();
      expect((await later).engineId).toBe(ordinary.engineId);
      expect(waiting.size).toBe(0);
      expect(alive(Number(a.engineId))).toBe(false);
      expect(new Set([e.engineId, b.engineId, ordinary.engineId]).size).toBe(3);
    } finally {
      await Promise.all([old.close(), current.close()]);
    }
  });

  it("lets one key hold only one host apart across pools, without blocking another key", async () => {
    const waiting = new Set<string>();
    const group = {
      ...context,
      hosts: new HostGroup(),
      engineKey: (id: string) => id[0],
      waitingForEngine(id: string, message: string | undefined) {
        if (message) waiting.add(id);
        else waiting.delete(id);
      },
    };
    const driver = registration();
    const old = await driver.connect({}, group);
    const current = await driver.connect({}, group);
    const run = (runId: string) => current.run({ kind: "ok" }, { ...options(), runId });
    try {
      const first = await old.run({ kind: "ok" }, { ...options(), runId: "a1" });
      const second = run("a2");
      const queued = waiting.has("a2");
      if (!queued) await second;
      expect(queued).toBe(true);
      const b = await run("b");
      expect(waiting).toEqual(new Set(["a2"]));
      await first.batches[Symbol.asyncIterator]().return?.();
      const moved = await second;
      expect(alive(Number(first.engineId))).toBe(false);
      expect(moved.engineId).not.toBe(b.engineId);
      expect(waiting.size).toBe(0);
    } finally {
      await Promise.all([old.close(), current.close()]);
    }
  });

  class Observed extends HostGroup {
    pool?: Parameters<HostGroup["acquire"]>[0];
    override acquire(...args: Parameters<HostGroup["acquire"]>) {
      this.pool = args[0];
      return super.acquire(...args);
    }
  }
  it("forgets a run and its read callback at every exit during dispatch", async () => {
    const hosts = new Observed();
    const connection = await registration().connect({}, { ...context, hosts });
    try {
      // Keep the child warm. Deliver its exit to just the new lease,
      // between successive promise continuations, even before dispatch.
      await connection.test();
      const pool = hosts.pool;
      if (!pool) throw new Error("No pool.");
      const listeners = new Set<() => void>();
      let available = true;
      const exits = vi.spyOn(EngineHost.prototype, "onExit").mockImplementation((listener) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      });
      const live = vi
        .spyOn(EngineHost.prototype, "available", "get")
        .mockImplementation(() => available);
      const requests = channel("novi.engine.request");
      let sent = 0;
      const notice = (event: unknown) => {
        if ((event as { method: string }).method === "run") sent++;
      };
      requests.subscribe(notice);
      try {
        for (let step = 0; step < 25; step++) {
          available = true;
          const before = sent;
          const runs = pool.ordinary.runs.size;
          const reports = pool.ordinary.reports.size;
          const pending = connection.run({ kind: "ok" }, { ...options(), reportRead: () => {} });
          for (let n = 0; n < step; n++) await Promise.resolve();
          const atExit = sent;
          available = false;
          for (const listener of listeners) listener();
          await pending.then(
            (handle) => handle.batches[Symbol.asyncIterator]().return?.(),
            (error) => expect(error).toMatchObject(restarted),
          );
          await new Promise<void>((resolve) => setImmediate(resolve));
          expect
            .soft(
              {
                sentAfterExit: sent - atExit,
                runs: pool.ordinary.runs.size - runs,
                reports: pool.ordinary.reports.size - reports,
                busy: pool.ordinary.busy,
                listeners: listeners.size,
              },
              `exit at continuation ${step}`,
            )
            .toEqual({
              sentAfterExit: 0,
              runs: 0,
              reports: 0,
              busy: false,
              listeners: 0,
            });
          expect(sent - before).toBeLessThanOrEqual(1);
        }
        expect(sent).toBeGreaterThan(0);
      } finally {
        requests.unsubscribe(notice);
        exits.mockRestore();
        live.mockRestore();
      }
    } finally {
      await connection.close();
    }
  });

  it("forgets the run and its read callback at every stop during opening", async () => {
    const hosts = new Observed();
    const driver = hostedDriver(sqliteDriver(), {
      entry: new URL("./support/host-engine.ts", import.meta.url),
      languages: [],
      configure: () => ({ atOnce: 2 }),
    });
    const connection = await driver.connect({}, { ...context, hosts });
    try {
      const first = await connection.run({ kind: "ok" }, options());
      const pool = hosts.pool;
      if (!pool) throw new Error("No pool.");
      const stale: number[] = [];
      // A warm host: walk each continuation until the request reaches the pipe.
      // A cancelled opening can also leave an exit callback on the warm host,
      // even when it never got as far as taking room or registering a cursor.
      const listeners = new Set<() => void>();
      const listen = EngineHost.prototype.onExit;
      const exits = vi.spyOn(EngineHost.prototype, "onExit").mockImplementation(function (
        this: typeof EngineHost.prototype,
        callback,
      ) {
        listeners.add(callback);
        const remove = listen.call(this, callback);
        return () => {
          listeners.delete(callback);
          remove();
        };
      });
      let sent = 0;
      const requests = channel("novi.engine.request");
      const notice = (event: unknown) => {
        if ((event as { method: string }).method === "run") sent++;
      };
      requests.subscribe(notice);
      try {
        for (let step = 0; !sent; step++) {
          if (step >= 100) throw new Error("No request reached the host.");
          const room = new RecordingRoom(BATCH_BYTES);
          const before = [pool.ordinary.runs.size, pool.ordinary.reports.size];
          const cancel = new AbortController();
          const stops: Promise<StopOutcome>[] = [];
          const pending = connection.run(
            { kind: "ok" },
            {
              ...options(),
              runId: "second",
              room,
              signal: cancel.signal,
              reportRead: () => {},
              lingering: (stop) => stops.push(stop),
            },
          );
          for (let n = 0; n < step; n++) await Promise.resolve();
          const atStop = { requests: sent, grants: room.firsts };
          cancel.abort();
          await expect(pending).rejects.toMatchObject({ code: "query-cancelled" });
          await Promise.all(stops);
          await new Promise<void>((resolve) => setImmediate(resolve));
          expect({ requests: sent, grants: room.firsts }, `stop at continuation ${step}`).toEqual(
            atStop,
          );
          if (
            listeners.size !== 0 ||
            pool.free !== 1 ||
            pool.ordinary.runs.size !== before[0] ||
            pool.ordinary.reports.size !== before[1]
          )
            stale.push(step);
        }
      } finally {
        exits.mockRestore();
        requests.unsubscribe(notice);
      }
      await first.batches[Symbol.asyncIterator]().return?.();
      expect(stale).toEqual([]);
      expect(pool.free).toBe(2);
      expect(pool.ordinary.busy).toBe(false);
      expect(pool.ordinary.runs.size + pool.ordinary.reports.size).toBe(0);
    } finally {
      await connection.close();
    }
  });

  it("retires a cancelled start before the next caller starts in its folder", async () => {
    const events = channel("novi.engine.host");
    const pids: number[] = [];
    const overlapping: number[] = [];
    const started = (event: unknown) => {
      overlapping.push(pids.filter(alive).length);
      pids.push((event as { pid: number }).pid);
    };
    events.subscribe(started);
    let signalStart = () => {};
    const reached = new Promise<void>((resolve) => {
      signalStart = resolve;
    });
    const connection = await registration().connect(
      {},
      {
        ...context,
        resolveFile: async (path) => {
          if (pids.length === 1) {
            signalStart();
            return new Promise<string>(() => {});
          }
          return path;
        },
      },
    );
    try {
      const cancel = new AbortController();
      const original = connection.run({ kind: "ok" }, { ...options(), signal: cancel.signal });
      await reached;
      cancel.abort();
      const next = connection.run({ kind: "ok" }, options());
      await expect(original).rejects.toMatchObject({ code: "query-cancelled" });
      await expect(next).resolves.toHaveProperty("engineId");
      expect(overlapping).toEqual([0, 0]);
    } finally {
      events.unsubscribe(started);
      await connection.close();
    }
  });

  it("closes a run waiting for its first room without a memory wake", async () => {
    const connection = await registration().connect({}, context);
    const room = new RecordingRoom(16, { notYet: 1 });
    let outcome: unknown;
    const result = connection
      .run({ kind: "ok" }, { ...options(), room })
      .catch((error: unknown) => {
        outcome = error;
      });
    try {
      await room.turning();
      await connection.close();
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(outcome).toMatchObject({
        code: "datasource-unavailable",
        message: "This data source was closed.",
      });
    } finally {
      room.offer();
      await result;
      await connection.close();
    }
  });

  it("sends the statement before a stop from its running notification", async () => {
    const cancel = new AbortController();
    const connection = await registration().connect({}, context);
    const requests = channel("novi.engine.request");
    const order: string[] = [];
    const notice = (event: unknown) => {
      const { method } = event as { method: string };
      if (method === "run" || method === "stop") order.push(method);
    };
    const stops: Promise<StopOutcome>[] = [];
    requests.subscribe(notice);
    try {
      await expect(
        connection.run(
          { kind: "ok" },
          {
            ...options(),
            signal: cancel.signal,
            place: {
              take() {},
              giveBack() {},
              started() {
                order.push("running");
                cancel.abort();
              },
            },
            lingering: (stop) => stops.push(stop),
          },
        ),
      ).rejects.toMatchObject({ code: "query-cancelled" });
      await Promise.all(stops);
      expect(order).toEqual(["run", "running", "stop"]);
    } finally {
      requests.unsubscribe(notice);
      await connection.close();
    }
  });

  it("checks for a pending stop again at dispatch, after the first grant", async () => {
    const cancel = new AbortController();
    const connection = await registration().connect({}, context);
    const requests = channel("novi.engine.request");
    const order: string[] = [];
    const notice = (event: unknown) => {
      const { method } = event as { method: string };
      if (method === "run" || method === "stop") order.push(method);
    };
    const room = new RecordingRoom(BATCH_BYTES);
    const first = room.first.bind(room);
    room.first = () => {
      cancel.abort();
      return first();
    };
    try {
      const earlier = await connection.run({ kind: "ok" }, { ...options(), signal: cancel.signal });
      requests.subscribe(notice);
      const later = await connection.run({ kind: "ok" }, { ...options(), runId: "later", room });
      expect(later.engineId).toBe(earlier.engineId);
      expect(order).toEqual(["stop", "run"]);
      expect(room.firsts).toBe(2);
      await later.batches[Symbol.asyncIterator]().return?.();
    } finally {
      requests.unsubscribe(notice);
      await connection.close();
    }
  });

  it("includes the client who cancelled when the engine cannot answer its stop", async () => {
    const ends: SourceEngineEnd[] = [];
    const connection = await registration().connect(
      {},
      { ...context, engineEnded: (end) => ends.push(end) },
    );
    const stopped: Promise<StopOutcome>[] = [];
    const cancel = new AbortController();
    try {
      const run = connection.run(
        { kind: "block" },
        {
          ...options(),
          signal: cancel.signal,
          reportRead: () => cancel.abort(),
          lingering: (stop) => stopped.push(stop),
        },
      );
      await expect(run).rejects.toMatchObject({ code: "query-cancelled" });
      expect(await Promise.all(stopped)).toEqual([{ confirmed: true }]);
      expect(ends).toEqual([
        expect.objectContaining({ cause: "unresponsive", runIds: [TEST_RUN] }),
      ]);
    } finally {
      await connection.close();
    }
  });

  it("reports just the runs in a host apart, even between pulls", async () => {
    const ends: SourceEngineEnd[] = [];
    const connection = await registration().connect(
      {},
      {
        ...context,
        engineKey: (id) => id[0],
        engineEnded: (end) => ends.push(end),
      },
    );
    const run = (runId: string) => connection.run({ kind: "ok" }, { ...options(), runId });
    try {
      const a = await run("a1");
      const done = await run("a2");
      await done.batches[Symbol.asyncIterator]().return?.();
      const b = await run("b1");
      const another = await run("a3");
      process.kill(Number(a.engineId), "SIGKILL");
      await untilEngine(() => ends.length === 1);
      expect(ends).toEqual([
        expect.objectContaining({
          apart: true,
          shared: true,
          waiting: 0,
          runIds: ["a1", "a3"],
        }),
      ]);
      await expect(another.batches[Symbol.asyncIterator]().next()).rejects.toMatchObject(restarted);
      expect((await b.batches[Symbol.asyncIterator]().next()).done).toBe(false);
    } finally {
      await connection.close();
    }
  });

  it("checks the key again when an engine ends before a waiting run's turn", async () => {
    let key: string | undefined;
    const driver = hostedDriver(sqliteDriver(), {
      entry: new URL("./support/host-engine.ts", import.meta.url),
      languages: [],
      configure: () => ({ atOnce: 1 }),
    });
    const connection = await driver.connect(
      {},
      {
        ...context,
        engineKey: () => key,
        engineEnded: () => {
          key = "apart";
        },
      },
    );
    try {
      const first = await connection.run({ kind: "ok" }, options());
      const queued = connection.run({ kind: "ok" }, options());
      process.kill(Number(first.engineId), "SIGKILL");
      const next = await queued;
      await next.batches[Symbol.asyncIterator]().return?.();
      expect((await connection.test()).version).not.toBe(next.engineId);
    } finally {
      await connection.close();
    }
  });

  it("checks the key again once its host has opened, and moves a run set apart meanwhile", async () => {
    let key: string | undefined;
    let stalled = false;
    let open = () => {};
    const held = new Promise<void>((resolve) => {
      open = resolve;
    });
    const connection = await registration().connect(
      {},
      {
        ...context,
        engineKey: (id) => (id === "moved" ? key : undefined),
        // The first host's opening waits here, as a slow engine's would.
        resolveFile: async (path: string) => {
          if (path === "file" && !stalled) {
            stalled = true;
            await held;
          }
          return path;
        },
      },
    );
    try {
      const moved = connection.run({ kind: "ok" }, { ...options(), runId: "moved" });
      await untilEngine(() => stalled);
      key = "apart";
      open();
      const apart = await moved;
      const ordinary = await connection.run({ kind: "ok" }, { ...options(), runId: "other" });
      expect(apart.engineId).not.toBe(ordinary.engineId);
    } finally {
      await connection.close();
    }
  });

  it("gives back a host apart before waiting for room and retires it when idle", async () => {
    const connection = await registration(80).connect({}, { ...context, engineKey: (id) => id });
    const room = new RecordingRoom(BATCH_BYTES, { notYet: 1 });
    try {
      const waiting = connection.run({ kind: "ok" }, { ...options(), runId: "a", room });
      await room.turning();
      const b = await connection.run({ kind: "ok" }, { ...options(), runId: "b" });
      const c = await connection.run({ kind: "ok" }, { ...options(), runId: "c" });
      await b.batches[Symbol.asyncIterator]().return?.();
      room.offer();
      const a = await waiting;
      expect(room.firsts).toBe(2);
      expect(a.engineId).not.toBe(c.engineId);
      await a.batches[Symbol.asyncIterator]().return?.();
      await untilEngine(() => !alive(Number(a.engineId)));
      expect(alive(Number(c.engineId))).toBe(true);
    } finally {
      await connection.close();
    }
  });

  it("receives no server environment, has its own heap and asks in both directions one batch at a time", async () => {
    const seen: string[] = [];
    vi.stubEnv("NOVI_HOST_CANARY", "server-only");
    const driver = registration();
    const connection = await driver.connect(
      {},
      {
        ...context,
        resolveFile: async (path) => {
          seen.push(path);
          return path;
        },
      },
    );
    try {
      const reports: (number | null)[] = [];
      const handle = await connection.run(
        { kind: "fail" },
        { ...options(), reportRead: (r) => reports.push(r.rows) },
      );
      const rows = handle.batches[Symbol.asyncIterator]();
      expect(Number(handle.engineId)).not.toBe(process.pid);
      expect(handle.columns[0]?.name).toBe("");
      expect(Number(handle.columns[0]?.databaseType)).toBeLessThan(600 * 1024 * 1024);
      expect(seen).toEqual(["file"]);
      expect(await rows.next()).toEqual({
        done: false,
        value: [[9007199254740993n, " 1.00 ", { byteLength: 15 }, null, 1]],
      });
      await wait(25);
      expect(seen).toEqual(["file", "1"]);
      expect(reports).toEqual([1]);
      await rows.next();
      expect(seen).toEqual(["file", "1", "2"]);
      expect(reports).toEqual([1, 2]);
      await expect(rows.next()).rejects.toMatchObject({
        code: "invalid-query",
        message: "Check the field.",
        details: { position: 4 },
      });
    } finally {
      vi.unstubAllEnvs();
      await connection.close();
    }
  });

  it("gives a host a smaller heap where the server has little memory, and its whole one elsewhere", async () => {
    const heap = async (limit: number) => {
      const memory = vi.spyOn(process, "constrainedMemory").mockReturnValue(limit);
      const connection = await registration().connect({}, context);
      try {
        const { columns } = await connection.run({ kind: "ok" }, options());
        return Number(columns[0]?.databaseType);
      } finally {
        memory.mockRestore();
        await connection.close();
      }
    };
    // The heap's limit counts its young generation, three times the size its flag gives.
    expect((await heap(4 * 1024 ** 3)) - (await heap(1024 ** 3))).toBeGreaterThan(20 * 1024 ** 2);
  });

  it("retires an idle host, rechecks files and keeps a paused stream through idle time", async () => {
    let checks = 0;
    const connection = await registration(50).connect(
      {},
      {
        ...context,
        resolveFile: async (path) => {
          if (path === "file") checks++;
          return path;
        },
      },
    );
    try {
      const handle = await connection.run({ kind: "ok" }, options());
      const rows = handle.batches[Symbol.asyncIterator]();
      await rows.next();
      await wait(100);
      expect(alive(Number(handle.engineId))).toBe(true);
      await rows.next();
      expect(await rows.next()).toMatchObject({
        done: true,
        value: { complete: false, cut: "rows" },
      });
      await untilEngine(() => !alive(Number(handle.engineId)));
      expect((await connection.test()).version).not.toBe(handle.engineId);
      expect(checks).toBe(2);
    } finally {
      await connection.close();
    }
  });

  it("kills an unanswered stop, confirms exit, fails neighbouring rows and reopens", async () => {
    const connection = await registration().connect({}, context);
    try {
      const other = await connection.run({ kind: "ok" }, options());
      const rows = other.batches[Symbol.asyncIterator]();
      await rows.next();
      const stops: Promise<StopOutcome>[] = [];
      await expect(
        connection.run(
          { kind: "hang" },
          { ...options(), timeoutMs: 100, lingering: (stop) => stops.push(stop) },
        ),
      ).rejects.toMatchObject({ code: "query-timeout" });
      expect(alive(Number(other.engineId))).toBe(true);
      await expect(stops[0]).resolves.toEqual({ confirmed: true });
      expect(alive(Number(other.engineId))).toBe(false);
      await expect(rows.next()).rejects.toMatchObject(restarted);
      expect((await connection.test()).version).not.toBe(other.engineId);
    } finally {
      await connection.close();
    }
  });

  it("backs off across fresh pools of a registration when its host dies during startup", async () => {
    const events = channel("novi.engine.host");
    const driver = registration();
    let starts = 0;
    const watch = () => starts++;
    events.subscribe(watch);
    try {
      for (let i = 0; i < 5; i++) {
        const connection = await driver.connect({ die: true }, context);
        await expect(connection.test()).rejects.toMatchObject(restarted);
        await connection.close();
      }
      expect(starts).toBe(1);
      await wait(300);
      const next = await driver.connect({}, context);
      try {
        await next.test();
      } finally {
        await next.close();
      }
      expect(starts).toBe(2);
    } finally {
      events.unsubscribe(watch);
    }
  });

  it("keeps one data source's failures to start from delaying another's start", async () => {
    const events = channel("novi.engine.host");
    const driver = registration();
    let starts = 0;
    const watch = () => starts++;
    events.subscribe(watch);
    try {
      const broken = await driver.connect({ die: true }, context);
      await expect(broken.test()).rejects.toMatchObject(restarted);
      // Its delay has begun: asked again at once, nothing is started.
      await expect(broken.test()).rejects.toMatchObject(restarted);
      await broken.close();
      expect(starts).toBe(1);
      const sound = await driver.connect({}, context);
      try {
        expect(Number((await sound.test()).version)).toBeGreaterThan(1);
      } finally {
        await sound.close();
      }
      expect(starts).toBe(2);
    } finally {
      events.unsubscribe(watch);
    }
  });

  it("tells how a host ended, unless a run or its pool ended it", async () => {
    const ends: EngineEnd[] = [];
    const told = {
      ...context,
      // The second batch waits on the server for as long as the test wants.
      resolveFile: (path: string) =>
        path === "2" ? new Promise<string>(() => undefined) : Promise.resolve(path),
      engineEnded: (end: EngineEnd) => void ends.push(end),
    };
    const driver = registration();
    const dying = await driver.connect({ die: true }, told);
    await expect(dying.test()).rejects.toMatchObject(restarted);
    await dying.close();
    expect(ends).toEqual([
      { cause: "ended", code: 1, signal: null, waiting: 1, shared: true, apart: false, runIds: [] },
    ]);

    const connection = await driver.connect({}, told);
    try {
      const handle = await connection.run({ kind: "ok" }, options());
      const rows = handle.batches[Symbol.asyncIterator]();
      await rows.next();
      const next = rows.next();
      await wait(50);
      process.kill(Number(handle.engineId), "SIGKILL");
      await expect(next).rejects.toMatchObject(restarted);
      expect(ends.slice(1)).toEqual([
        {
          cause: "ended",
          code: null,
          signal: "SIGKILL",
          waiting: 1,
          shared: true,
          apart: false,
          runIds: [TEST_RUN],
        },
      ]);

      // A statement whose stop is not answered, in a host that has started: the server ends
      // the host itself.
      expect(Number((await connection.test()).version)).toBeGreaterThan(1);
      const stops: Promise<StopOutcome>[] = [];
      await expect(
        connection.run(
          { kind: "hang" },
          { ...options(), timeoutMs: 100, lingering: (stop) => stops.push(stop) },
        ),
      ).rejects.toMatchObject({ code: "query-timeout" });
      await expect(stops[0]).resolves.toEqual({ confirmed: true });
      expect(ends.slice(2)).toEqual([
        {
          cause: "unresponsive",
          code: null,
          signal: "SIGKILL",
          waiting: 2,
          shared: true,
          apart: false,
          runIds: [TEST_RUN],
        },
      ]);

      // A host its pool closes is an ordinary end.
      expect(Number((await connection.test()).version)).toBeGreaterThan(1);
    } finally {
      await connection.close();
    }
    expect(ends).toHaveLength(3);
  });

  it("ends a stalled startup when the last of two waiting runs is cancelled", async () => {
    const hosts = channel("novi.engine.host");
    let pid = 0;
    const launched = (event: unknown) => {
      pid = (event as { pid: number }).pid;
    };
    hosts.subscribe(launched);
    const connection = await registration().connect(
      {},
      {
        ...context,
        resolveFile: () => new Promise<string>(() => undefined),
      },
    );
    const first = new AbortController();
    const last = new AbortController();
    const start = (signal: AbortSignal) =>
      expect(connection.run({ kind: "ok" }, { ...options(), signal })).rejects.toMatchObject({
        code: "query-cancelled",
      });
    try {
      const a = start(first.signal);
      const b = start(last.signal);
      await untilEngine(() => pid > 1);
      first.abort();
      await a;
      expect(alive(pid)).toBe(true);
      last.abort();
      await b;
      await untilEngine(() => !alive(pid));
    } finally {
      hosts.unsubscribe(launched);
      await connection.close();
    }
  });

  it("keeps the replacement cursor's reports when a dead cursor returns late", async () => {
    const connection = await registration().connect({}, context);
    try {
      const old = await connection.run({ kind: "ok" }, options());
      const pid = Number(old.engineId);
      expect(pid).toBeGreaterThan(1);
      process.kill(pid, "SIGKILL");
      await untilEngine(() => !alive(pid));
      const reports: (number | null)[] = [];
      const current = await connection.run(
        { kind: "ok" },
        { ...options(), reportRead: (r) => reports.push(r.rows) },
      );
      await expect(old.batches[Symbol.asyncIterator]().next()).rejects.toMatchObject(restarted);
      for await (const _batch of current.batches) {
        // Drain this cursor after the other one released its place.
      }
      expect(reports).toEqual([1, 2]);
    } finally {
      await connection.close();
    }
  });

  it("sends its host nothing of a run that waits for its first room", async () => {
    const seen: string[] = [];
    const connection = await registration().connect(
      {},
      {
        ...context,
        resolveFile: async (path) => {
          seen.push(path);
          return path;
        },
      },
    );
    try {
      const room = new RecordingRoom(BATCH_BYTES, { notYet: 1 });
      const waiting = connection.run({ kind: "texts", lengths: [1] }, { ...options(), room });
      await room.turning();
      await wait(100);
      // The host was started and given back: it heard nothing of the run.
      expect(seen).toEqual(["file"]);
      room.offer();
      const handle = await waiting;
      expect(seen).toEqual(["file", "texts"]);
      const rows = handle.batches[Symbol.asyncIterator]();
      expect(await rows.next()).toEqual({ done: false, value: [["x"]] });
      expect(await rows.next()).toEqual({ done: true, value: { complete: true } });
      expect({
        firsts: room.firsts,
        readied: room.readied,
        turns: room.turns,
        early: room.early,
        left: room.taken,
      }).toEqual({ firsts: 2, readied: 1, turns: 1, early: 0, left: 0 });
    } finally {
      await connection.close();
    }
  });

  it("takes a batch's rows from its host as its run has room for them, and asks for the room of one it has not", async () => {
    const connection = await registration().connect({}, context);
    try {
      const mb = 1024 * 1024;
      // Three rows of 1.5 MB and one of 6 MB in the host's one batch, to a run with room for 4 MB.
      const lengths = [1.5 * mb, 1.5 * mb, 1.5 * mb, 6 * mb];
      const room = new RecordingRoom(BATCH_BYTES);
      const handle = await connection.run({ kind: "texts", lengths }, { ...options(), room });
      const rows = handle.batches[Symbol.asyncIterator]();
      const batches: number[][] = [];
      const taken: number[] = [];
      for (;;) {
        const next = await rows.next();
        if (next.done) break;
        batches.push(next.value.map((row) => String(row[0]).length));
        taken.push(room.peak);
      }
      expect(batches).toEqual([[1.5 * mb, 1.5 * mb], [1.5 * mb], [6 * mb]]);
      // A batch's room before each read, and the large row's before it left its host.
      expect(room.asks).toEqual([BATCH_BYTES, BATCH_BYTES, BATCH_BYTES, 6 * mb + 3, BATCH_BYTES]);
      expect({
        overdrawn: room.overdrawn,
        grownTakes: room.grownTakes,
        refusedTakes: room.refusedTakes,
        peak: room.peak,
        left: room.taken,
      }).toEqual({ overdrawn: 0, grownTakes: 0, refusedTakes: 0, peak: 6 * mb + 3, left: 0 });
      expect(taken).toEqual([3 * mb + 6, 3 * mb + 6, 6 * mb + 3]);
    } finally {
      await connection.close();
    }
  });

  it("leaves a row in its host when its run is refused the row's room", async () => {
    const connection = await registration().connect({}, context);
    try {
      const mb = 1024 * 1024;
      const room = new RecordingRoom(BATCH_BYTES, { grant: "refuse" });
      const handle = await connection.run(
        { kind: "texts", lengths: [1 * mb, 8 * mb, 1 * mb] },
        { ...options(), room },
      );
      const rows = handle.batches[Symbol.asyncIterator]();
      expect((await rows.next()).value).toHaveLength(1);
      await expect(rows.next()).rejects.toMatchObject({ code: "rate-limited", message: "no room" });
      // The row the room was refused was never taken in to be dropped.
      expect({ peak: room.peak, refusedTakes: room.refusedTakes, left: room.taken }).toEqual({
        peak: 1 * mb + 3,
        refusedTakes: 0,
        left: 0,
      });
      const after = await connection.run({ kind: "texts", lengths: [2] }, options());
      expect((await after.batches[Symbol.asyncIterator]().next()).value).toEqual([["xx"]]);
    } finally {
      await connection.close();
    }
  });

  it("leaves no process even if its parent dies during a blocking step", async () => {
    const parent = fork(new URL("./support/host-parent.ts", import.meta.url), {
      execArgv: [],
      env: {},
    });
    const exited = once(parent, "exit");
    let pid: number | undefined;
    try {
      const [child] = await once(parent, "message", { signal: AbortSignal.timeout(5000) });
      pid = Number(child);
      expect(alive(pid)).toBe(true);
      parent.kill("SIGKILL");
      await exited;
      await untilEngine(() => !alive(Number(pid)));
    } finally {
      if (!parent.killed) parent.kill("SIGKILL");
      await exited;
      if (pid && alive(pid)) process.kill(pid, "SIGKILL");
    }
  });
});

it("ends a process past its resident limit even with no statement timer", async () => {
  const child = fork(
    new URL("../src/host/child.ts", import.meta.url),
    [new URL("./support/host-engine.ts", import.meta.url).href, String(process.pid), "1048576"],
    {
      execArgv: [],
      env: {},
      serialization: "advanced",
      stdio: ["ignore", "ignore", "ignore", "ipc"],
    },
  );
  const exit = once(child, "exit");
  try {
    await expect(once(child, "exit", { signal: AbortSignal.timeout(3000) })).resolves.toEqual([
      null,
      "SIGKILL",
    ]);
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    await exit;
  }
});
