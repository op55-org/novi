import { describe, expect, it, vi } from "vitest";
import { type Admission, RunGate } from "../src/pipeline/limits.ts";
import {
  allocate,
  classCaps,
  type Demand,
  LocalPlaces,
  MAX_STATEMENT_LIMIT,
  reservedFor,
  settle,
  type WorkClass,
} from "../src/pipeline/shares.ts";

/**
 * Places for runs at data sources: each run waits only on the limit that is
 * full, one person's waiting runs never cost anyone else a place, classes
 * of work keep to their parts of a source's limit, and the division of a
 * limit among servers is fair and never more than the limit.
 */

const limits = {
  perUser: 1,
  maintenancePerSource: 1,
  queueWaitMs: 5_000,
  queueLength: 3,
  userQueueLength: 5,
};

const signal = () => new AbortController().signal;

/** A gate alone, as in embedded mode. */
const gateOf = (overrides: Partial<typeof limits> = {}) => {
  const resolved = { ...limits, ...overrides };
  return new RunGate(resolved, new LocalPlaces(resolved.maintenancePerSource));
};

/** A run of `user` (null: the system's) at source `shop`, limited to `limit`. */
const run = (
  user: string | null,
  limit = 4,
  workClass: WorkClass = user === null ? "maintenance" : "question",
): Admission => ({ userId: user, source: { id: "shop", limit }, workClass });

/** Whether a promise has settled after the event loop has turned. */
async function settled(promise: Promise<unknown>): Promise<boolean> {
  let done = false;
  promise.then(
    () => {
      done = true;
    },
    () => {
      done = true;
    },
  );
  await new Promise((resolve) => setImmediate(resolve));
  return done;
}

