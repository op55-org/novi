import * as api from "@novi/core";
import {
  dashboardRoutes,
  questionRoutes,
  type RouteContract,
  type RouteInput,
  runRoutes,
} from "@novi/core";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";
import { tables } from "../src/db/schema.ts";
import { revisionOf, type TestClient } from "./support/server.ts";
import { smtpServer } from "./support/smtp.ts";
import { confirmed } from "./support/subscribing.ts";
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
 * A refusal counts only as the access module gives it, by its code
 * (`forbidden`, `not-found`): a route refused for anything else (a request
 * it cannot read, an engine that runs nothing) would pass the walk however
 * it treats access. So each request is also sent by someone who may see
 * the thing, the administrator, who must get past access: at a stale
 * revision, which a route that changes something refuses after access
 * without changing it, and, for a route that only reads (a download, a
 * window), at the current one, which it answers. The world's engine runs
 * statements, a run keeps two rows, and the windows' view sorts by the
 * key, so a window route answers a window of rows read on past the run's.
 *
 * Someone who may change a question but not see its data is told its
 * revision: every change they may make answers with its outline, which
 * holds it, so a stale one is refused to them as to anyone.
 */

/** What a revision is of, by what a route's path names. */
type Kind = "collection" | "dashboard" | "question" | "card" | "upload" | "subscription";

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

/** A window route's view and first window: the table sorted by its key, its first rows. */
const TABLE_VIEW = { version: 1, sort: [{ column: "id", direction: "asc" }] };
const FIRST_WINDOW = { part: "rows", parent: [], after: null, skip: 0, limit: 10 };

/** A download's order on screen, which a download route is asked with as well as without. */
const SCREEN_ORDER = [{ column: "id", direction: "asc" }];

/** The codes the access module refuses with. */
const ACCESS_REFUSALS = ["forbidden", "not-found"];

/**
 * Each route whose request carries a revision: what its revision is of, the
 * request, whether the route only reads (changes nothing), so someone who
 * may see the thing is answered at the current revision, and whether it is
 * also asked in the order on screen (`sorted`), which a download reads by
 * another statement and must refuse alike.
 */
const SAMPLES: Record<
  string,
  {
    kind: Kind;
    reads?: true;
    sorted?: true;
    input: (thing: Thing, revision: number) => { params: object; body: object };
  }
