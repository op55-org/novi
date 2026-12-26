import { ResourcePool, RunControl } from "@novi/connectors";
import { afterEach, describe, expect, it, vi } from "vitest";
import { type MemoryPerson, MemoryRefusal, ResultMemory } from "../src/pipeline/memory.ts";
import { type Attempt, ServerRoom, WaitBudget, withRoom } from "../src/pipeline/room.ts";
import { waitFor } from "./support/waiting.ts";

/**
 * A run's room on the server (`pipeline/room.ts`): how it grows, how a
 * refusal is known, and how a run that cannot have room runs again. Bytes
 * here are small numbers against a memory of 100.
 */

const FAR = () => Date.now() + 600_000;
const never = new AbortController().signal;

const makings = (
  memory: ResultMemory,
  person: MemoryPerson,
  more: { deadline?: () => number; budget?: WaitBudget; cap?: number; ahead?: number } = {},
) => ({
  memory,
  person,
  cap: more.cap ?? 100,
  ahead: more.ahead ?? 0,
  signal: never,
  budget: more.budget ?? new WaitBudget(600_000),
  deadline: more.deadline ?? FAR,
  pause: () => () => {},
});

/** A room of `person`'s that has grown to hold, and taken, `bytes`. */
async function holding(memory: ResultMemory, person: MemoryPerson, bytes: number, more = {}) {
  const room = new ServerRoom(makings(memory, person, more));
  await room.ready();
  await room.ask(bytes);
  expect(room.take(bytes)).toBe(true);
  return room;
}

