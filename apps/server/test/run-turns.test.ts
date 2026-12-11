import {
  type CardWiring,
  type CollectionNode,
  call,
  col,
  collectionRoutes,
  type DraftRunCard,
  lit,
  newId,
  type Parameter,
  type Query,
  questionRoutes,
  type RouteContract,
  type RouteInput,
  runRoutes,
} from "@novi/core";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { authorizeWire } from "../src/access/query-access.ts";
import {
  buildSampleWorld,
  rawRequest,
  rawRunEvents,
  type SampleWorld,
} from "./support/sample-world.ts";
import type { TestClient } from "./support/server.ts";

vi.mock("../src/access/query-access.ts", async (original) => {
  const module = await original<typeof import("../src/access/query-access.ts")>();
  return { ...module, authorizeWire: vi.fn(module.authorizeWire) };
});
const judged = vi.mocked(authorizeWire);

/**
 * The work a run does before it takes a place at its data source
 * (loading, judging a draft's card, resolving, authorizing, compiling,
 * looking in the cache) is done in its person's turns (`PrepareTurns`), on
 * every route that runs. With the analyst's one turn held by a run of
 * theirs stopped at a hook after authorizing:
 *
 * | Who | Route | Answer |
 * | --- | --- | --- |
 * | analyst | a question's run | waits in the analyst's line, then answers |
 * | analyst | a query's run | waits, then answers |
 * | analyst | a dashboard's run | waits, then answers |
 * | analyst | a dashboard draft's run | waits, then answers |
 * | analyst | a dashboard filter's values | waits, then answers |
 * | analyst | a field's values | waits, then answers |
 * | analyst | a question's download | waits, then answers |
 * | analyst | a query's SQL | waits, then answers |
 * | analyst | a question's run, its request ended while waiting | out of the line, never prepared |
 * | viewer | a question's run | answers at once |
 *
 * And a draft's cards are judged one turn at a time, each turn beginning
 * only once the server has seen to what else waits, so other work goes on
 * between one card's judging and the next.
 */

let world: SampleWorld;
/** Released to let the held run go on; replaced for each hold. */
let release = () => {};
/** Whether the next run of `HELD` stops at the hook, and who it was for. */
let holding: { reached: () => void } | null = null;
let analystId = "";

/** A query only the holding run asks, so the hook knows it. */
const HELD = 41_041;

function heldQuery(): Query {
  return {
    ...world.table("orders"),
    stages: [
      {
        filters: [call(">", [col("total"), lit(HELD)])],
        aggregations: [{ name: "count", expr: call("count", []) }],
      },
    ],
  } as Query;
}

beforeAll(async () => {
  world = await buildSampleWorld({ runLimits: { perUser: 1 } });
  world.server.services.pipeline.hooks.add("afterAuthorize", async (view) => {
    if (holding === null || view.kind !== "ad-hoc" || view.userId === null) return;
    const reached = holding.reached;
    holding = null;
    analystId = view.userId;
    await new Promise<void>((resolve) => {
      release = resolve;
      reached();
    });
  });
}, 120_000);
afterAll(() => world?.stop());

/** Runs `HELD` as the analyst and stops it in its turn; `held` resolves with its events once let go. */
async function holdTheAnalystsTurn(): Promise<{ held: Promise<unknown> }> {
  const reached = new Promise<void>((resolve) => {
    holding = { reached: resolve };
  });
  const held = rawRunEvents(world.clients.analyst, runRoutes.adHoc, {
    body: { query: heldQuery() },
  });
  await reached;
  expect(world.server.services.pipeline.turns.holding(analystId)).toBe(1);
  return { held };
}

/** Turns of the event loop until `done`, at most `looks` of them. */
async function until(done: () => boolean, looks = 10_000): Promise<void> {
  for (let look = 0; !done(); look++) {
    if (look >= looks) throw new Error("It never happened.");
    await new Promise((resolve) => setImmediate(resolve));
  }
}

const waiting = () => world.server.services.pipeline.turns.waiting(analystId);

/** A request of the client's; its status and body. */
function request<R extends RouteContract>(client: TestClient, route: R, input: RouteInput<R>) {
  return client.call(route, input);
}