describe("the run gate", () => {
  it.each(["question", "download", "maintenance"] as const)(
    "spends its wait just once across two source queues (%s)",
    async (workClass) => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
      try {
        const gate = gateOf({ queueWaitMs: 1000 });
        const take = (who: string) =>
          gate.enter(run(who, workClass === "question" ? 1 : 2, workClass), { signal: signal() });
        const first = await take("first");
        const pending = take("reader");
        await vi.advanceTimersByTimeAsync(800);
        first();
        const reader = await pending;
        reader.giveBack();
        const second = await take("second");
        const retry = expect(reader.take(signal())).rejects.toMatchObject({ code: "rate-limited" });
        await vi.advanceTimersByTimeAsync(800);
        second();
        await retry;
        reader();
        expect(gate.running("source:shop") + gate.waiting("source:shop")).toBe(0);
      } finally {
        vi.useRealTimers();
      }
    },
  );

  it.each([false, true])(
    "keeps newer settings across a personal wait and a stale arrival (per server %s)",
    async (perServer) => {
      const gate = gateOf();
      const controller = new AbortController();
      const options = { signal: controller.signal };
      const enter = (userId: string, limit: number, revision: number) =>
        gate.enter(
          {
            userId,
            workClass: "question",
            source: { id: "shop", limit, revision, perServer },
          },
          options,
        );
      const first = await gate.enter(
        { ...run("busy"), source: { id: "other", limit: 1 } },
        options,
      );
      const waiting = enter("busy", 3, 1);
      const running = await enter("other", 1, 2);
      const stale = enter("late", 3, 1);
      first();
      try {
        expect(gate.waiting("source:shop")).toBe(2);
        expect(gate.running("source:shop")).toBe(1);
      } finally {
        controller.abort();
        running();
        for (const result of await Promise.allSettled([waiting, stale])) {
          if (result.status === "fulfilled") result.value();
        }
      }
      expect(gate.waiting("source:shop") + gate.running("source:shop")).toBe(0);
    },
  );

  it("bounds the source population before returns, including refreshes and system work", async () => {
    const gate = gateOf({ queueLength: 50 });
    const controller = new AbortController();
    const options = { signal: controller.signal };
    const enter = (id: string | null) => gate.enter(run(id, 1, "question"), options);
    const away = [];
    // One statement and twice the ordinary queue. All may be waiting for a host.
    for (let index = 0; index < 101; index++) {
      const place = await enter(index % 2 ? null : String(index));
      place.giveBack();
      away.push(place);
    }
    try {
      await expect(enter("extra").then((place) => place())).rejects.toMatchObject({
        code: "rate-limited",
        message: expect.stringContaining("data source is busy"),
      });
      const other = await gate.enter(
        { ...run("extra"), source: { id: "other", limit: 1 } },
        options,
      );
      other();
      const returning = away.map((place) => Promise.resolve(place.take(options.signal)));
      const ended = Promise.allSettled(returning);
      expect(gate.waiting("source:shop")).toBe(100);
      controller.abort();
      expect((await ended).filter((result) => result.status === "fulfilled")).toHaveLength(1);
    } finally {
      controller.abort();
      for (const place of away) place();
    }
    expect(gate.waiting("source:shop") + gate.running("source:shop")).toBe(0);
    (await gate.enter(run("another", 1), { signal: signal() }))();
  });

  it("keeps every return when a full source drops from the maximum limit to one", async () => {
    const gate = gateOf({ queueLength: 50 });
    const source = { id: "shop", limit: MAX_STATEMENT_LIMIT, revision: 1 };
    const take = (userId: string) =>
      gate.enter({ source, userId, workClass: "question" }, { signal: signal() });
    const leases = [];
    for (let i = 0; i < MAX_STATEMENT_LIMIT + 100; i++) {
      const lease = await take(String(i));
      lease.giveBack();
      leases.push(lease);
    }
    gate.saved("shop", 1, 2);
    const returns = leases.map((lease) => lease.take(signal()));
    expect(gate.waiting("source:shop")).toBe(leases.length - 1);
    await expect(take("fresh")).rejects.toMatchObject({ code: "rate-limited" });
    for (const [index, lease] of leases.entries()) {
      await returns[index];
      expect(gate.running("source:shop")).toBe(1);
      lease();
    }
    expect(gate.running("source:shop") + gate.waiting("source:shop")).toBe(0);
  });

  it("counts personal waiters before they reach a source and returns the count on cancellation", async () => {
    const gate = gateOf({ queueLength: 1 });
    const personal = await gate.enter(
      { ...run("person"), source: { id: "other", limit: 1 } },
      { signal: signal() },
    );
    const controller = new AbortController();
    const waiting = Promise.allSettled(
      Array.from({ length: 3 }, () => gate.enter(run("person", 1), { signal: controller.signal })),
    );
    expect(gate.waiting("user:person")).toBe(3);
    await expect(gate.enter(run("extra", 1), { signal: signal() })).rejects.toMatchObject({
      code: "rate-limited",
    });
    controller.abort();
    expect((await waiting).every((result) => result.status === "rejected")).toBe(true);
    (await gate.enter(run("extra", 1), { signal: signal() }))();
    personal();
  });

  it("checks an unused grant in its original order after a decrease", async () => {
    const gate = gateOf();
    const ask = (id: string) => gate.enter(run(id, 2), { signal: signal() });
    const sent = await ask("sent");
    const first = await ask("first");
    const later = ask("later");
    gate.saved("shop", 1, 2);
    sent();
    try {
      const returned = Promise.resolve(first.take(signal()));
      expect(await Promise.race([returned.then(() => "first"), later.then(() => "later")])).toBe(
        "first",
      );
    } finally {
      first();
      (await later)();
    }
    expect(gate.running("source:shop") + gate.waiting("source:shop")).toBe(0);
  });

  it("keeps the original order when a full source queue meets a returning reader", async () => {
    const gate = gateOf({ queueLength: 1 });
    const enter = (id: string) => gate.enter(run(id, 1), { signal: signal() });
    const first = await enter("first");
    first.giveBack();
    const borrowed = await enter("borrowed");
    const later = enter("later");
    const returned = Promise.resolve(first.take(signal()));
    borrowed();
    try {
      expect(await Promise.race([returned.then(() => "first"), later.then(() => "later")])).toBe(
        "first",
      );
    } finally {
      first();
      (await later)();
    }
    expect(gate.running("source:shop") + gate.waiting("source:shop")).toBe(0);
  });

  it("lets someone else in while one person's runs wait for that person's place", async () => {
    const gate = gateOf();
    const first = await gate.enter(run("ana"), { signal: signal() });
    // Ana fills her own queue, more than the source's queue could hold.
    const waiting = Array.from({ length: 5 }, () => gate.enter(run("ana"), { signal: signal() }));
    for (const entry of waiting) expect(await settled(entry)).toBe(false);
    expect(gate.waiting("user:ana")).toBe(5);
    expect(gate.waiting("source:shop")).toBe(0);
    // Ben has his own place and the source has room: he is not held up.
    const ben = await gate.enter(run("ben"), { signal: signal() });
    expect(gate.running("source:shop")).toBe(2);
    // One more of Ana's is refused for her own limit, not the source's.
    await expect(gate.enter(run("ana"), { signal: signal() })).rejects.toMatchObject({
      code: "rate-limited",
      message: expect.stringMatching(/already have 1 queries running/),
    });
    ben();
    first();
    // Her runs go one at a time, in order.
    const [second] = waiting;
    const release = await (second as Promise<() => void>);
    expect(gate.running("user:ana")).toBe(1);
    release();
    for (const entry of waiting.slice(1)) (await entry)();
    expect(gate.running("user:ana")).toBe(0);
    expect(gate.running("source:shop")).toBe(0);
  });

  it("queues at a full source only runs that hold their person's place", async () => {
    const gate = gateOf({ perUser: 2, queueLength: 2 });
    const held = await gate.enter(run("ana", 1), { signal: signal() });
    let waited = 0;
    const onWait = () => {
      waited++;
    };
    const ben = gate.enter(run("ben", 1), { signal: signal(), onWait });
    const cy = gate.enter(run("cy", 1), { signal: signal(), onWait });
    expect(waited).toBe(2);
    expect(gate.waiting("source:shop")).toBe(2);
    // The source's queue is full: a third person is refused for the source, in words that blame no one.
    await expect(gate.enter(run("dee", 1), { signal: signal() })).rejects.toMatchObject({
      code: "rate-limited",
      message: expect.stringMatching(/data source is busy/),
    });
    held();
    (await ben)();
    (await cy)();
    expect(gate.running("source:shop")).toBe(0);
  });

  it("gives back the person's place of a run that stops waiting", async () => {
    const gate = gateOf({ perUser: 2 });
    const held = await gate.enter(run("ana", 1), { signal: signal() });
    const controller = new AbortController();
    const waiting = gate.enter(run("ana", 1), { signal: controller.signal });
    expect(gate.running("user:ana")).toBe(2);
    controller.abort();
    await expect(waiting).rejects.toMatchObject({ code: "query-cancelled" });
    expect(gate.running("user:ana")).toBe(1);
    held();
    expect(gate.running("user:ana")).toBe(0);
  });

  it("refuses a run that waited too long with the limit it waited on", async () => {
    const gate = gateOf({ queueWaitMs: 30 });
    const held = await gate.enter(run("ana"), { signal: signal() });
    await expect(gate.enter(run("ana"), { signal: signal() })).rejects.toMatchObject({
      code: "rate-limited",
      message: expect.stringMatching(/already have 1 queries running/),
    });
    held();
    expect(gate.waiting("user:ana")).toBe(0);
  });
});

