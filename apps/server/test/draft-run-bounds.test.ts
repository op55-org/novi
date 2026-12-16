import {
  type CardWiring,
  call,
  col,
  type DraftRunCard,
  dashboardRoutes,
  lit,
  newId,
  type Parameter,
  type Query,
  type RunEvent,
  runRoutes,
} from "@novi/core";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { authorizeWire } from "../src/access/query-access.ts";
import { buildSampleWorld, runEvents, type SampleWorld } from "./support/sample-world.ts";

// Counts judgments of a wire, each passed on to the judge itself: what one request costs.
vi.mock("../src/access/query-access.ts", async (original) => {
  const module = await original<typeof import("../src/access/query-access.ts")>();
  return { ...module, authorizeWire: vi.fn(module.authorizeWire) };
});
const judged = vi.mocked(authorizeWire);

/**
 * What a run of a dashboard's draft may cost before anything of it runs: it
 * is held whole to the bounds the save holds a document to, before any
 * card is judged, and each wire is judged once in the run for each
 * question or query, filter, and target, as in the save.
 */

let world: SampleWorld;
beforeAll(async () => {
  world = await buildSampleWorld();
}, 120_000);
afterAll(() => world?.stop());
beforeEach(() => {
  judged.mockClear();
});

const filters: Parameter[] = ["a", "b", "c"].map((id) => ({
  id,
  name: id,
  slug: id,
  type: "text",
}));
const wire = (parameterId: string, column: string): CardWiring => ({
  parameterId,
  target: { type: "column", stage: 0, column: col(column) },
});
const ordersOver = (total: number): Query =>
  ({
    ...world.table("orders"),
    stages: [
      {
        filters: [call(">", [col("total"), lit(total)])],
        aggregations: [{ name: "count", expr: call("count", []) }],
      },
    ],
  }) as Query;

async function emptyDashboard(): Promise<string> {
  return (
    await world.clients.analyst.ok(dashboardRoutes.create, {
      body: { name: `Bounds ${newId().slice(-6)}`, collectionId: world.ids.shared },
    })
  ).id;
}

function draftRun(id: string, cards: DraftRunCard[], parameters = filters): Promise<RunEvent[]> {
  return runEvents(world.clients.analyst, runRoutes.dashboard, {
    params: { id },
    body: { cardIds: cards.map((card) => card.id), draft: { parameters, cards } },
  });
}

describe("a draft held to the save's bounds before anything is judged", () => {
  it("a draft larger than a dashboard may be is refused whole, in the save's words", async () => {
    const id = await emptyDashboard();
    // The reviewer's: 400 cards of 100 wires each, 4 MB, under the request's bound.
    const wiring = [...Array.from({ length: 99 }, () => wire("a", "status")), wire("a", "nope")];
    const cards = Array.from({ length: 400 }, () => ({
      id: newId(),
      questionId: world.ids.questions.byStatus,
      wiring,
    }));
    const events = await draftRun(id, cards);
    expect(events.map((event) => event.type)).toEqual(["error", "done"]);
    const [refusal] = events;
    expect(refusal).toMatchObject({
      error: {
        code: "invalid-request",
        message: expect.stringMatching(
          /^This dashboard is too large to save: its cards, tabs, and filters take [\d,]+ KB, and a dashboard can take up to 1,024 KB\./,
        ),
      },
    });
    expect(judged).not.toHaveBeenCalled();
  });

  it("a query of the draft larger than a question may be is refused whole, in the save's words", async () => {
    const id = await emptyDashboard();
    const large = "x".repeat(99_000);
    const query = {
      ...world.table("orders"),
      stages: [{ filters: [0, 1, 2].map((n) => call("=", [col("status"), lit(`${n}${large}`)])) }],
    } as Query;
    const events = await draftRun(id, [
      { id: newId(), questionId: newId(), query, wiring: [wire("a", "status")] },
    ]);
    expect(events.map((event) => event.type)).toEqual(["error", "done"]);
    expect(events[0]).toMatchObject({
      error: {
        code: "invalid-request",
        message: expect.stringMatching(
          /^A question of this dashboard is too large to save: its query and chart settings take [\d,]+ KB, and a question can take up to 256 KB\./,
        ),
      },
    });
    expect(judged).not.toHaveBeenCalled();
  });

  it("two cards of one id, and a wire to a filter the draft does not have, are refused whole", async () => {
    const id = await emptyDashboard();
    const card = { id: newId(), questionId: world.ids.questions.byStatus, wiring: [] };
    const twice = await draftRun(id, [card, card]);
    expect(twice[0]).toMatchObject({ error: { message: "Two cards have the same id." } });
    const elsewhere = await draftRun(id, [{ ...card, wiring: [wire("nowhere", "status")] }]);
    expect(elsewhere[0]).toMatchObject({
      error: { message: "A card is wired to a filter the dashboard does not have." },
    });
    expect(judged).not.toHaveBeenCalled();
  });
});

