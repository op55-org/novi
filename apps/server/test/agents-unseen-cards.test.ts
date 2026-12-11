import type { Client } from "@modelcontextprotocol/client";
import {
  AUTO_VISUALIZATION,
  type CardInput,
  call,
  col,
  collectionRoutes,
  dashboardRoutes,
  newId,
  type Parameter,
  type Query,
  questionRoutes,
} from "@novi/core";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { dashboardCards, questions } from "../src/db/schema.ts";
import { connect, makeToken, structured, turnOnAgents } from "./support/agents.ts";
import { buildSampleWorld, type SampleWorld } from "./support/sample-world.ts";

/**
 * An agent changes only what it may see: a card whose question its token
 * may not read keeps everything but its place, whatever the agent sends
 * under its id, so the card shows the same to everyone and a question of
 * the dashboard's own it shows does not go to the trash.
 *
 * | Under a hidden card's id, the agent sends | Answer |
 * | --- | --- |
 * | a heading, a text card | refused; the card as it was |
 * | another question | saved; the card keeps its question, as a person's save keeps it |
 * | the same question with wiring | saved; the card keeps its own wiring |
 * | the card moved | saved; the card moved, the rest as it was |
 * | nothing (the card gone) | refused; the card as it was |
 *
 * Each with the hidden question a collection's and the dashboard's own.
 */

let world: SampleWorld;
let agent: Client;
/** OrdersOnly's own items, where each case's dashboard is. */
let theirs: string;
/** A question of a collection that OrdersOnly may not read: it is on customers. */
let collectionQuestion: string;
/** Each case's dashboard, made afresh so that a case that fails leaves the next as it should be. */
let dashboardId: string;
/** The hidden cards, by whose their question is. */
const hidden = { collection: "", own: "" };
let ownQuestionId: string;
let seenCard: string;
const filter: Parameter = { id: "p", name: "Plan", slug: "plan", type: "text" };

const byPlan = (): Query => ({
  ...world.table("customers"),
  stages: [
    {
      breakouts: [{ name: "plan", expr: col("plan") }],
      aggregations: [{ name: "count", expr: call("count", []) }],
    },
  ],
});

beforeAll(async () => {
  world = await buildSampleWorld();
  const admin = world.clients.admin;
  const who = world.clients.ordersOnly;
  await turnOnAgents(admin);
  agent = await connect(
    world.server,
    (await makeToken(who, ["drafts:write", "content:publish"])).secret,
  );
  const { collections } = await who.ok(collectionRoutes.tree, {});
  theirs = collections.find((collection) => collection.personalOwnerId !== null)?.id ?? "";
  collectionQuestion = (
    await admin.ok(questionRoutes.create, {
      body: { name: "Customers by plan", collectionId: world.ids.shared, query: byPlan() },
    })
  ).id;
}, 120_000);

afterAll(async () => {
  await agent?.close();
  await world?.stop();
});

/** Every card of the dashboard as stored, by id. */
async function stored() {
  const rows = await world.server.services.db
    .select()
    .from(dashboardCards)
    .where(eq(dashboardCards.dashboardId, dashboardId));
  return new Map(rows.map((row) => [row.id, row]));
}

let before: Awaited<ReturnType<typeof stored>>;
beforeEach(async () => {
  const admin = world.clients.admin;
  const made = await admin.ok(dashboardRoutes.create, {
    body: { name: "Mixed", collectionId: theirs },
  });
  dashboardId = made.id;
  seenCard = newId();
  hidden.collection = newId();
  hidden.own = newId();
  ownQuestionId = newId();
  await admin.ok(dashboardRoutes.save, {
    params: { id: dashboardId },
    body: {
      revision: made.revision,
      name: made.name,
      description: null,
      parameters: [filter],
      tabs: [],
      cards: [
        card(seenCard, world.ids.questions.byStatus, 0),
        {
          ...card(hidden.collection, collectionQuestion, 4),
          wiring: [{ parameterId: "p", target: { type: "column", stage: 0, column: col("plan") } }],
        },
        card(hidden.own, ownQuestionId, 8),
      ],
      questions: [
        {
          id: ownQuestionId,
          name: "Plans, the dashboard's own",
          description: null,
          query: byPlan(),
          visualization: AUTO_VISUALIZATION,
        },
      ],
    },
  });
  before = await stored();
});