describe("classes of work at one source", () => {
  it("keep a quarter of the limit for people's questions", async () => {
    // A limit of 4 keeps 1 place for questions: downloads take 3 at most.
    const gate = gateOf({ perUser: 10, queueWaitMs: 50 });
    const downloads = [];
    for (let i = 0; i < 3; i++) {
      downloads.push(await gate.enter(run(`d${i}`, 4, "download"), { signal: signal() }));
    }
    await expect(gate.enter(run("d3", 4, "download"), { signal: signal() })).rejects.toMatchObject({
      code: "rate-limited",
    });
    // A question still finds its place.
    const question = await gate.enter(run("ana", 4), { signal: signal() });
    expect(gate.running("source:shop")).toBe(4);
    question();
    for (const release of downloads) release();
  });

  it("let a question behind a waiting download go first when only questions have room", async () => {
    const gate = gateOf({ perUser: 10 });
    const held = [];
    for (let i = 0; i < 3; i++) {
      held.push(await gate.enter(run(`d${i}`, 4, "download"), { signal: signal() }));
    }
    const download = gate.enter(run("d3", 4, "download"), { signal: signal() });
    expect(await settled(download)).toBe(false);
    const question = await gate.enter(run("ana", 4), { signal: signal() });
    question();
    (held.shift() as () => void)();
    (await download)();
    for (const release of held) release();
    expect(gate.running("source:shop")).toBe(0);
  });

  it("never let maintenance take the last place", async () => {
    const gate = gateOf({ perUser: 10, queueWaitMs: 50 });
    const profiling = await gate.enter(run(null, 2), { signal: signal() });
    expect(gate.running("source:shop:maintenance")).toBe(1);
    // A second statement of upkeep waits for the one place maintenance may have.
    await expect(gate.enter(run(null, 2), { signal: signal() })).rejects.toMatchObject({
      code: "rate-limited",
    });
    const person = await gate.enter(run("ana", 2), { signal: signal() });
    person();
    profiling();
    // A source that runs one statement at a time does no upkeep at all, and says so at once.
    await expect(gate.enter(run(null, 1), { signal: signal() })).rejects.toMatchObject({
      code: "unsupported",
      message: expect.stringMatching(/one statement at a time/),
    });
  });
});