describe("one filter wired twice to one place on a card", () => {
  const save = async (id: string, wiring: CardWiring[]) => {
    const read = await world.clients.analyst.ok(dashboardRoutes.get, { params: { id } });
    return world.clients.analyst.call(dashboardRoutes.save, {
      params: { id },
      body: {
        revision: read.revision,
        name: read.name,
        description: null,
        parameters: filters,
        tabs: [],
        cards: [
          {
            id: newId(),
            tabId: null,
            kind: "question",
            questionId: world.ids.questions.byStatus,
            x: 0,
            y: 0,
            w: 6,
            h: 4,
            wiring,
          },
        ],
      },
    });
  };
  const twice = "A card is wired to the same filter twice in the same place.";

  it.each<[string, CardWiring]>([
    ["a column", wire("a", "status")],
    [
      "a column through a key",
      {
        parameterId: "a",
        target: { type: "column", stage: 0, column: col("country", { via: ["customer_id"] }) },
      },
    ],
  ])("at %s: refused whole by the draft's run and by the save, judging nothing", async (_, one) => {
    const id = await emptyDashboard();
    const events = await draftRun(id, [
      { id: newId(), questionId: world.ids.questions.byStatus, wiring: [one, one] },
    ]);
    expect(events).toEqual([
      { type: "error", error: { code: "invalid-request", message: twice } },
      { type: "done" },
    ]);
    const saved = await save(id, [one, one]);
    expect(saved).toMatchObject({
      status: 400,
      body: { error: { code: "invalid-request", message: twice } },
    });
    expect(judged).not.toHaveBeenCalled();
  });

  it("on two places of a card, and two filters on one place, it stays", async () => {
    const id = await emptyDashboard();
    const wiring = [wire("a", "status"), wire("a", "channel"), wire("b", "status")];
    const events = await draftRun(id, [
      { id: newId(), questionId: world.ids.questions.byStatus, wiring },
    ]);
    expect(events.filter((event) => event.type === "result")).toHaveLength(1);
    expect((await save(id, wiring)).status).toBe(200);
  });
});

describe("each wire judged once in a request", () => {
  // Three wires on every card: two filters to one column, one to another.
  const wiring = [wire("a", "status"), wire("b", "status"), wire("c", "channel")];

  it("judges a new wire before the first save even when its question is visible", async () => {
    const card = { id: newId(), questionId: world.ids.questions.byStatus };
    const preview = async (who: "analyst" | "viewer", wiring: CardWiring[]) => {
      const client = world.clients[who];
      return runEvents(client, runRoutes.newDashboard, {
        params: { id: (await client.me()).user.personalCollectionId },
        body: { cardIds: [card.id], draft: { parameters: filters, cards: [{ ...card, wiring }] } },
      });
    };
    const result = expect.objectContaining({ type: "result", key: card.id });
    expect(await preview("viewer", [])).toContainEqual(result);
    expect(judged).not.toHaveBeenCalled();
    const status = wire("a", "status");
    const denied = await preview("viewer", [status]);
    expect(denied).not.toContainEqual(result);
    expect(denied.find((event) => event.type === "error")).toMatchObject({
      key: card.id,
      error: { code: "forbidden", details: { parameterId: "a" } },
    });
    expect(judged).toHaveBeenCalledTimes(1);
    expect(await preview("analyst", [status])).toContainEqual(result);
    expect(judged).toHaveBeenCalledTimes(2);
    expect(judged.mock.calls.map(([, , , filter, target]) => [filter.id, target])).toEqual([
      ["a", status.target],
      ["a", status.target],
    ]);
  });

  it("on fifty cards of one saved question: three judgments", async () => {
    const id = await emptyDashboard();
    const cards = Array.from({ length: 50 }, () => ({
      id: newId(),
      questionId: world.ids.questions.byStatus,
      wiring,
    }));
    const events = await draftRun(id, cards);
    expect(events.filter((event) => event.type === "result")).toHaveLength(50);
    expect(judged).toHaveBeenCalledTimes(3);
  });

  it("on fifty cards of two queries of the draft: three judgments for each", async () => {
    const id = await emptyDashboard();
    const cards = Array.from({ length: 50 }, (_, n) => ({
      id: newId(),
      questionId: newId(),
      query: ordersOver(n % 2),
      wiring,
    }));
    const events = await draftRun(id, cards);
    expect(events.filter((event) => event.type === "result")).toHaveLength(50);
    expect(judged).toHaveBeenCalledTimes(6);
  });

  it("a refused wire on fifty cards: judged once, and each card refused in its words", async () => {
    const id = await emptyDashboard();
    const cards = Array.from({ length: 50 }, () => ({
      id: newId(),
      questionId: world.ids.questions.byStatus,
      wiring: [wire("a", "nope")],
    }));
    const events = await draftRun(id, cards);
    const errors = events.filter((event) => event.type === "error");
    expect(errors).toHaveLength(50);
    expect(new Set(errors.map((event) => JSON.stringify(event.error))).size).toBe(1);
    expect(judged).toHaveBeenCalledTimes(1);
  });

  it("in a save of fifty cards of one question: three judgments", async () => {
    const id = await emptyDashboard();
    const read = await world.clients.analyst.ok(dashboardRoutes.get, { params: { id } });
    await world.clients.analyst.ok(dashboardRoutes.save, {
      params: { id },
      body: {
        revision: read.revision,
        name: read.name,
        description: null,
        parameters: filters,
        tabs: [],
        cards: Array.from({ length: 50 }, (_, n) => ({
          id: newId(),
          tabId: null,
          kind: "question" as const,
          questionId: world.ids.questions.byStatus,
          x: 0,
          y: n * 4,
          w: 4,
          h: 4,
          wiring,
        })),
      },
    });
    expect(judged).toHaveBeenCalledTimes(3);
  });
});
