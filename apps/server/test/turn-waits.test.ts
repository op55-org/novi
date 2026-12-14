import { call, col, type StructuredQuery } from "@novi/core";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { buildCombinedWorld, type CombinedWorld } from "./support/combined-world.ts";
import { NOTHING, nothingHeld } from "./support/held.ts";
import { createHolds, type Held, type HoldPoint, type Holds } from "./support/holds.ts";
import { ORIGIN, type TestClient } from "./support/server.ts";

/**
 * A run's time does not run while its execution waits for a turn: its
 * person's place, its result's first grant, a place to combine, or a turn
 * of one of its inputs. Each test takes the turn by another hand, lets the run
 * wait past its whole time limit, and counts that it still waits; then it
 * gives the turn back. A statement after the wait has the limit from when
 * it began to run, a run that joins during the wait starts with its time
 * stopped, and leaving, the wait's own limit, and the server stopping each
 * end a wait at once. Nothing is left held after any of them.
 */

/** Each run's time limit, in milliseconds. */
const LIMIT = 2_000;

let world: CombinedWorld;
let holds: Holds;
/** Two more people of the builders, whose runs share the first builder's executions. */
let second: TestClient;
let third: TestClient;
let builder: string;
let people: string[];
beforeAll(async () => {
  holds = createHolds();
  world = await buildCombinedWorld({
    holds,
    runLimits: { perUser: 1, timeoutMs: LIMIT, queueWaitMs: 4 * LIMIT },
  });
  second = await world.server.addUser(world.clients.admin, {
    email: "second.builder@example.com",
    name: "Second builder",
    groupIds: [world.groups.builder],
  });
  third = await world.server.addUser(world.clients.admin, {
    email: "third.builder@example.com",
    name: "Third builder",
    groupIds: [world.groups.builder],
  });
  builder = (await world.clients.builder.me()).user.id;
  people = [builder, (await second.me()).user.id, (await third.me()).user.id];
}, 120_000);
afterAll(() => world?.stop());

const count = { name: "n", expr: call("count", []) };
/** Orders of Shop, counted: one data source. */
const oneSource = (): StructuredQuery => ({
  ...world.table("shop", "orders"),
  stages: [{ aggregations: [count] }],
});
/** Orders of Shop with their customers of Shop copy, counted: two inputs, then combined. */
const severalSources = (): StructuredQuery => ({
  ...world.table("shop", "orders"),
  stages: [
    {
      joins: [
        {
          alias: "c",
          strategy: "left",
          source: world.joined("copy", "customers"),
          on: call("=", [col("customer_id"), col("id", { join: "c" })]),
        },
      ],
      aggregations: [count],
    },
  ],
});

type Answer = "answered" | "left" | { error: string };

/**
 * A run as the app starts one; its answer: "answered", the error's code, or
 * "left" once its signal aborts (the person left, or pressed Stop, which
 * closes the run's request).
 */
async function start(who: TestClient, query: StructuredQuery, signal?: AbortSignal) {
  const left = new Promise<"left">((resolve) => {
    if (signal?.aborted) resolve("left");
    signal?.addEventListener("abort", () => resolve("left"), { once: true });
  });
  return Promise.race([left, answer(who, query, signal)]);
}

async function answer(
  who: TestClient,
  query: StructuredQuery,
  signal?: AbortSignal,
): Promise<Answer> {
  try {
    const response = await world.server.app.request("/api/v1/queries/run", {
      method: "POST",
      ...(signal ? { signal } : {}),
      headers: {
        origin: ORIGIN,
        "x-novi-request": "1",
        "content-type": "application/json",
        ...(who.cookie ? { cookie: who.cookie } : {}),
      },
      body: JSON.stringify({ query }),
    });
    const events = (await response.text())
      .split("\n")
      .filter((line) => line.trim() !== "")
      .map((line) => JSON.parse(line) as { type: string; error?: { code: string } });
    const error = events.find((event) => event.type === "error");
    if (error?.error) return { error: error.error.code };
    return events.some((event) => event.type === "result") ? "answered" : { error: "none" };
  } catch {
    return "left";
  }
}