describe("dividing a source's limit", () => {
  const demand = (
    server: string,
    wanted: number,
    waitingSince: number | null = null,
    workClass: WorkClass = "question",
  ): Demand => ({ server, workClass, wanted, waitingSince });

  it.each([
    // limit, demands (server: wanted), expected division
    { limit: 5, wants: [10, 10, 10], expected: [2, 2, 1] },
    { limit: 5, wants: [10, 0, 0], expected: [5, 0, 0] },
    { limit: 5, wants: [1, 10, 10], expected: [1, 2, 2] },
    { limit: 2, wants: [3, 3, 3], expected: [1, 1, 0] },
    { limit: 16, wants: [4, 4, 4], expected: [4, 4, 4] },
  ])("of $limit among servers wanting $wants gives $expected", ({ limit, wants, expected }) => {
    const demands = wants.map((wanted, index) => demand(`s${index}`, wanted));
    expect(allocate(limit, classCaps(limit, 1), demands)).toEqual(expected);
  });

  it("gives a place it cannot split to the server whose run has waited longest", () => {
    const demands = [demand("a", 3, 2_000), demand("b", 3, 1_000), demand("c", 3, 3_000)];
    expect(allocate(2, classCaps(2, 1), demands)).toEqual([1, 1, 0]);
    expect(allocate(1, classCaps(1, 1), demands)).toEqual([0, 1, 0]);
  });

  it("keeps classes within their caps, all servers together", () => {
    const caps = classCaps(8, 1);
    expect(reservedFor(8)).toBe(2);
    // Upkeep has waited longest, yet takes one place; downloads take the rest they may have.
    const demands = [
      demand("a", 5, 1, "maintenance"),
      demand("b", 5, 2, "maintenance"),
      demand("a", 10, 3, "download"),
      demand("b", 10, 4, "download"),
      demand("c", 10, 5),
    ];
    const [ma, mb, da, db, questions] = allocate(8, caps, demands) as [
      number,
      number,
      number,
      number,
      number,
    ];
    expect(ma + mb).toBe(1);
    expect(ma + mb + da + db).toBe(caps.others);
    expect(questions).toBe(8 - caps.others);
  });

  it("never holds more than the limit with the others, and never less than what runs", () => {
    const caps = classCaps(5, 1);
    const demands = [demand("me", 3), demand("other", 4)];
    const given = [3, 2];
    // Only one place is free: the part of 3 waits for the other to give its places back.
    expect(settle(5, caps, demands, given, [0, 4], "me").question).toBe(1);
    // Statements running are held whatever the others hold.
    expect(settle(5, caps, demands, given, [2, 4], "me").question).toBe(2);
  });

  it("hands the next contested place to the oldest run even above its server's share", () => {
    const caps = classCaps(3, 1);
    const demands = [demand("busy", 3, 1_000), demand("other", 2, 2_000)];
    const given = allocate(3, caps, demands);
    expect(given).toEqual([2, 1]);
    expect(settle(3, caps, demands, given, [2, 0], "busy").question).toBe(3);
    expect(settle(3, caps, demands, given, [2, 0], "other").question).toBe(0);
  });

  it("hands a place nobody holds to the server the division serves first", () => {
    const caps = classCaps(5, 1);
    // Server x holds more than its part; y and z each hold one of the two they are owed.
    const demands = [demand("x", 2), demand("y", 2, 1_000), demand("z", 2, 2_000)];
    const given = allocate(5, caps, demands);
    expect(given).toEqual([1, 2, 2]);
    const holding = [2, 1, 1];
    // Every server computes the same hand-out: y, waiting longest, takes the free place.
    expect(settle(5, caps, demands, given, holding, "y").question).toBe(2);
    expect(settle(5, caps, demands, given, holding, "z").question).toBe(1);
    expect(settle(5, caps, demands, given, holding, "x").question).toBe(2);
  });
});
