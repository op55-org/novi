import { afterEach, describe, expect, it, vi } from "vitest";
import { type CombiningLimits, CombiningPlaces } from "../src/pipeline/combining-places.ts";

/**
 * Places to combine are people's: one person holds at most every place
 * but one, and at least one; each person waits in a line of their own; a
 * free place goes to the people waiting in turn; the lines are bounded in
 * all and for each person; a refusal says others are combining only when
 * they are.
 *
 * | Who | When | Answer |
 * | --- | --- | --- |
 * | Ana | A place free, under her share | A place |
 * | Ana | At her share, a place free | Waits; Ben takes the free place at once |
 * | Ana and Ben | Both waiting, places freeing one by one | Given in turn, Ben between Ana's |
 * | Ana | Her line full | Refused at once: she is combining already |
 * | Cy | Every line together full | Refused at once: others are combining |
 * | Ana | Waited her time holding her share | Refused: she is combining already |
 * | Cy | Waited his time, others holding every place | Refused: others are combining |
 * | Ana | Her request ended while she waited | `query-cancelled`, out of the line |
 * | The system | Ana at her share | One more person: a place |
 * | Anyone | One place on the server | Their share is that one place |
 */

const limits: CombiningLimits = {
  combineAtOnce: 3,
  queueLength: 5,
  userQueueLength: 3,
  queueWaitMs: 5_000,
};

const placesOf = (overrides: Partial<CombiningLimits> = {}) =>
  new CombiningPlaces({ ...limits, ...overrides });

const signal = () => new AbortController().signal;
const later = () => performance.now() + 60_000;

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

const OWN = /^You already have 2 questions combining data sources on this server\./;
const OTHERS =
  "The server is busy combining data sources for other questions. Try again in a moment.";

afterEach(() => {
  vi.useRealTimers();
});

describe("places to combine, a person's", () => {
  it("gives one person every place but one, and the last to someone else at once", async () => {
    const places = placesOf();
    expect(places.share).toBe(2);
    await places.enter("ana", signal(), later());
    await places.enter("ana", signal(), later());
    const third = places.enter("ana", signal(), later());
    expect(await settled(third)).toBe(false);
    expect(places.waitingFor("ana")).toBe(1);
    await places.enter("ben", signal(), later());
    expect([places.taken, places.holding("ana"), places.holding("ben")]).toEqual([3, 2, 1]);
  });

  it("gives free places to the people waiting in turn, not to the oldest request", async () => {
    const places = placesOf({ combineAtOnce: 2, userQueueLength: 5, queueLength: 10 });
    const held = [await places.enter("ana", signal(), later())];
    held.push(await places.enter("ben", signal(), later()));
    const order: string[] = [];
    const wait = (person: string) =>
      places.enter(person, signal(), later()).then((back) => {
        order.push(person);
        return back;
      });
    // Ana asks three times before Ben asks again.
    const waiting = [wait("ana"), wait("ana"), wait("ana"), wait("ben")];
    for (const each of waiting) expect(await settled(each)).toBe(false);
    // Each place given back goes to the next person in turn who may hold one.
    (held.shift() as () => void)();
    held.push(await (waiting[0] as Promise<() => void>));
    (held.shift() as () => void)();
    held.push(await (waiting[3] as Promise<() => void>));
    (held.shift() as () => void)();
    held.push(await (waiting[1] as Promise<() => void>));
    expect(order).toEqual(["ana", "ben", "ana"]);
    (held.shift() as () => void)();
    (held.shift() as () => void)();
    (await (waiting[2] as Promise<() => void>))();
    expect([places.taken, places.waiting]).toEqual([0, 0]);
  });

  it("refuses at once past a person's line, saying they are combining already", async () => {
    const places = placesOf();
    await places.enter("ana", signal(), later());
    await places.enter("ana", signal(), later());
    const waiting = [1, 2, 3].map(() => places.enter("ana", signal(), later()));
    for (const each of waiting) expect(await settled(each)).toBe(false);
    await expect(places.enter("ana", signal(), later())).rejects.toMatchObject({
      code: "rate-limited",
      message: expect.stringMatching(OWN),
      details: { retryAfterSeconds: 5 },
    });
    expect(places.waitingFor("ana")).toBe(3);
  });

  it("refuses at once past every line together, saying others are combining", async () => {
    const places = placesOf();
    for (const person of ["ana", "ana", "ben"]) await places.enter(person, signal(), later());
    const waiting = ["ana", "ana", "ben", "ben", "dee"].map((person) =>
      places.enter(person, signal(), later()),
    );
    for (const each of waiting) expect(await settled(each)).toBe(false);
    await expect(places.enter("cy", signal(), later())).rejects.toMatchObject({
      code: "rate-limited",
      message: OTHERS,
    });
  });

  it("refuses a run that waited its time, in words true of who holds the places", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const places = placesOf();
    await places.enter("ana", signal(), later());
    await places.enter("ana", signal(), later());
    await places.enter("ben", signal(), later());
    const ana = places.enter("ana", signal(), later());
    const cy = places.enter("cy", signal(), later());
    const refused = [
      expect(ana).rejects.toMatchObject({
        code: "rate-limited",
        message: expect.stringMatching(OWN),
      }),
      expect(cy).rejects.toMatchObject({ code: "rate-limited", message: OTHERS }),
    ];
    vi.advanceTimersByTime(60_000);
    await Promise.all(refused);
    expect(places.waiting).toBe(0);
    // A run whose time to wait was spent elsewhere waits no more.
    await expect(places.enter("cy", signal(), performance.now() - 1)).rejects.toMatchObject({
      message: OTHERS,
    });
  });

  it("drops a run from the line when its request ends, and gives its place to the next", async () => {
    const places = placesOf({ combineAtOnce: 1 });
    const back = await places.enter("ana", signal(), later());
    const leaving = new AbortController();
    const left = places.enter("ben", leaving.signal, later());
    const next = places.enter("cy", signal(), later());
    leaving.abort();
    await expect(left).rejects.toMatchObject({ code: "query-cancelled" });
    expect(places.waitingFor("ben")).toBe(0);
    back();
    (await next)();
    expect([places.taken, places.waiting]).toEqual([0, 0]);
  });

  it("counts the system's work as one more person, and gives one place to whoever asks on a server of one", async () => {
    const places = placesOf();
    await places.enter("ana", signal(), later());
    await places.enter("ana", signal(), later());
    await places.enter(null, signal(), later());
    expect(places.holding(null)).toBe(1);
    const single = placesOf({ combineAtOnce: 1 });
    expect(single.share).toBe(1);
    const back = await single.enter("ana", signal(), later());
    const again = single.enter("ana", signal(), later());
    expect(await settled(again)).toBe(false);
    back();
    (await again)();
  });
});