async function waitFor(check: () => boolean, what: string): Promise<void> {
  for (let round = 0; round < 3_000; round++) {
    if (check()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error(`Timed out waiting for ${what}.`);
}

/** Lets `share` of the time limit pass, in rounds; a busy machine only makes it longer. */
async function outlast(share: number): Promise<void> {
  const from = Date.now();
  while (Date.now() - from < share * LIMIT) {
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

const never = new AbortController().signal;

/** What tests took by another hand: given back after each, whatever happened in it. */
const taken: (() => void)[] = [];
afterEach(() => {
  for (const giveBack of taken.splice(0)) giveBack();
});

/** A hold at `point`, let go after the test if the test did not, so it catches no later run. */
function holdAt(point: HoldPoint): Held {
  const held = holds.hold(point);
  taken.push(() => held.release());
  return held;
}

/** `giveBack`, done once however often it is called, and after the test if not before. */
function owned(giveBack: () => void): () => void {
  let done = false;
  const once = () => {
    if (done) return;
    done = true;
    giveBack();
  };
  taken.push(once);
  return once;
}
const far = () => performance.now() + 600_000;

/** A turn taken by another hand, and how a run waiting for it is seen. */
interface Turn {
  take(): Promise<() => void>;
  waiting(): boolean;
}

/** The builder's one place, taken at a source no question reads. */
const personsPlace: Turn = {
  take: async () =>
    owned(
      await world.server.services.pipeline.gate.enter(
        { userId: builder, source: { id: "elsewhere", limit: 1 }, workClass: "question" },
        { signal: never },
      ),
    ),
  waiting: () => world.server.services.pipeline.gate.waiting(`user:${builder}`) === 1,
};

/** All of the server's result memory, someone else's. */
const roomForResult: Turn = {
  take: async () => {
    const { memory, limits } = world.server.services.pipeline;
    const hold = await memory.reserve("someone", limits.heldResultBytes - memory.held, never);
    return owned(() => hold.release());
  },
  waiting: () => world.server.services.pipeline.memory.waiting === 1,
};

/** Both places to combine, other people's. */
const placeToCombine: Turn = {
  take: async () => {
    const { combining } = world.server.services.pipeline;
    const places = [
      await combining.enter("someone", never, far()),
      await combining.enter("someone else", never, far()),
    ];
    return owned(() => {
      for (const giveBack of places) giveBack();
    });
  },
  waiting: () => world.server.services.pipeline.combining.waiting === 1,
};

/** Waiters on executions besides a question's own: an input of several sources has its own. */
const inputs = (query: () => StructuredQuery) => (query === severalSources ? 1 : 0);

describe("a run waiting past its time limit for a turn", () => {
  it.each([
    ["one data source", "its person's place", oneSource, personsPlace],
    ["one data source", "its result's first grant", oneSource, roomForResult],
    ["several data sources", "an input's person's place", severalSources, personsPlace],
    ["several data sources", "an input's result's first grant", severalSources, roomForResult],
    ["several data sources", "a place to combine", severalSources, placeToCombine],
  ] as const)("is answered, over %s, after waiting for %s", async (_, __, query, turn) => {
    const giveBack = await turn.take();
    const run = start(world.clients.builder, query());
    await waitFor(turn.waiting, "the run to wait for its turn");
    await outlast(1.5);
    // Still waiting: its time did not run out while it waited.
    expect(turn.waiting()).toBe(true);
    giveBack();
    expect(await run).toBe("answered");
    expect(await nothingHeld(world.server, people)).toEqual(NOTHING);
  });

  it("is answered after waiting for room for a combined answer", async () => {
    const { memory, limits } = world.server.services.pipeline;
    // Held as its inputs load, so the room is taken before the answer asks: all but what the
    // inputs' values hold, which they give back once loaded.
    const loading = holdAt({ at: "load" });
    const run = start(world.clients.builder, severalSources());
    await loading.reached;
    const room = await memory.reserve("someone", limits.heldResultBytes - memory.held, never);
    const giveBack = owned(() => room.release());
    loading.release();
    await waitFor(() => memory.waiting === 1, "the answer to wait for room");
    await outlast(1.5);
    expect(memory.waiting).toBe(1);
    giveBack();
    expect(await run).toBe("answered");
    expect(await nothingHeld(world.server, people)).toEqual(NOTHING);
  });

  it.each([
    ["one data source", oneSource],
    ["several data sources", severalSources],
  ] as const)(
    "is stopped, over %s, at its limit counted from when its statement began to run",
    async (_, query) => {
      const statement = holdAt({ at: "statement", text: /"orders"/ });
      const giveBack = await personsPlace.take();
      const run = start(world.clients.builder, query());
      await waitFor(personsPlace.waiting, "the run to wait for its place");
      await outlast(1.5);
      giveBack();
      await statement.reached;
      const began = Date.now();
      const stopped = holds.seen.stopped;
      // The statement is held for good: its time limit ends it.
      expect(await run).toEqual({ error: "query-timeout" });
      // Had the wait counted, its time would have been spent before it began.
      expect(Date.now() - began).toBeGreaterThanOrEqual(LIMIT / 2);
      expect(holds.seen.stopped).toBe(stopped + 1);
      expect(await nothingHeld(world.server, people)).toEqual(NOTHING);
    },
  );

  it.each([
    ["one data source", oneSource, 1],
    ["several data sources", severalSources, 3],
  ] as const)(
    "is joined, over %s, by a run that starts with its time stopped",
    async (_, query, statements) => {
      const { executions } = world.server.services.pipeline;
      const giveBack = await personsPlace.take();
      const started = holds.seen.started;
      const first = start(world.clients.builder, query());
      await waitFor(personsPlace.waiting, "the first run to wait for its place");
      await outlast(0.6);
      const late = start(second, query());
      await waitFor(
        () => executions.waiters === 2 + inputs(query),
        "the second run to join the first's execution",
      );
      // The run that joined late waits past its own whole limit too.
      await outlast(1.5);
      expect(personsPlace.waiting()).toBe(true);
      expect(executions.waiters).toBe(2 + inputs(query));
      giveBack();
      expect(await Promise.all([first, late])).toEqual(["answered", "answered"]);
      // One execution answered both.
      expect(holds.seen.started - started).toBe(statements);
      expect(await nothingHeld(world.server, people)).toEqual(NOTHING);
    },
  );

  it.each([
    ["one data source", oneSource],
    ["several data sources", severalSources],
  ] as const)("leaves at once, over %s, each of three people leaving in turn", async (_, query) => {
    const { executions } = world.server.services.pipeline;
    const giveBack = await personsPlace.take();
    const started = holds.seen.started;
    const leaving = [new AbortController(), new AbortController(), new AbortController()];
    const runs = [world.clients.builder, second, third].map((who, at) =>
      start(who, query(), leaving[at]?.signal),
    );
    const extra = inputs(query);
    await waitFor(() => executions.waiters === 3 + extra, "the three runs to wait together");
    await outlast(1.5);
    for (const [at, each] of leaving.entries()) {
      each.abort();
      if (at < 2) {
        await waitFor(() => executions.waiters === 2 - at + extra, "a run to leave");
        // The others wait on.
        expect(personsPlace.waiting()).toBe(true);
      }
    }
    // The last one leaving ends the wait.
    await waitFor(() => !personsPlace.waiting(), "the wait to end");
    expect(await Promise.all(runs)).toEqual(["left", "left", "left"]);
    giveBack();
    expect(holds.seen.started).toBe(started);
    expect(await nothingHeld(world.server, people)).toEqual(NOTHING);
  });

  it("is refused at its wait's own limit, holding nothing", async () => {
    const giveBack = await personsPlace.take();
    const run = start(world.clients.builder, oneSource());
    await waitFor(personsPlace.waiting, "the run to wait for its place");
    // Past `queueWaitMs` it is refused for its turn; its stopped time does not keep it waiting.
    expect(await run).toEqual({ error: "rate-limited" });
    giveBack();
    expect(await nothingHeld(world.server, people)).toEqual(NOTHING);
  });
});

describe("three people on one execution leaving in turn while it works", () => {
  const phases: [string, () => StructuredQuery, HoldPoint, number][] = [
    ["its statement runs, over one data source", oneSource, { at: "statement" }, 0],
    [
      "an input runs, over several data sources",
      severalSources,
      { at: "statement", text: /"orders"/ },
      1,
    ],
    ["its inputs load", severalSources, { at: "load" }, 0],
    ["it combines", severalSources, { at: "combine" }, 0],
  ];
  it.each(phases)("leaves the last one answered while %s", async (_, query, point, extra) => {
    const { executions } = world.server.services.pipeline;
    const hold = holdAt(point);
    const stopped = holds.seen.stopped;
    const leaving = [new AbortController(), new AbortController()];
    const first = start(world.clients.builder, query(), leaving[0]?.signal);
    await hold.reached;
    const others = [start(second, query(), leaving[1]?.signal), start(third, query())];
    await waitFor(() => executions.waiters === 3 + extra, "the others to join");
    leaving[0]?.abort();
    await waitFor(() => executions.waiters === 2 + extra, "the first to leave");
    leaving[1]?.abort();
    await waitFor(() => executions.waiters === 1 + extra, "the second to leave");
    hold.release();
    expect(await Promise.all([first, ...others])).toEqual(["left", "left", "answered"]);
    // Nothing was stopped: the last one's answer is the execution's.
    expect(holds.seen.stopped).toBe(stopped);
    expect(await nothingHeld(world.server, people)).toEqual(NOTHING);
  });
});

describe("the server stopping", () => {
  it("ends a wait whose time is stopped at once, holding nothing", async () => {
    const giveBack = await personsPlace.take();
    const run = start(world.clients.builder, severalSources());
    await waitFor(personsPlace.waiting, "the run to wait for its place");
    await outlast(1.5);
    world.server.services.pipeline.cancel();
    const answered = await run;
    expect(answered).toEqual({ error: "query-cancelled" });
    giveBack();
    expect(await nothingHeld(world.server, people)).toEqual(NOTHING);
  });
});