> = {
  "POST /api/v1/subscriptions": {
    kind: "subscription",
    input: (thing, revision) => ({
      params: {},
      body: {
        edit: { id: thing.id, revision },
        spec: report,
        expected: { nextAt: "2030-01-01T08:00:00.000Z", due: false },
      },
    }),
  },
  "POST /api/v1/subscriptions/:id/change": {
    kind: "subscription",
    input: (thing, revision) => ({ params: { id: thing.id }, body: { revision, action: "pause" } }),
  },
  "POST /api/v1/uploads": {
    kind: "upload",
    input: (thing, revision) => ({
      params: {},
      body: {
        fileName: "salaries.csv",
        size: 8,
        target: { id: thing.id, mode: "replace", revision },
      },
    }),
  },
  "PATCH /api/v1/uploaded-tables/:id": {
    kind: "upload",
    input: (thing, revision) => ({ params: { id: thing.id }, body: { revision, name: "Pay" } }),
  },
  "DELETE /api/v1/uploaded-tables/:id": {
    kind: "upload",
    input: (thing, revision) => ({
      params: { id: thing.id },
      body: {
        revision,
        impact: {
          names: [],
          filters: [],
          policies: [],
          metadata: [],
          signature: "",
          others: 0,
          columns: [],
        },
      },
    }),
  },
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
  "POST /api/v1/collections/:id/delete": {
    kind: "collection",
    input: (thing, revision) => ({ params: { id: thing.id }, body: { revision, seal: "x" } }),
  },
  "PUT /api/v1/dashboards/:id": {
    kind: "dashboard",
    input: (thing, revision) => ({
      params: { id: thing.id },
      body: { revision, name: "x", description: null, parameters: [], tabs: [], cards: [] },
    }),
  },
  "POST /api/v1/dashboards/:id/copy": {
    kind: "dashboard",
    input: (thing, revision) => ({
      params: { id: thing.id },
      body: { revision, name: "x", collectionId: viewerPersonal },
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
  "POST /api/v1/dashboards/:id/restore-version": {
    kind: "dashboard",
    input: (thing, revision) => ({ params: { id: thing.id }, body: { revision, version: 1 } }),
  },
  "POST /api/v1/dashboards/:id/restore": {
    kind: "dashboard",
    input: (thing, revision) => ({ params: { id: thing.id }, body: { revision } }),
  },
  "POST /api/v1/dashboards/:id/delete": {
    kind: "dashboard",
    input: (thing, revision) => ({ params: { id: thing.id }, body: { revision, seal: "x" } }),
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
  "POST /api/v1/questions/:id/restore-version": {
    kind: "question",
    input: (thing, revision) => ({ params: { id: thing.id }, body: { revision, version: 1 } }),
  },
  "POST /api/v1/questions/:id/restore": {
    kind: "question",
    input: (thing, revision) => ({ params: { id: thing.id }, body: { revision } }),
  },
  "POST /api/v1/questions/:id/delete": {
    kind: "question",
    input: (thing, revision) => ({ params: { id: thing.id }, body: { revision, seal: "x" } }),
  },
  "POST /api/v1/questions/:id/download": {
    kind: "question",
    reads: true,
    sorted: true,
    input: (thing, revision) => ({ params: { id: thing.id }, body: { format: "csv", revision } }),
  },
  "POST /api/v1/questions/:id/window": {
    kind: "question",
    reads: true,
    input: (thing, revision) => ({
      params: { id: thing.id },
      body: { revision, view: TABLE_VIEW, window: FIRST_WINDOW, reading: null },
    }),
  },
  "POST /api/v1/dashboards/:id/cards/:cardId/window": {
    kind: "card",
    reads: true,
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
    reads: true,
    sorted: true,
    input: (thing, revision) => ({
      params: { id: thing.id, cardId: thing.cardId },
      body: { format: "csv", revision: overviewRevision, questionRevision: revision },
    }),
  },
};

let world: World;
let report: api.SubscriptionSpec;
let viewerPersonal = "";
let overviewRevision = 1;
const things: Thing[] = [];

beforeAll(async () => {
  // Two rows a run, so a window of a table of more reads on past them.
  world = await buildWorld({ rows: true, runLimits: { maxRows: 2 } });
  const { admin, ids } = world;
  const relay = await smtpServer();
  try {
    const [channel] = await admin.ok(api.subscriptionRoutes.channels, {});
    if (!channel) throw new Error("No delivery channel");
    await admin.ok(api.subscriptionRoutes.test, {
      body: {
        id: channel.id,
        revision: 0,
        value: { host: "127.0.0.1", port: relay.port, security: "plain", from: "novi@example.org" },
      },
    });
    report = {
      version: 1,
      channel: channel.id,
      item: { kind: "dashboard", id: ids.dashboard },
      tabId: null,
      parameters: {},
      schedule: { frequency: "daily", hour: 8, minute: 0 },
      people: [(await admin.me()).user.id],
      groups: [],
      csv: false,
    };
    const { id } = await admin.ok(
      api.subscriptionRoutes.save,
      await confirmed(admin, null, report),
    );
    things.push({
      kind: "subscription",
      label: "someone else's subscription",
      id,
      revision: async () => 1,
    });
  } finally {
    relay.close();
  }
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
  // The fake engine need only expose the management metadata. Every allowed
  // request here is deliberately stale and must stop before reading a file.
  await world.server.services.db
    .update(tables)
    .set({ uploadedBy: (await admin.me()).user.id, uploadRevision: 1 })
    .where(eq(tables.id, ids.salaries));
  things.push(
    {
      kind: "upload",
      label: "an uploaded table only its sender and administrators can change",
      id: ids.salaries,
      revision: async () => 1,
    },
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
 * The code of an answer's refusal, or null when it answered: an error
 * status's code, or, for a route that streams its answer as a run does, the
 * code of the `error` event its stream ends in with no answer (`result`,
 * `window`) before it.
 */
function refusal(answer: { status: number; body: string }): string | null {
  const body: unknown = JSON.parse(answer.body);
  if (answer.status !== 200) return codeOf(body) ?? `status ${answer.status}`;
  if (typeof body !== "string") return null;
  const events = body
    .trim()
    .split("\n")
    .map((line): unknown => {
      try {
        return JSON.parse(line);
      } catch {
        return undefined;
      }
    });
  const types = events.map((event) =>
    typeof event === "object" && event !== null && "type" in event ? event.type : undefined,
  );
  if (types.at(-1) !== "error" || types.includes("result") || types.includes("window")) {
    return null;
  }
  return codeOf(events.at(-1)) ?? "an error without a code";
}

/** The code of an error body or an `error` event: `{ error: { code } }`. */
function codeOf(value: unknown): string | undefined {
  if (typeof value !== "object" || value === null || !("error" in value)) return undefined;
  const error = value.error;
  if (typeof error !== "object" || error === null || !("code" in error)) return undefined;
  return typeof error.code === "string" ? error.code : undefined;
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

/**
 * Saving a new question can name the one it copies, at the revision its
 * person read (`copyOf`). It is refused for neither, so the walk leaves it
 * out: `sql-question-kept.test.ts` holds that a question they may not see,
 * at any revision, is to them as one that is not there.
 */
const COPIES: RouteContract = questionRoutes.create;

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
    const routes = everyRoute().filter(
      (route) => route.access !== "admin" && route !== COPIES && takesRevision(route),
    );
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
      const orders = sample.sorted ? [undefined, SCREEN_ORDER] : [undefined];
      for (const [thing, sort] of things
        .filter((each) => each.kind === sample.kind)
        .flatMap((each) => orders.map((order) => [each, order] as const))) {
        const current = await thing.revision();
        const label = sort === undefined ? thing.label : `${thing.label}, in the order on screen`;
        const ask = async (client: TestClient, sent: number) => {
          const input = sample.input(thing, sent);
          const body = sort === undefined ? input.body : { ...input.body, sort };
          const answer = await client.call(route, { ...input, body } as RouteInput<RouteContract>);
          return { status: answer.status, body: told(answer.body) };
        };
        const answers = [];
        for (const sent of [current, current + 7]) answers.push(await ask(world.viewer, sent));
        compared++;
        const [now, stale] = answers;
        if (JSON.stringify(now) !== JSON.stringify(stale)) {
          differences.push(
            `${key}, ${label}: ${JSON.stringify(now)} at the current revision, ${JSON.stringify(stale)} at a stale one`,
          );
        }
        const refused = now === undefined ? "no answer" : refusal(now);
        expect({
          key,
          thing: label,
          refused: ACCESS_REFUSALS.includes(refused ?? ""),
        }).toEqual({ key, thing: label, refused: true });
        // Someone who may see it gets past access: a stale revision is refused for
        // being stale, and a route that only reads answers the current one.
        const allowedStale = refusal(await ask(world.admin, current + 7));
        expect({ key, thing: label, stale: allowedStale }).toEqual({
          key,
          thing: label,
          stale: "conflict",
        });
        if (sample.reads) {
          const answer = await ask(world.admin, current);
          // A window route answers with a window of rows read on past the run's.
          const windowed =
            !route.path.endsWith("/window") || /"type\\":\\"window\\"/.test(answer.body);
          expect({ key, thing: label, answered: refusal(answer), windowed }).toEqual({
            key,
            thing: label,
            answered: null,
            windowed: true,
          });
        }
      }
    }
    expect(differences).toEqual([]);
    expect(compared).toBeGreaterThanOrEqual(22);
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