describe("a run's preparing, in its person's turn", () => {
  const routes: [string, () => Promise<{ status: number; body: unknown }>][] = [
    [
      "a question's run",
      () =>
        request(world.clients.analyst, runRoutes.question, {
          params: { id: world.ids.questions.byStatus },
          body: {},
        }),
    ],
    [
      "a query's run",
      () =>
        request(world.clients.analyst, runRoutes.adHoc, {
          body: { query: world.table("orders") },
        }),
    ],
    [
      "a dashboard's run",
      () =>
        request(world.clients.analyst, runRoutes.dashboard, {
          params: { id: world.ids.dashboard },
          body: { cardIds: [world.ids.cards.byStatus] },
        }),
    ],
    [
      "a dashboard draft's run",
      () =>
        request(world.clients.analyst, runRoutes.dashboard, {
          params: { id: world.ids.dashboard },
          body: {
            cardIds: [world.ids.cards.byStatus],
            draft: {
              parameters: [],
              cards: [
                {
                  id: world.ids.cards.byStatus,
                  questionId: world.ids.questions.byStatus,
                  wiring: [],
                },
              ],
            },
          },
        }),
    ],
    [
      "a dashboard filter's values",
      () =>
        request(world.clients.analyst, runRoutes.parameterValues, {
          params: { id: world.ids.dashboard, parameterId: "status" },
          body: {},
        }),
    ],
    [
      "a field's values",
      () =>
        request(world.clients.analyst, runRoutes.fieldValues, {
          params: { id: world.ids.fields["orders.status"] as string },
          query: {},
        }),
    ],
    [
      "a question's download",
      async () => {
        const question = await world.clients.analyst.ok(questionRoutes.get, {
          params: { id: world.ids.questions.byStatus },
        });
        return request(world.clients.analyst, runRoutes.downloadQuestion, {
          params: { id: world.ids.questions.byStatus },
          body: { format: "csv", revision: question.revision },
        });
      },
    ],
    [
      "a query's SQL",
      () =>
        request(world.clients.analyst, runRoutes.sql, {
          body: { query: world.table("orders") },
        }),
    ],
  ];

  for (const [name, send] of routes) {
    it(`${name}: waits for the person's turn, then answers`, async () => {
      const { held } = await holdTheAnalystsTurn();
      const answer = send();
      try {
        await until(() => waiting() === 1);
      } finally {
        release();
        await held;
      }
      const { status, body } = await answer;
      expect(status, JSON.stringify(body)).toBe(200);
      if (typeof body === "string" && body.includes('"type":"error"')) {
        throw new Error(`It failed: ${body}`);
      }
      expect(world.server.services.pipeline.turns.holding(analystId)).toBe(0);
    });
  }

  it("a run whose request ended while it waited leaves the line, and is never prepared", async () => {
    const { held } = await holdTheAnalystsTurn();
    const prepared = vi.fn();
    try {
      const response = await rawRequest(world.server, world.clients.analyst, runRoutes.question, {
        params: { id: world.ids.questions.plainOrders },
        body: {},
      });
      await until(() => waiting() === 1);
      world.server.services.pipeline.hooks.add("afterAuthorize", (view) => {
        if (view.questionId === world.ids.questions.plainOrders) prepared();
      });
      await response.body?.cancel();
      await until(() => waiting() === 0);
    } finally {
      release();
      await held;
    }
    // Its place in the line went to nobody: the analyst's turns are all free, and it never ran.
    await until(() => world.server.services.pipeline.turns.holding(analystId) === 0);
    expect(prepared).not.toHaveBeenCalled();
  });

  it("someone else's run is not held by the person's", async () => {
    const { held } = await holdTheAnalystsTurn();
    try {
      const theirs = await request(world.clients.viewer, runRoutes.question, {
        params: { id: world.ids.questions.byStatus },
        body: {},
      });
      expect(theirs.status).toBe(200);
      expect(waiting()).toBe(0);
    } finally {
      release();
      await held;
    }
  });
});

describe("a draft's cards, judged one turn at a time", () => {
  const filters: Parameter[] = Array.from({ length: 3 }, (_, n) => ({
    id: `f${n}`,
    name: `f${n}`,
    slug: `f${n}`,
    type: "text",
  }));
  const wire = (n: number): CardWiring => ({
    parameterId: `f${n}`,
    target: { type: "column", stage: 0, column: col("status") },
  });
  /** Cards of their own queries, each wired to every filter and to a column that is not there. */
  const cards = (count: number): DraftRunCard[] =>
    Array.from({ length: count }, (_, n) => ({
      id: newId(),
      questionId: newId(),
      query: {
        ...world.table("orders"),
        stages: [{ filters: [call(">", [col("total"), lit(n)])] }],
      } as Query,
      wiring: [
        wire(0),
        wire(1),
        wire(2),
        { parameterId: "f0", target: { type: "column", stage: 0, column: col("nope") } },
      ],
    }));

  it("let other work in between them, on an application database inside the server", async () => {
    // The sample world's application database is PGlite, inside the process.
    const drafts = [cards(60), cards(60)];
    const total = drafts.length * 60 * 4;
    judged.mockClear();
    const runs = drafts.map((sent) =>
      rawRunEvents(world.clients.analyst, runRoutes.dashboard, {
        params: { id: world.ids.dashboard },
        body: { cardIds: sent.map((card) => card.id), draft: { parameters: filters, cards: sent } },
      }),
    );
    await until(() => judged.mock.calls.length > 0);
    // Work that waits for the event loop, as a request from the network does.
    const seenAfter = await new Promise<number>((resolve) =>
      setImmediate(() => resolve(judged.mock.calls.length)),
    );
    const tree = await new Promise<CollectionNode[]>((resolve, reject) =>
      setImmediate(() =>
        world.clients.viewer
          .ok(collectionRoutes.tree, {})
          .then((answer) => resolve(answer.collections), reject),
      ),
    );
    const treeAfter = judged.mock.calls.length;
    const events = (await Promise.all(runs)).flat();
    expect(judged.mock.calls.length).toBe(total);
    expect(events.filter((event) => event.type === "error")).toHaveLength(120);
    expect(tree.length).toBeGreaterThan(0);
    // Each began while the drafts' cards were still being judged, not after them all.
    expect(seenAfter).toBeLessThan(total / 4);
    expect(treeAfter).toBeLessThan(total / 2);
  });
});
