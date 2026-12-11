import { call, col, type StructuredQuery } from "@novi/core";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { buildCombinedWorld, type CombinedWorld } from "./support/combined-world.ts";
import { createHolds, type Holds } from "./support/holds.ts";
import { ORIGIN, type TestClient } from "./support/server.ts";

/**
 * Runs sharing one execution, and inputs sharing one run's time. The run
 * an execution runs as leaving ends nothing of the others': for a question
 * of one data source and for one over several, the person who started it
 * leaves at each point it waits or works at, and another person waiting on
 * the same execution gets the answer, with nothing left held. And an input
 * that waited for its place leaves the run that time for its later inputs.
 */

let world: CombinedWorld;
let holds: Holds;
/** A second person of the builders, whose runs share the first builder's executions. */
let other: TestClient;
beforeAll(async () => {
  holds = createHolds();
  world = await buildCombinedWorld({ holds, runLimits: { perUser: 1 } });
  other = await world.server.addUser(world.clients.admin, {
    email: "second.builder@example.com",
    name: "Second builder",
    groupIds: [world.groups.builder],
  });
}, 120_000);
afterAll(() => world?.stop());

const count = { name: "n", expr: call("count", []) };
const ordersCount = (): StructuredQuery => ({
  ...world.table("shop", "orders"),
  stages: [{ aggregations: [count] }],
});
const customersCount = (): StructuredQuery => ({
  ...world.table("shop", "customers"),
  stages: [{ aggregations: [count] }],
});
/** Orders of Shop with their customers of Shop copy, counted: two inputs. */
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
      aggregations: [count],
    },
  ],
});

/**
 * A run as the app starts one; its answer: "answered", the error's code, or
 * "left" once its signal aborts. A request made in the process has no
 * connection to close, so the one who left stops reading rather than waiting
 * for an end of the answer nobody sends.
 */
async function start(who: TestClient, query: StructuredQuery, signal?: AbortSignal) {
  const left = new Promise<"left">((resolve) => {
    if (signal?.aborted) resolve("left");
    signal?.addEventListener("abort", () => resolve("left"), { once: true });
  });
  return Promise.race([left, answer(who, query, signal)]);
}

async function answer(who: TestClient, query: StructuredQuery, signal?: AbortSignal) {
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
    return events.some((event) => event.type === "result") ? "answered" : { events };
  } catch {
    return "left";
  }
}