/** The clocks as `ms` later, with no timer fired meanwhile: what a server busy that long reads. */
function busyFor(ms: number): void {
  vi.spyOn(Date, "now").mockReturnValue(Date.now() + ms);
  vi.spyOn(performance, "now").mockReturnValue(performance.now() + ms);
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("a refusal of room", () => {
  it("charges successful growth before the next wait for room", async () => {
    vi.useFakeTimers({ toFake: ["Date", "performance", "setTimeout", "clearTimeout"] });
    const memory = new ResultMemory(100, 15_000, 10);
    const busy = await memory.reserve("busy", 90, never);
    const budget = new WaitBudget(1000);
    const room = new ServerRoom(makings(memory, "reader", { budget }));
    try {
      expect(room.first()).toBe(true);
      const first = room.ask(20);
      await vi.advanceTimersByTimeAsync(800);
      busy.shrink(80);
      await first;
      expect(budget.left).toBe(200);
      const second = expect(room.ask(30)).rejects.toMatchObject({ why: "waited" });
      await vi.advanceTimersByTimeAsync(201);
      busy.release();
      await second;
    } finally {
      room.release();
      busy.release();
      vi.useRealTimers();
    }
  });

  it("is a standstill's when a standstill chooses it after its run's deadline, before its wait's own end", async () => {
    const memory = new ResultMemory(100, 600_000, 10);
    const older = await holding(memory, "bo", 30);
    // Its wait to grow is bounded by its deadline, sooner than its budget.
    const deadline = Date.now() + 60_000;
    const younger = await holding(memory, "ada", 60, { deadline: () => deadline });
    const waits = younger.ask(40).then(
      () => null,
      (error: unknown) => error,
    );
    expect(memory.growing).toBe(1);
    // Past the deadline, and before the wait's timer can fire, the older grows too: every byte
    // held waits to grow, and the standstill chooses the younger.
    busyFor(60_005);
    const olderGrows = older.ask(20);
    const refusal = await waits;
    expect(refusal).toBeInstanceOf(MemoryRefusal);
    expect({ why: (refusal as MemoryRefusal).why, again: younger.refusal?.again }).toEqual({
      why: "standstill",
      again: true,
    });
    younger.release();
    await olderGrows;
    expect({ older: older.held, held: memory.held }).toEqual({ older: 50, held: 50 });
    older.release();
    expect(memory.held).toBe(0);
  });

  it("is the statement's time when its run's deadline bounded its wait, and the server's busy words when its budget did", async () => {
    vi.useFakeTimers({ toFake: ["Date", "performance", "setTimeout", "clearTimeout"] });
    const memory = new ResultMemory(100, 600_000, 10);
    const others = await memory.reserve(null, 70, never);
    const deadline = Date.now() + 100;
    const byDeadline = await holding(memory, "ada", 20, { deadline: () => deadline });
    const timing = byDeadline.ask(30).catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(100);
    expect(await timing).toMatchObject({ code: "query-timeout" });
    // Its run's time, not a refusal of room: the run does not run again for it.
    expect(byDeadline.refusal).toBeNull();
    byDeadline.release();

    const byBudget = await holding(memory, "ada", 20, { budget: new WaitBudget(30) });
    const refusing = byBudget.ask(30).catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(30);
    const refused = await refusing;
    expect(refused).toBeInstanceOf(MemoryRefusal);
    expect(refused).toMatchObject({
      code: "rate-limited",
      why: "waited",
      message: expect.stringMatching(/The server is busy holding other large results/),
    });
    expect(byBudget.refusal?.again).toBe(false);
    byBudget.release();
    others.release();
    expect(memory.held).toBe(0);
  });
});

describe("a row left at its engine", () => {
  it("is given its room and a batch ahead where the server has it now, and only its own where it has not", async () => {
    const memory = new ResultMemory(100, 600_000, 10);
    const room = new ServerRoom(makings(memory, "ada", { cap: 60, ahead: 20 }));
    await room.ready();
    // 15 asked: 15 and 20 ahead, so the next rows need not ask.
    await room.ask(15);
    expect(room.take(15)).toBe(true);
    expect({ held: room.held, taken: room.taken }).toEqual({ held: 35, taken: 15 });
    // With 50 held by others, 20 ahead would pass the server's 100: it grows to what it asks.
    const others = await memory.reserve(null, 50, never);
    await room.ask(25);
    expect({ held: room.held, server: memory.held }).toEqual({ held: 40, server: 90 });
    others.release();
    // Never past the result's limit.
    await room.ask(40);
    expect(room.held).toBe(60);
    room.release();
    // A take that leaves less than half of what it keeps ahead grows it by that, at once.
    const taking = new ServerRoom(makings(memory, "bo", { cap: 60, ahead: 10 }));
    await taking.ready();
    expect(taking.take(4)).toBe(true);
    expect(taking.held).toBe(10);
    expect(taking.take(2)).toBe(true);
    expect({ held: taking.held, taken: taking.taken }).toEqual({ held: 16, taken: 6 });
    taking.release();
    expect(memory.held).toBe(0);
  });
});

describe("a row in hand", () => {
  it("is given room at once where the server has it, dropped where it has not, and counted past the result's limit", async () => {
    const memory = new ResultMemory(100, 600_000, 10);
    const room = new ServerRoom(makings(memory, "ada", { cap: 50 }));
    await room.ready();
    expect(room.take(40)).toBe(true);
    expect({ held: room.held, taken: room.taken }).toEqual({ held: 40, taken: 40 });
    const others = await memory.reserve(null, 58, never);
    // 5 more would pass the server's 100: dropped, and its run told it may run again.
    expect(room.take(5)).toBe(false);
    expect({ held: room.held, taken: room.taken, again: room.refusal?.again }).toEqual({
      held: 40,
      taken: 40,
      again: true,
    });
    others.release();
    // Past the result's limit, a driver's slack is counted, never refused.
    const whole = new ServerRoom({ ...makings(memory, "bo", { cap: 50 }), whole: true });
    await whole.ready();
    expect(whole.take(50)).toBe(true);
    expect(whole.take(4)).toBe(true);
    expect({ held: whole.held, taken: whole.taken, refusal: whole.refusal }).toEqual({
      held: 50,
      taken: 54,
      refusal: null,
    });
    room.release();
    whole.release();
    expect(memory.held).toBe(0);
  });
});

describe("a run's first room", () => {
  /** A source's connections, `size` of them. */
  const connections = (size: number) =>
    new ResourcePool<symbol>(size, {
      create: async () => Symbol("connection"),
      destroy: () => undefined,
    });
  /** A run of `room`'s, as a driver starts one. */
  const runOf = (room: ServerRoom) =>
    new RunControl({ runId: "run", signal: never, timeoutMs: 600_000, room });
  const soon = async (check: () => boolean) => {
    for (let turn = 0; turn < 1_000 && !check(); turn++) {
      await new Promise((resolve) => setImmediate(resolve));
    }
    expect(check()).toBe(true);
  };

  it("is taken only at once, and waited for holding nothing", async () => {
    const memory = new ResultMemory(100, 600_000, 10);
    const others = await memory.reserve(null, 95, never);
    const paused: string[] = [];
    const room = new ServerRoom({
      ...makings(memory, "ada"),
      pause: () => {
        paused.push("stopped");
        return () => paused.push("running");
      },
    });
    expect(room.first()).toBe(false);
    const turn = room.turn();
    others.release();
    await turn;
    // Its turn came, its run's time stopped meanwhile: it holds nothing until it comes for its room.
    expect({ held: room.held, memory: memory.held, paused }).toEqual({
      held: 0,
      memory: 0,
      paused: ["stopped", "running"],
    });
    expect(room.first()).toBe(true);
    expect({ held: room.held, memory: memory.held, waiting: memory.waiting }).toEqual({
      held: 10,
      memory: 10,
      waiting: 0,
    });
    room.release();
    expect(memory.held).toBe(0);
  });

  it("is refused, its run not to run again, where its turn does not come in time", async () => {
    const memory = new ResultMemory(100, 600_000, 10);
    const others = await memory.reserve(null, 95, never);
    const room = new ServerRoom({ ...makings(memory, "ada"), budget: new WaitBudget(0) });
    expect(room.first()).toBe(false);
    const refused = await room.turn().catch((error: unknown) => error);
    expect(refused).toBeInstanceOf(MemoryRefusal);
    expect(room.refusal).toMatchObject({ again: false, error: { why: "waited" } });
    expect({ held: memory.held, waiting: memory.waiting }).toEqual({ held: 95, waiting: 0 });
    others.release();
  });

  it("spends one allowance on the first grant and on growing the result", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance", "Date"] });
    const memory = new ResultMemory(100, 600_000, 10);
    const earlier = await memory.reserve(null, 95, never);
    const room = new ServerRoom(makings(memory, "ada", { budget: new WaitBudget(1000) }));
    try {
      expect(room.first()).toBe(false);
      const turn = room.turn();
      await vi.advanceTimersByTimeAsync(800);
      earlier.shrink(90);
      await turn;
      expect(room.first()).toBe(true);
      const growth = room.ask(20).then(
        () => "granted",
        (error: MemoryRefusal) => error.why,
      );
      await vi.advanceTimersByTimeAsync(800);
      earlier.release();
      expect(await growth).toBe("waited");
    } finally {
      earlier.release();
      room.release();
      vi.useRealTimers();
    }
  });

  it("has its turn's whole time once its driver brings a connection, however long that took", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance", "Date"] });
    try {
      const memory = new ResultMemory(100, 600_000, 10);
      const others = await memory.reserve(null, 95, never);
      const room = new ServerRoom({ ...makings(memory, "ada"), budget: new WaitBudget(1000) });
      // Its driver waits for a connection for longer than its turn may take: no wait for room.
      vi.advanceTimersByTime(5000);
      expect(room.first()).toBe(false);
      const turn = room.turn().then(
        () => "turned",
        (error: unknown) => (error as MemoryRefusal).why,
      );
      // Most of its turn's time passes, and its turn comes within it.
      await vi.advanceTimersByTimeAsync(900);
      others.release();
      expect(await turn).toBe("turned");
      expect(room.refusal).toBeNull();
      expect(room.first()).toBe(true);
      room.release();
      // Another's turn does not come within its time: it waited that long itself, and no longer.
      const again = await memory.reserve(null, 95, never);
      const late = new ServerRoom({ ...makings(memory, "bo"), budget: new WaitBudget(1000) });
      vi.advanceTimersByTime(5000);
      expect(late.first()).toBe(false);
      const refused = late.turn().then(
        () => "turned",
        (error: unknown) => (error as MemoryRefusal).why,
      );
      await vi.advanceTimersByTimeAsync(900);
      expect(late.refusal).toBeNull();
      await vi.advanceTimersByTimeAsync(200);
      expect(await refused).toBe("waited");
      expect(late.refusal).toMatchObject({ again: false, started: false });
      again.release();
      late.release();
      expect({ held: memory.held, waiting: memory.waiting }).toEqual({ held: 0, waiting: 0 });
    } finally {
      vi.useRealTimers();
    }
  });

  it("is left alone when its run ends while it waits", async () => {
    const memory = new ResultMemory(100, 600_000, 10);
    const others = await memory.reserve(null, 95, never);
    const room = new ServerRoom(makings(memory, "ada"));
    expect(room.first()).toBe(false);
    const turn = room.turn().catch((error: unknown) => (error as { code?: string }).code);
    room.release();
    expect(await turn).toBe("query-cancelled");
    others.release();
    expect({ held: memory.held, waiting: memory.waiting }).toEqual({ held: 0, waiting: 0 });
  });

  it("leaves its source's connection to other work while its run waits for it", async () => {
    const memory = new ResultMemory(100, 600_000, 10);
    const others = await memory.reserve(null, 95, never);
    const pool = connections(1);
    const room = new ServerRoom(makings(memory, "ada"));
    const control = runOf(room);
    let gaveBack = 0;
    const leasing = control.leased(
      () => pool.acquire(control),
      (unused) => {
        gaveBack++;
        pool.release(unused, true);
      },
    );
    await soon(() => memory.starting === 1 && gaveBack === 1);
    // Work that needs no memory has the source's one connection meanwhile.
    const borrowed = await pool.acquire();
    expect(room.held).toBe(0);
    // Its turn comes while the connection is out: it holds nothing until it has both.
    others.release();
    await soon(() => memory.starting === 0);
    expect({ held: room.held, memory: memory.held }).toEqual({ held: 0, memory: 0 });
    pool.release(borrowed, true);
    const lease = await leasing;
    expect({ held: room.held, gaveBack }).toEqual({ held: 10, gaveBack: 1 });
    pool.release(lease, true);
    control.dispose();
    room.release();
    expect(memory.held).toBe(0);
  });

  it("holds no memory while its run waits for a connection, so a run holding one can grow", async () => {
    const memory = new ResultMemory(100, 600_000, 10);
    const pool = connections(1);
    // Another person's run holds the only connection, and nearly all the memory.
    const taken = await pool.acquire();
    const other = await holding(memory, "bo", 85);
    const room = new ServerRoom(makings(memory, "ada"));
    const control = runOf(room);
    const leasing = control.leased(
      () => pool.acquire(control),
      (unused) => pool.release(unused, true),
    );
    await soon(() => true);
    expect({ held: room.held, waiting: memory.waiting }).toEqual({ held: 0, waiting: 0 });
    // The run that holds the connection grows into what a waiting run would have held.
    await other.ask(15);
    expect(other.held).toBe(100);
    other.release();
    pool.release(taken, true);
    await leasing;
    expect(room.held).toBe(10);
    control.dispose();
    room.release();
    expect(memory.held).toBe(0);
  });
});

