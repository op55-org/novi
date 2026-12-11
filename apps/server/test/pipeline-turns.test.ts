import { afterEach, describe, expect, it, vi } from "vitest";
import { PrepareTurns, type Turn, type TurnLimits } from "../src/pipeline/turns.ts";

/**
 * Each person's turns to prepare runs: at most `perUser` of one person's
 * runs prepare at once, the rest wait in that person's line in order of
 * arrival, nobody else waits in it, and a wait ends at the line's bound,
 * at the run's time, when its request ends, or when the server stops.
 *
 * | Who | When | Answer |
 * | --- | --- | --- |
 * | Ana | Under her limit, nobody of hers waiting | A turn |
 * | Ana | At her limit | Waits, in order |
 * | Ana | Her line full | Refused at once, `rate-limited`, try again |
 * | Ana | Waited her run's time | Refused, `rate-limited`, try again |
 * | Ana | Her request ended while she waited | `query-cancelled`, out of the line |
 * | Ana | The server stopping while she waited | `query-cancelled`, out of the line |
 * | Ben | Ana at her limit with a line | A turn |
 * | The system | Ana at her limit | A turn, which holds nobody's |
 */

const limits: TurnLimits = { perUser: 2, userTurnQueueLength: 3, queueWaitMs: 5_000 };

const turnsOf = (overrides: Partial<TurnLimits> = {}, lifetime = new AbortController()) =>
  new PrepareTurns({ ...limits, ...overrides }, lifetime.signal);

const signal = () => new AbortController().signal;

/** Whether a promise has settled after the event loop has turned twice. */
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
  for (let i = 0; i < 2; i++) await new Promise((resolve) => setImmediate(resolve));
  return done;
}

afterEach(() => {
  vi.useRealTimers();
});

describe("a person's turns to prepare runs", () => {
  it("lets as many of one person's runs prepare at once as may hold a place, the rest in order", async () => {
    const turns = turnsOf();
    const first = await turns.take("ana", signal());
    const second = await turns.take("ana", signal());
    expect(turns.holding("ana")).toBe(2);
    const order: number[] = [];
    const waiting = [1, 2, 3].map((n) =>
      turns.take("ana", signal()).then((turn) => {
        order.push(n);
        return turn;
      }),
    );
    for (const entry of waiting) expect(await settled(entry)).toBe(false);
    expect(turns.waiting("ana")).toBe(3);

    first.end();
    // Ending a turn twice gives nothing twice.
    first.end();
    const third = await (waiting[0] as Promise<Turn>);
    expect(turns.holding("ana")).toBe(2);
    expect(turns.waiting("ana")).toBe(2);
    second.end();
    third.end();
    const rest = await Promise.all(waiting.slice(1));
    expect(order).toEqual([1, 2, 3]);
    for (const turn of rest) turn.end();
    expect(turns.holding("ana")).toBe(0);
    expect(turns.waiting("ana")).toBe(0);
  });

  it("refuses at once past the person's line, in words that say to try again", async () => {
    const turns = turnsOf();
    await turns.take("ana", signal());
    await turns.take("ana", signal());
    const waiting = [1, 2, 3].map(() => turns.take("ana", signal()));
    for (const entry of waiting) expect(await settled(entry)).toBe(false);
    await expect(turns.take("ana", signal())).rejects.toMatchObject({
      code: "rate-limited",
      message: expect.stringMatching(/already have 2 queries running.*then try again/),
      details: { retryAfterSeconds: 5 },
    });
    expect(turns.waiting("ana")).toBe(3);
  });

  it("refuses a run that waited its time, and one whose time was spent", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const turns = turnsOf();
    await turns.take("ana", signal());
    await turns.take("ana", signal());
    const waiting = turns.take("ana", signal());
    const refused = expect(waiting).rejects.toMatchObject({ code: "rate-limited" });
    vi.advanceTimersByTime(limits.queueWaitMs);
    await refused;
    expect(turns.waiting("ana")).toBe(0);
    // A run that already waited elsewhere for all of its time waits no more.
    await expect(turns.take("ana", signal(), performance.now() - 1)).rejects.toMatchObject({
      code: "rate-limited",
    });
  });

  it("drops a run from the line when its request ends, and gives its turn to the next", async () => {
    const turns = turnsOf({ perUser: 1 });
    const holder = await turns.take("ana", signal());
    const request = new AbortController();
    const gone = turns.take("ana", request.signal);
    const next = turns.take("ana", signal());
    expect(await settled(gone)).toBe(false);
    request.abort();
    await expect(gone).rejects.toMatchObject({ code: "query-cancelled" });
    expect(turns.waiting("ana")).toBe(1);
    holder.end();
    (await next).end();
    expect(turns.holding("ana")).toBe(0);
    // A request already ended takes no turn.
    await expect(turns.take("ana", request.signal)).rejects.toMatchObject({
      code: "query-cancelled",
    });
    expect(turns.holding("ana")).toBe(0);
  });

  it("ends every wait when the server stops", async () => {
    const lifetime = new AbortController();
    const turns = turnsOf({ perUser: 1 }, lifetime);
    await turns.take("ana", signal());
    const waiting = turns.take("ana", signal());
    expect(await settled(waiting)).toBe(false);
    lifetime.abort();
    await expect(waiting).rejects.toMatchObject({ code: "query-cancelled" });
    expect(turns.waiting("ana")).toBe(0);
  });

  it("holds nobody else: another person, and the system's work, prepare at once", async () => {
    const turns = turnsOf({ perUser: 1 });
    await turns.take("ana", signal());
    const waiting = turns.take("ana", signal());
    expect(await settled(waiting)).toBe(false);
    const ben = await turns.take("ben", signal());
    expect(turns.holding("ben")).toBe(1);
    const system = await turns.take(null, signal());
    system.end();
    ben.end();
    expect(turns.holding("ana")).toBe(1);
    expect(turns.waiting("ana")).toBe(1);
  });

  it("begins a turn only once the server has seen to what else waits", async () => {
    const turns = turnsOf();
    let other = false;
    setImmediate(() => {
      other = true;
    });
    // Work scheduled before the turn was asked for runs before the turn begins.
    await turns.take("ana", signal());
    expect(other).toBe(true);
    other = false;
    setImmediate(() => {
      other = true;
    });
    await turns.take(null, signal());
    expect(other).toBe(true);
  });
});
