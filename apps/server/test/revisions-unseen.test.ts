import * as api from "@novi/core";
import {
  dashboardRoutes,
  questionRoutes,
  type RouteContract,
  type RouteInput,
  runRoutes,
} from "@novi/core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";
import { revisionOf } from "./support/server.ts";
import { buildWorld, type World } from "./support/world.ts";

/**
 * A revision tells nothing to someone who may not see what it is of. Every
 * route whose request carries a revision (a save, a move, the trash, a
 * download, a window of a table), found by walking the API's route
 * contracts, answers the current revision and a stale one alike to a person
 * who may not see the thing, and refuses them: one in a collection they may
 * not open, a question whose data they may not see, a dashboard card's
 * question they may not see. A route added later is found the same way,
 * and the walk refuses to pass until it knows how to ask it.
 *
 * A route that streams its answer as a run does (the windows of a table)
 * has sent its status, 200, before it knows the answer: it refuses in its
 * stream. So a refusal here is an error status, or a 200 whose stream
 * ends in an `error` event and holds no `result` or `window` event before
 * it; and the two revisions are answered alike when the streams are the
 * same but for the run's id, which differs between any two runs.
 *
 * Someone who may change a question but not see its data is told its
 * revision: every change they may make answers with its outline, which
 * holds it, so a stale one is refused to them as to anyone.
 */

/** What a revision is of, by what a route's path names. */
type Kind = "collection" | "dashboard" | "question" | "card";

/** A thing a person may not see, and the request a route is sent for it at a revision. */
interface Thing {
  kind: Kind;
  label: string;
  /** The id in the path; for a card, its dashboard's. */
  id: string;
  /** For a card: its id. */
  cardId?: string;
  /** The revision of what the request's revision is of. */
  revision: () => Promise<number>;
}

/** A window route's view and first window: the table in its own order, its first rows. */
const TABLE_VIEW = { version: 1, sort: [] };
const FIRST_WINDOW = { part: "rows", parent: [], after: null, skip: 0, limit: 10 };

/** Each route whose request carries a revision: what its revision is of, and the request. */
const SAMPLES: Record<string, { kind: Kind; input: (thing: Thing, revision: number) => unknown }> =
  {
    "PATCH /api/v1/collections/:id": {
      kind: "collection",
      input: (thing, revision) => ({ params: { id: thing.id }, body: { revision, name: "x" } }),
    },
    "POST /api/v1/collections/:id/move": {
      kind: "collection",
      input: (thing, revision) => ({
        params: { id: thing.id },
        body: { revision, parentId: viewerPersonal },
      }),
    },
    "POST /api/v1/collections/:id/trash": {
      kind: "collection",
      input: (thing, revision) => ({ params: { id: thing.id }, body: { revision } }),
    },
    "POST /api/v1/collections/:id/restore": {
      kind: "collection",
      input: (thing, revision) => ({ params: { id: thing.id }, body: { revision } }),
    },
    "PUT /api/v1/dashboards/:id": {
      kind: "dashboard",
      input: (thing, revision) => ({
        params: { id: thing.id },
        body: { revision, name: "x", description: null, parameters: [], tabs: [], cards: [] },
      }),
    },
    "POST /api/v1/dashboards/:id/move": {
      kind: "dashboard",
      input: (thing, revision) => ({
        params: { id: thing.id },
        body: { revision, collectionId: viewerPersonal },
      }),
    },
    "POST /api/v1/dashboards/:id/trash": {
      kind: "dashboard",
      input: (thing, revision) => ({ params: { id: thing.id }, body: { revision } }),
    },
    "POST /api/v1/dashboards/:id/restore": {
      kind: "dashboard",
      input: (thing, revision) => ({ params: { id: thing.id }, body: { revision } }),
    },
    "PATCH /api/v1/questions/:id": {
      kind: "question",
      input: (thing, revision) => ({ params: { id: thing.id }, body: { revision, name: "x" } }),
    },
    "POST /api/v1/questions/:id/move": {
      kind: "question",
      input: (thing, revision) => ({
        params: { id: thing.id },
        body: { revision, collectionId: viewerPersonal },
      }),
    },
    "POST /api/v1/questions/:id/trash": {
      kind: "question",
      input: (thing, revision) => ({ params: { id: thing.id }, body: { revision } }),
    },
    "POST /api/v1/questions/:id/restore": {
      kind: "question",
      input: (thing, revision) => ({ params: { id: thing.id }, body: { revision } }),
    },
    "POST /api/v1/questions/:id/download": {
      kind: "question",
      input: (thing, revision) => ({ params: { id: thing.id }, body: { format: "csv", revision } }),
    },
    "POST /api/v1/questions/:id/window": {
      kind: "question",
      input: (thing, revision) => ({
        params: { id: thing.id },
        body: { revision, view: TABLE_VIEW, window: FIRST_WINDOW, reading: null },
      }),
    },
    "POST /api/v1/dashboards/:id/cards/:cardId/window": {
      kind: "card",
      input: (thing, revision) => ({
        params: { id: thing.id, cardId: thing.cardId },
        body: {
          revision: overviewRevision,
          questionRevision: revision,
          view: TABLE_VIEW,
          window: FIRST_WINDOW,
          reading: null,
        },
      }),
    },
    "POST /api/v1/dashboards/:id/cards/:cardId/download": {
      kind: "card",
      input: (thing, revision) => ({
        params: { id: thing.id, cardId: thing.cardId },
        body: { format: "csv", revision: overviewRevision, questionRevision: revision },
      }),
    },
  };