describe("a run that cannot have room", () => {
  /** An attempt that takes `bytes` in hand, as a driver does, and says whether its rows were cut. */
  const taking =
    (bytes: number, seen: number[]) =>
    async (room: ServerRoom): Promise<Attempt<number>> => {
      await room.ready();
      // What it holds as it starts: a first grant, or its whole limit.
      seen.push(room.held);
      const took = room.take(bytes);
      return { value: room.taken, cut: !took };
    };

  it("gives back what it holds and runs once more with its whole limit, holding nothing while it waits for it", async () => {
    const memory = new ResultMemory(100, 600_000, 10);
    const others = await memory.reserve(null, 60, never);
    const learned = { reserved: false };
    const seen: number[] = [];
    let waits = 0;
    const running = withRoom(
      {
        ...makings(memory, "ada", { cap: 50 }),
        learned,
        onWait: () => {
          waits++;
          // Holding nothing of its own while it waits for its whole limit.
          expect({ held: memory.held, ada: memory.heldBy("ada") }).toEqual({ held: 60, ada: 0 });
        },
      },
      taking(45, seen),
    );
    await waitFor(() => memory.waiting === 1, "its wait for its whole limit");
    expect(memory.held).toBe(60);
    others.release();
    const { value, room } = await running;
    expect({ attempts: seen.length, waits, value, held: room.held, learned }).toEqual({
      attempts: 2,
      waits: 1,
      value: 45,
      held: 50,
      learned: { reserved: true },
    });
    expect(seen).toEqual([10, 50]);
    room.release();
    expect(memory.held).toBe(0);
  });

  it("is as old as when it first ran, so it takes its whole limit before a run that began after it", async () => {
    const memory = new ResultMemory(100, 600_000, 10);
    const others = await memory.reserve(null, 85, never);
    const seen: number[] = [];
    const running = withRoom(
      { ...makings(memory, "ada", { cap: 50 }), learned: { reserved: false } },
      taking(45, seen),
    );
    // A run that began after it waits for its first grant, in the line before the first is sent back.
    const younger = memory.firstPlace("bo", 50);
    expect(younger.take()).toBeNull();
    await waitFor(() => memory.waiting === 2, "both runs' waits");
    // Sent back, the older run waits for its whole limit ahead of the younger: the room there
    // is for a first grant is not given past it.
    expect({ attempts: seen.length, held: memory.held }).toEqual({ attempts: 1, held: 85 });
    expect(younger.take()).toBeNull();
    others.shrink(40);
    const { room } = await running;
    expect(seen).toEqual([10, 50]);
    expect(younger.take()?.bytes).toBe(10);
    room.release();
    others.release();
  });

  it("waits for its connection holding nothing, so a run holding a connection can grow", async () => {
    const memory = new ResultMemory(100, 600_000, 10);
    // Another person's run holds the only connection, and grows within a short budget.
    const other = await holding(memory, "bo", 50, { budget: new WaitBudget(200) });
    let free = () => {};
    const connection = new Promise<void>((resolve) => {
      free = resolve;
    });
    const seen: number[] = [];
    const running = withRoom(
      { ...makings(memory, "ada", { cap: 50 }), learned: { reserved: true } },
      async (room) => {
        // Its turn for the connection, then its whole limit.
        await connection;
        await room.ready();
        seen.push(room.held);
        return { value: room.held, cut: false };
      },
    );
    const grown = await other.ask(40).then(
      () => other.held,
      (error: unknown) => error,
    );
    expect({ grown, held: memory.held }).toEqual({ grown: 90, held: 90 });
    other.release();
    free();
    const { room } = await running;
    expect(seen).toEqual([50]);
    room.release();
    expect(memory.held).toBe(0);
  });

  it("starts with its whole limit where its execution learned it needs it", async () => {
    const memory = new ResultMemory(100, 600_000, 10);
    const seen: number[] = [];
    const { room } = await withRoom(
      { ...makings(memory, "ada", { cap: 50 }), learned: { reserved: true } },
      taking(45, seen),
    );
    expect(seen).toEqual([50]);
    room.release();
  });

  it("is refused in the words of what it waited for once its one budget is spent", async () => {
    vi.useFakeTimers({ toFake: ["Date", "performance", "setTimeout", "clearTimeout"] });
    const memory = new ResultMemory(100, 600_000, 10);
    const others = await memory.reserve(null, 60, never);
    const seen: number[] = [];
    const budget = new WaitBudget(40);
    let begun = 0;
    const attempt = taking(45, seen);
    const running = withRoom(
      { ...makings(memory, "ada", { cap: 50, budget }), learned: { reserved: false } },
      (room) => {
        begun++;
        return attempt(room);
      },
    ).catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(40);
    const refused = await running;
    expect(refused).toBeInstanceOf(MemoryRefusal);
    expect(refused).toMatchObject({
      why: "waited",
      message: expect.stringMatching(/The server is busy holding other large results/),
    });
    // It ran once: the wait for its whole limit ran out before it could run again. It was
    // begun twice and no more: a run refused its whole limit is not sent round again.
    expect({ attempts: seen.length, begun, left: budget.left, held: memory.held }).toEqual({
      attempts: 1,
      begun: 2,
      left: 0,
      held: 60,
    });
    others.release();
  });
});
