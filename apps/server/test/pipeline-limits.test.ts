import { describe, expect, it } from "vitest";
import { RunGate } from "../src/pipeline/limits.ts";

/**
 * Places for runs at data sources: each run waits only on the limit that is
 * full, and one person's waiting runs never cost anyone else a place.
 */

const limits = {
  perUser: 1,
  perSource: 4,
  backgroundPerSource: 1,
  queueWaitMs: 5_000,
  queueLength: 3,
  userQueueLength: 5,
};

const signal = () => new AbortController().signal;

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
  it("lets someone else in while one person's runs wait for that person's place", async () => {
    const gate = new RunGate(limits);
    const first = await gate.enter("ana", "shop", { signal: signal() });
    // Ana fills her own queue, more than the source's queue could hold.
    const waiting = Array.from({ length: 5 }, () =>
      gate.enter("ana", "shop", { signal: signal() }),
    );
    for (const run of waiting) expect(await settled(run)).toBe(false);
    expect(gate.waiting("user:ana")).toBe(5);
    expect(gate.waiting("source:shop")).toBe(0);
    // Ben has his own place and the source has room: he is not held up.
    const ben = await gate.enter("ben", "shop", { signal: signal() });
    expect(gate.running("source:shop")).toBe(2);
    // One more of Ana's is refused for her own limit, not the source's.
    await expect(gate.enter("ana", "shop", { signal: signal() })).rejects.toMatchObject({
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
    for (const run of waiting.slice(1)) (await run)();
    expect(gate.running("user:ana")).toBe(0);
    expect(gate.running("source:shop")).toBe(0);
  });

  it("queues at a full source only runs that hold their person's place", async () => {
    const gate = new RunGate({ ...limits, perUser: 2, perSource: 1, queueLength: 2 });
    const held = await gate.enter("ana", "shop", { signal: signal() });
    let waited = 0;
    const onWait = () => {
      waited++;
    };
    const ben = gate.enter("ben", "shop", { signal: signal(), onWait });
    const cy = gate.enter("cy", "shop", { signal: signal(), onWait });
    expect(waited).toBe(2);
    expect(gate.waiting("source:shop")).toBe(2);
    // The source's queue is full: a third person is refused for the source.
    await expect(gate.enter("dee", "shop", { signal: signal() })).rejects.toMatchObject({
      code: "rate-limited",
      message: expect.stringMatching(/data source is busy/),
    });
    held();
    (await ben)();
    (await cy)();
    expect(gate.running("source:shop")).toBe(0);
  });

  it("gives back the person's place of a run that stops waiting", async () => {
    const gate = new RunGate({ ...limits, perUser: 2, perSource: 1 });
    const held = await gate.enter("ana", "shop", { signal: signal() });
    const controller = new AbortController();
    const waiting = gate.enter("ana", "shop", { signal: controller.signal });
    expect(gate.running("user:ana")).toBe(2);
    controller.abort();
    await expect(waiting).rejects.toMatchObject({ code: "query-cancelled" });
    expect(gate.running("user:ana")).toBe(1);
    held();
    expect(gate.running("user:ana")).toBe(0);
  });

  it("refuses a run that waited too long with the limit it waited on", async () => {
    const gate = new RunGate({ ...limits, queueWaitMs: 30 });
    const held = await gate.enter("ana", "shop", { signal: signal() });
    await expect(gate.enter("ana", "shop", { signal: signal() })).rejects.toMatchObject({
      code: "rate-limited",
      message: expect.stringMatching(/already have 1 queries running/),
    });
    held();
    expect(gate.waiting("user:ana")).toBe(0);
  });
});

describe("runs of the system", () => {
  it("have places of their own, and never take one a person's run needs", async () => {
    const gate = new RunGate({ ...limits, perSource: 1, queueWaitMs: 50 });
    const profiling = await gate.enter(null, "shop", { signal: signal() });
    expect(gate.running("background:shop")).toBe(1);
    expect(gate.running("source:shop")).toBe(0);
    // A person's run goes ahead though the system is working on the source.
    const person = await gate.enter("ana", "shop", { signal: signal() });
    // A second run of the system waits for the system's one place.
    await expect(gate.enter(null, "shop", { signal: signal() })).rejects.toMatchObject({
      code: "rate-limited",
    });
    person();
    profiling();
    expect(gate.running("background:shop")).toBe(0);
  });
});