async function waitFor(check: () => boolean, what: string): Promise<void> {
  for (let round = 0; round < 2_000; round++) {
    if (check()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error(`Timed out waiting for ${what}.`);
}

/** Everything a run holds on this server, which must all be given back. */
async function held() {
  const { executions, combining, memory, gate, turns } = world.server.services.pipeline;
  const ids = [(await world.clients.builder.me()).user.id, (await other.me()).user.id];
  for (let round = 0; round < 500 && memory.held > 0; round++) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  return {
    executions: executions.size,
    waiters: executions.waiters,
    combining: combining.taken + combining.waiting,
    memory: memory.held,
    places: ids.map((id) => gate.running(`user:${id}`) + gate.waiting(`user:${id}`)),
    turns: ids.map((id) => turns.holding(id) + turns.waiting(id)),
  };
}
const NOTHING = {
  executions: 0,
  waiters: 0,
  combining: 0,
  memory: 0,
  places: [0, 0],
  turns: [0, 0],
};

describe("the run an execution runs as leaving", () => {
  it("leaves a question of one data source to the others while it waits for its place", async () => {
    const { executions, gate } = world.server.services.pipeline;
    const builder = (await world.clients.builder.me()).user.id;
    // The builder's one place is taken by a statement of theirs, held at its source.
    const theirs = holds.hold({ at: "statement", text: /"customers"/ });
    const occupying = start(world.clients.builder, customersCount());
    await theirs.reached;
    const leaving = new AbortController();
    const first = start(world.clients.builder, ordersCount(), leaving.signal);
    await waitFor(() => gate.waiting(`user:${builder}`) === 1, "the run to wait for its place");
    const second = start(other, ordersCount());
    await waitFor(() => executions.waiters === 3, "the second run to join");
    leaving.abort();
    await waitFor(() => executions.waiters === 2, "the first run to leave");
    theirs.release();
    expect(await second).toBe("answered");
    expect(await first).toBe("left");
    expect(await occupying).toBe("answered");
    expect(await held()).toEqual(NOTHING);
  });

  it("leaves a question of one data source to the others while its statement runs", async () => {
    const { executions } = world.server.services.pipeline;
    const statement = holds.hold({ at: "statement", text: /"orders"/ });
    const stopped = holds.seen.stopped;
    const leaving = new AbortController();
    const first = start(world.clients.builder, ordersCount(), leaving.signal);
    await statement.reached;
    const second = start(other, ordersCount());
    await waitFor(() => executions.waiters === 2, "the second run to join");
    leaving.abort();
    await waitFor(() => executions.waiters === 1, "the first run to leave");
    statement.release();
    expect(await second).toBe("answered");
    expect(await first).toBe("left");
    expect(holds.seen.stopped).toBe(stopped);
    expect(await held()).toEqual(NOTHING);
  });

  it.each([
    ["an input runs", { at: "statement", text: /"customers"/ }, 3],
    ["its inputs load", { at: "load" }, 2],
    ["it combines", { at: "combine" }, 2],
  ] as const)(
    "leaves a question over several data sources to the others while %s",
    async (_, point, joined) => {
      const { executions } = world.server.services.pipeline;
      const hold = holds.hold(point);
      const stopped = holds.seen.stopped;
      const closed = holds.seen.closed;
      const leaving = new AbortController();
      const first = start(world.clients.builder, combinedCount(), leaving.signal);
      await hold.reached;
      const second = start(other, combinedCount());
      await waitFor(() => executions.waiters === joined, "the second run to join");
      leaving.abort();
      await waitFor(() => executions.waiters === joined - 1, "the first run to leave");
      hold.release();
      expect(await second).toBe("answered");
      expect(await first).toBe("left");
      // Nothing was stopped, and the one database combined in is gone.
      expect(holds.seen.stopped).toBe(stopped);
      expect(holds.seen.closed).toBe(closed + 1);
      expect(holds.seen.opened).toBe(holds.seen.closed);
      expect(await held()).toEqual(NOTHING);
    },
  );

  it("leaves a question over several data sources to the others while it waits for a place to combine", async () => {
    const { executions, combining } = world.server.services.pipeline;
    const never = new AbortController().signal;
    const far = performance.now() + 60_000;
    // Both places are other people's.
    const taken = [
      await combining.enter("someone", never, far),
      await combining.enter("someone else", never, far),
    ];
    const leaving = new AbortController();
    const first = start(world.clients.builder, combinedCount(), leaving.signal);
    await waitFor(() => combining.waiting === 1, "the run to wait for a place to combine");
    const second = start(other, combinedCount());
    await waitFor(() => executions.waiters === 2, "the second run to join");
    leaving.abort();
    await waitFor(() => executions.waiters === 1, "the first run to leave");
    for (const giveBack of taken) giveBack();
    expect(await second).toBe("answered");
    expect(await first).toBe("left");
    expect(await held()).toEqual(NOTHING);
  });
});

describe("the time of a question over several data sources", () => {
  it("is not charged to a later input for an earlier one's wait for its place", async () => {
    const { gate } = world.server.services.pipeline;
    const builder = (await world.clients.builder.me()).user.id;
    // The builder's one place is taken; the question's first input waits for it.
    const theirs = holds.hold({ at: "statement", text: /"customers"/ });
    const occupying = start(world.clients.builder, customersCount());
    await theirs.reached;
    const question = start(world.clients.builder, combinedCount());
    await waitFor(() => gate.waiting(`user:${builder}`) === 1, "the first input to wait");
    // The wait outlasts the run's whole time limit (five minutes) on the clock deadlines read.
    vi.setSystemTime(Date.now() + 10 * 60_000);
    try {
      theirs.release();
      expect(await question).toBe("answered");
      await occupying;
    } finally {
      vi.useRealTimers();
    }
    expect(await held()).toEqual(NOTHING);
  });
});

describe("places to combine, a person's", () => {
  it("leave another person's combined run served while one person runs twenty at once", async () => {
    const { combining } = world.server.services.pipeline;
    const builder = (await world.clients.builder.me()).user.id;
    // Two of the builder's combining steps are held, should they hold both places.
    const counted = /count\(/i;
    const holdsOfTheirs = [
      holds.hold({ at: "combine", text: counted }),
      holds.hold({ at: "combine", text: counted }),
    ];
    const twenty = Array.from({ length: 20 }, (_, at) =>
      start(world.clients.builder, {
        ...combinedCount(),
        stages: [
          {
            ...combinedCount().stages[0],
            filters: [call(">", [col("id"), { type: "literal", value: -at }])],
          },
        ],
      }),
    );
    await holdsOfTheirs[0]?.reached;
    await waitFor(
      () => combining.waitingFor(builder) >= 1,
      "another of the builder's runs to wait for a place to combine",
    );
    expect(combining.holding(builder)).toBe(1);
    // Another person's question over several sources, counting nothing, is combined at once.
    const theirs = await start(other, {
      ...world.table("shop", "orders"),
      stages: [
        {
          ...combinedCount().stages[0],
          aggregations: undefined,
          fields: [col("id"), col("name", { join: "c" })],
        },
      ],
    });
    expect(theirs).toBe("answered");
    for (const each of holdsOfTheirs) each.release();
    expect(await Promise.all(twenty)).toEqual(Array.from({ length: 20 }, () => "answered"));
    expect(await held()).toEqual(NOTHING);
  });
});