let world: World;
let viewerPersonal = "";
let overviewRevision = 1;
const things: Thing[] = [];

beforeAll(async () => {
  world = await buildWorld();
  const { admin, ids } = world;
  viewerPersonal = (await world.viewer.me()).user.personalCollectionId;
  const board = await admin.ok(dashboardRoutes.create, {
    body: { name: "Finance board", collectionId: ids.finance },
  });
  const overview = await admin.ok(dashboardRoutes.get, { params: { id: ids.dashboard } });
  overviewRevision = overview.revision;
  const salariesCard = overview.cards.find(
    (card) => card.kind === "question" && card.questionId === ids.salariesQuestion,
  );
  if (!salariesCard) throw new Error("The overview has no card of the salaries question.");
  const revision = (kind: "collection" | "dashboard" | "question", id: string) => () =>
    revisionOf(world.server, kind, id);
  // The viewer may open Shared and the overview; not Finance, nor hr's data.
  things.push(
    {
      kind: "collection",
      label: "a collection they may not open",
      id: ids.finance,
      revision: revision("collection", ids.finance),
    },
    {
      kind: "dashboard",
      label: "a dashboard in it",
      id: board.id,
      revision: revision("dashboard", board.id),
    },
    {
      kind: "question",
      label: "a question in it",
      id: ids.financeQuestion,
      revision: revision("question", ids.financeQuestion),
    },
    {
      kind: "question",
      label: "a question whose data they may not see",
      id: ids.salariesQuestion,
      revision: revision("question", ids.salariesQuestion),
    },
    {
      kind: "card",
      label: "a card, on a dashboard they may see, of a question they may not",
      id: ids.dashboard,
      cardId: salariesCard.id,
      revision: revision("question", ids.salariesQuestion),
    },
  );
});

afterAll(() => world.server.stop());

