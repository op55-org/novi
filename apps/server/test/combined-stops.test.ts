import { call, col, type StructuredQuery } from "@novi/core";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { buildCombinedWorld, type CombinedWorld } from "./support/combined-world.ts";
import { createHolds, type HoldPoint, type Holds } from "./support/holds.ts";
import { ORIGIN } from "./support/server.ts";

/**
 * A question over several data sources stopped, and out of time, at each
 * point it waits or works at, through the server: each statement it has
 * running is seen stopped at its source (held there, or its rows ended
 * early), the database it combined in is gone, and every hold (places at
 * sources and to combine, turns, result memory, executions) is given back.
 *
 * | Where | Stopped | Out of time |
 * | --- | --- | --- |
 * | Its inputs run at their sources | Both statements stopped | Both statements stopped, `query-timeout` |
 * | It waits for a place to combine | Out of the line | Refused at its wait for a turn, `rate-limited` |
 * | Its values load | The load stopped, the database gone | `query-timeout`, the database gone |
 * | It combines | Its statement stopped, the database gone | Its statement stopped, `query-timeout` |
 * | It answers (its rows are read) | Its statement stopped, the database gone | Its statement stopped, `query-timeout` |
 */

let world: CombinedWorld;
let holds: Holds;
beforeAll(async () => {
  holds = createHolds();
  world = await buildCombinedWorld({ holds, runLimits: { queueWaitMs: 2_000 } });
}, 120_000);
afterAll(() => world?.stop());

/** Orders of Shop with their customers of Shop copy, counted: two inputs, run at once. */
const combinedCount = (): StructuredQuery => ({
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
      aggregations: [{ name: "n", expr: call("count", []) }],
    },
  ],
});

/** A run as the app starts one: "answered", the error's code, or "left" once its signal aborts. */
async function start(signal?: AbortSignal) {
  const left = new Promise<"left">((resolve) => {
    signal?.addEventListener("abort", () => resolve("left"), { once: true });
  });
  const answer = (async () => {
    const response = await world.server.app.request("/api/v1/queries/run", {
      method: "POST",
      ...(signal ? { signal } : {}),
      headers: {
        origin: ORIGIN,
        "x-novi-request": "1",
        "content-type": "application/json",
        ...(world.clients.builder.cookie ? { cookie: world.clients.builder.cookie } : {}),
      },
      body: JSON.stringify({ query: combinedCount() }),
    });
    const events = (await response.text())
      .split("\n")
      .filter((line) => line.trim() !== "")
      .map((line) => JSON.parse(line) as { type: string; error?: { code: string } });
    const error = events.find((event) => event.type === "error");
    if (error?.error) return { error: error.error.code };
    return events.some((event) => event.type === "result") ? "answered" : { events };
  })().catch(() => "left" as const);
  return Promise.race([left, answer]);
}

async function waitFor(check: () => boolean, what: string): Promise<void> {
  for (let round = 0; round < 2_000; round++) {
    if (check()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error(`Timed out waiting for ${what}.`);
}

/** Everything a run holds on this server, once its teardown has ended. */
async function held() {
  const { executions, combining, memory, gate, turns } = world.server.services.pipeline;
  const builder = (await world.clients.builder.me()).user.id;
  await waitFor(
    () =>
      executions.size === 0 &&
      memory.held === 0 &&
      holds.seen.closed === holds.seen.opened &&
      gate.running(`user:${builder}`) === 0,
    "the run's holds to be given back",
  );
  return {
    executions: executions.size,
    combining: combining.taken + combining.waiting,
    memory: memory.held,
    places: gate.running(`user:${builder}`) + gate.waiting(`user:${builder}`),
    turns: turns.holding(builder) + turns.waiting(builder),
    databases: holds.seen.opened - holds.seen.closed,
  };
}
const NOTHING = { executions: 0, combining: 0, memory: 0, places: 0, turns: 0, databases: 0 };

/** Each point a run works at, what holds it there, and how many statements are running there. */
const POINTS: [string, HoldPoint[], number][] = [
  [
    "its inputs run at their sources",
    [
      { at: "statement", text: /"orders"/ },
      { at: "statement", text: /"customers"/ },
    ],
    2,
  ],
  ["its values load", [{ at: "load" }], 0],
  ["it combines", [{ at: "combine" }], 1],
  ["it answers", [{ at: "rows", text: /"i1"/ }], 1],
];

describe("a question over several data sources stopped", () => {
  it.each(POINTS)("while %s ends there, and holds nothing", async (_, points, running) => {
    const before = { ...holds.seen };
    const at = points.map((point) => holds.hold(point));
    const leaving = new AbortController();
    const run = start(leaving.signal);
    await Promise.all(at.map((each) => each.reached));
    leaving.abort();
    expect(await run).toBe("left");
    expect(await held()).toEqual(NOTHING);
    // Each statement running there is seen stopped; a load held there is stopped too.
    const loads = points.some((point) => point.at === "load") ? 1 : 0;
    expect(holds.seen.stopped - before.stopped).toBe(running + loads);
    for (const each of at) each.release();
  });

  it("while it waits for a place to combine leaves the line, and holds nothing", async () => {
    const { combining } = world.server.services.pipeline;
    const before = { ...holds.seen };
    const never = new AbortController().signal;
    const far = performance.now() + 60_000;
    const taken = [
      await combining.enter("someone", never, far),
      await combining.enter("someone else", never, far),
    ];
    const leaving = new AbortController();
    const run = start(leaving.signal);
    await waitFor(() => combining.waiting === 1, "the run to wait for a place to combine");
    leaving.abort();
    expect(await run).toBe("left");
    await waitFor(() => combining.waiting === 0, "the run to leave the line");
    for (const giveBack of taken) giveBack();
    expect(await held()).toEqual(NOTHING);
    expect(holds.seen.opened).toBe(before.opened);
  });
});

describe("a question over several data sources out of time", () => {
  it.each(POINTS)("while %s ends there, and holds nothing", async (_, points, running) => {
    const before = { ...holds.seen };
    const at = points.map((point) => holds.hold(point));
    const run = start();
    await Promise.all(at.map((each) => each.reached));
    // Past the run's whole time limit (five minutes) on the clock deadlines read.
    vi.setSystemTime(Date.now() + 10 * 60_000);
    try {
      for (const each of at) each.release();
      expect(await run).toEqual({ error: "query-timeout" });
      expect(await held()).toEqual(NOTHING);
    } finally {
      vi.useRealTimers();
    }
    expect(holds.seen.stopped - before.stopped).toBe(running);
  });

  it("while it waits for a place to combine is refused at its wait for a turn, holding nothing", async () => {
    const { combining } = world.server.services.pipeline;
    const never = new AbortController().signal;
    const far = performance.now() + 60_000;
    const taken = [
      await combining.enter("someone", never, far),
      await combining.enter("someone else", never, far),
    ];
    try {
      // A wait for a place is not the run's time: it ends at the wait for a turn (2 s here).
      expect(await start()).toEqual({ error: "rate-limited" });
    } finally {
      for (const giveBack of taken) giveBack();
    }
    expect(await held()).toEqual(NOTHING);
  });
});
