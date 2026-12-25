import { call, col } from "@novi/core";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { buildCombinedWorld, type CombinedWorld } from "./support/combined-world.ts";
import { NOTHING, nothingHeld } from "./support/held.ts";
import { createHolds, type Holds } from "./support/holds.ts";
import { combinedCount, countOf, startRun } from "./support/leaving.ts";
import type { TestClient } from "./support/server.ts";
import { waitFor } from "./support/waiting.ts";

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
  // One place a person, so that their runs wait; and time to, since twenty of them do in turn.
  world = await buildCombinedWorld({
    holds,
    runLimits: { perUser: 1, queueWaitMs: 5 * 60_000 },
  });
  other = await world.server.addUser(world.clients.admin, {
    email: "second.builder@example.com",
    name: "Second builder",
    groupIds: [world.groups.builder],
  });
});
afterAll(() => world?.stop());

/**
 * Everything a run holds on this server, which must all be given back:
 * waited for in rounds, failing if it never comes.
 */
async function held() {
  const ids = [(await world.clients.builder.me()).user.id, (await other.me()).user.id];
  return nothingHeld(world.server, ids);
}

describe("the run an execution runs as leaving", () => {
  it("leaves a question of one data source to the others while it waits for its place", async () => {
    const { executions, gate } = world.server.services.pipeline;
    const builder = (await world.clients.builder.me()).user.id;
    // The builder's one place is taken by a statement of theirs, held at its source.
    const theirs = holds.hold({ at: "statement", text: /"customers"/ });
    const occupying = startRun(world, world.clients.builder, countOf(world, "customers"));
    await theirs.reached;
    const leaving = new AbortController();
    const first = startRun(world, world.clients.builder, countOf(world, "orders"), leaving.signal);
    await waitFor(() => gate.waiting(`user:${builder}`) === 1, "the run to wait for its place");
    const second = startRun(world, other, countOf(world, "orders"));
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
    const first = startRun(world, world.clients.builder, countOf(world, "orders"), leaving.signal);
    await statement.reached;
    const second = startRun(world, other, countOf(world, "orders"));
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
      const first = startRun(world, world.clients.builder, combinedCount(world), leaving.signal);
      await hold.reached;
      const second = startRun(world, other, combinedCount(world));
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
    const first = startRun(world, world.clients.builder, combinedCount(world), leaving.signal);
    await waitFor(() => combining.waiting === 1, "the run to wait for a place to combine");
    const second = startRun(world, other, combinedCount(world));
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
    const occupying = startRun(world, world.clients.builder, countOf(world, "customers"));
    await theirs.reached;
    const question = startRun(world, world.clients.builder, combinedCount(world));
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
      startRun(world, world.clients.builder, {
        ...combinedCount(world),
        stages: [
          {
            ...combinedCount(world).stages[0],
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
    const theirs = await startRun(world, other, {
      ...world.table("shop", "orders"),
      stages: [
        {
          ...combinedCount(world).stages[0],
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