/** What an answer's body tells, with a run's id, which differs between any two, set aside. */
function told(body: unknown): string {
  return JSON.stringify(body).replace(/runId\\?":\\?"[^"\\]+/g, "runId");
}

/**
 * Whether an answer refused: an error status, or, for a route that streams
 * its answer as a run does, a stream that ends in an `error` event with no
 * answer (`result`, `window`) before it.
 */
function refused(answer: { status: number; body: string }): boolean {
  if (answer.status !== 200) return true;
  const text: unknown = JSON.parse(answer.body);
  if (typeof text !== "string") return false;
  const types = text
    .trim()
    .split("\n")
    .map((line): unknown => {
      try {
        const event: unknown = JSON.parse(line);
        return typeof event === "object" && event !== null && "type" in event
          ? event.type
          : undefined;
      } catch {
        return undefined;
      }
    });
  return types.at(-1) === "error" && !types.includes("result") && !types.includes("window");
}

/** Every route contract the API has. */
function everyRoute(): RouteContract[] {
  const routes: RouteContract[] = [];
  for (const value of Object.values(api)) {
    if (value === null || typeof value !== "object") continue;
    for (const each of Object.values(value as Record<string, unknown>)) {
      const route = each as Partial<RouteContract> | null;
      if (
        route !== null &&
        typeof route === "object" &&
        typeof route.path === "string" &&
        route.path.startsWith("/api/") &&
        typeof route.method === "string"
      ) {
        routes.push(route as RouteContract);
      }
    }
  }
  return routes;
}

/** Whether a route's request carries a revision of something. */
function takesRevision(route: RouteContract): boolean {
  const schema = route.body ?? route.query;
  if (schema === undefined) return false;
  const text = JSON.stringify(
    z.toJSONSchema(schema as z.ZodType, { unrepresentable: "any", io: "input" }),
  );
  return /"[a-zA-Z]*[rR]evision"/.test(text);
}

describe("a revision, to someone who may not see what it is of", () => {
  it("is answered alike, current or stale, on every route that takes one", async () => {
    const routes = everyRoute().filter((route) => route.access !== "admin" && takesRevision(route));
    // The walk finds what the API has.
    for (const route of [
      questionRoutes.update,
      dashboardRoutes.save,
      runRoutes.downloadQuestion,
      runRoutes.downloadCard,
    ]) {
      expect(routes).toContain(route);
    }
    const differences: string[] = [];
    let compared = 0;
    for (const route of routes) {
      const key = `${route.method} ${route.path}`;
      const sample = SAMPLES[key];
      if (!sample) {
        throw new Error(`The route ${key} takes a revision: say in SAMPLES how to ask it.`);
      }
      for (const thing of things.filter((each) => each.kind === sample.kind)) {
        const current = await thing.revision();
        const answers = [];
        for (const sent of [current, current + 7]) {
          const answer = await world.viewer.call(
            route,
            sample.input(thing, sent) as RouteInput<RouteContract>,
          );
          answers.push({ status: answer.status, body: told(answer.body) });
        }
        compared++;
        const [now, stale] = answers;
        if (JSON.stringify(now) !== JSON.stringify(stale)) {
          differences.push(
            `${key}, ${thing.label}: ${JSON.stringify(now)} at the current revision, ${JSON.stringify(stale)} at a stale one`,
          );
        }
        expect({ key, thing: thing.label, refused: now !== undefined && refused(now) }).toEqual({
          key,
          thing: thing.label,
          refused: true,
        });
      }
    }
    expect(differences).toEqual([]);
    expect(compared).toBeGreaterThanOrEqual(19);
  });

  it("is told to someone who may change a question but not see its data, as every change tells it", async () => {
    // The seller may edit Sales team, and may not read hr.salaries.
    const made = await world.admin.ok(questionRoutes.create, {
      body: { name: "Pay", collectionId: world.ids.salesTeam, query: world.table("salaries") },
    });
    const stale = await world.seller.call(questionRoutes.update, {
      params: { id: made.id },
      body: { revision: made.revision + 7, name: "Team pay" },
    });
    expect(stale.status).toBe(409);
    const renamed = await world.seller.ok(questionRoutes.update, {
      params: { id: made.id },
      body: { revision: made.revision, name: "Team pay" },
    });
    expect(renamed).toMatchObject({ outline: true, revision: made.revision + 1 });
  });
});