/** A question card at row `y`. */
function card(id: string, questionId: string, y: number): Extract<CardInput, { kind: "question" }> {
  return { id, tabId: null, kind: "question", questionId, x: 0, y, w: 8, h: 4, wiring: [] };
}

/** Has the agent draft the dashboard with `cards` and publish it; answers how it ended. */
async function publish(cards: CardInput[]) {
  const revision = (
    await world.clients.admin.ok(dashboardRoutes.get, { params: { id: dashboardId } })
  ).revision;
  const drafted = await agent.callTool({
    name: "draft_dashboard",
    arguments: {
      name: "Mixed",
      filters: [filter],
      cards,
      replaces: { dashboardId, revision },
    },
  });
  if (drafted.isError)
    throw new Error(`draft_dashboard refused: ${JSON.stringify(drafted.content)}`);
  const draftId = (structured(drafted) as { draft: { id: string } }).draft.id;
  const published = await agent.callTool({
    name: "publish_draft",
    arguments: { draftId, revision, change: "A change." },
  });
  const answer = structured(published) as { error?: { code: string }; data?: { reason?: string } };
  return published.isError
    ? { refused: answer.error?.code, reason: answer.data?.reason ?? "" }
    : { refused: null, reason: "" };
}

/** The cards as the agent reads them: its own, and the two it may not see as stored. */
function asRead(): Map<string, CardInput> {
  return new Map([
    [seenCard, card(seenCard, world.ids.questions.byStatus, 0)],
    [hidden.collection, card(hidden.collection, collectionQuestion, 4)],
    [hidden.own, card(hidden.own, ownQuestionId, 8)],
  ]);
}

const REASON = "changes or takes off a card whose question its token may not read";

describe.each(["collection", "own"] as const)(
  "under the id of a card whose question (the %s) the agent may not read",
  (whose) => {
    const id = () => hidden[whose];
    const sent = (change: (card: CardInput) => CardInput | null): CardInput[] =>
      [...asRead().values()].flatMap((each) => {
        if (each.id !== id()) return [each];
        const changed = change(each);
        return changed === null ? [] : [changed];
      });
    const place = { tabId: null, x: 0, w: 8, h: 4 };

    it.each([
      [
        "a heading",
        (each: CardInput): CardInput => ({
          ...place,
          id: each.id,
          y: each.y,
          kind: "heading",
          text: "Gone",
        }),
      ],
      [
        "a text card",
        (each: CardInput): CardInput => ({
          ...place,
          id: each.id,
          y: each.y,
          kind: "text",
          text: "Gone",
        }),
      ],
      ["nothing", () => null],
    ])("%s: refused, and the card is as it was", async (_, change) => {
      expect(await publish(sent(change))).toEqual({
        refused: "forbidden",
        reason: expect.stringContaining(REASON),
      });
      expect(await stored()).toEqual(before);
      const [own] = await world.server.services.db
        .select({ archivedAt: questions.archivedAt })
        .from(questions)
        .where(eq(questions.id, ownQuestionId));
      expect(own?.archivedAt).toBeNull();
    });

    it("another question: saved, and the card keeps its own", async () => {
      expect(
        await publish(
          sent((each) => ({ ...each, questionId: world.ids.questions.byStatus }) as CardInput),
        ),
      ).toEqual({ refused: null, reason: "" });
      expect((await stored()).get(id())).toEqual(before.get(id()));
    });

    it("the same question with wiring: saved, and the card keeps its own wiring", async () => {
      expect(
        await publish(
          sent(
            (each) =>
              ({
                ...each,
                wiring: [
                  {
                    parameterId: "p",
                    target: { type: "column", stage: 0, column: col("country") },
                  },
                ],
              }) as CardInput,
          ),
        ),
      ).toEqual({ refused: null, reason: "" });
      expect((await stored()).get(id())).toEqual(before.get(id()));
    });

    it("the card moved: saved, moved, and the rest as it was", async () => {
      expect(await publish(sent((each) => ({ ...each, x: 8, w: 6 })))).toEqual({
        refused: null,
        reason: "",
      });
      expect((await stored()).get(id())).toEqual({ ...before.get(id()), x: 8, w: 6 });
    });
  },
);
