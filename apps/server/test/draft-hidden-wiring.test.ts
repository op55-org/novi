import {
  type CardWiring,
  call,
  col,
  collectionRoutes,
  type DraftRunCard,
  dashboardRoutes,
  newId,
  type Parameter,
  type ParameterTarget,
  type ParameterValues,
  type Query,
  questionRoutes,
  type RunEvent,
  resultRows,
  runRoutes,
} from "@novi/core";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { dashboardCards, queryExecutions } from "../src/db/schema.ts";
import { buildSampleWorld, rawRunEvents, type SampleWorld } from "./support/sample-world.ts";
import type { TestClient } from "./support/server.ts";

/**
 * A card someone may not see tells them nothing of how it is wired: not
 * through a run of a draft that sends a card under its id, with a query of
 * the person's own or without, under its question's id or another's; and
 * not through a save. Each case runs one guess on two dashboards alike but
 * for the hidden card's stored wiring (on one the guess is its own wire, on
 * the other it is not) and holds that both answer the same, in events and
 * their order, words, status, what is recorded, and what is logged.
 */

let world: SampleWorld;
/** OrdersOnly: `query` on orders alone, `view` on Shared; customers is a table it may not read. */
let who: TestClient;

const filter: Parameter = { id: "p", name: "Filter", slug: "p", type: "text" };

/** A hidden question, and the target of its card's wire on each of the two dashboards. */
interface Hidden {
  questionId: string;
  /** What the guess is: the hidden card's own wire on `own`, not on `other`. */
  guess: ParameterTarget;
  /** The hidden card's wire on `other`. */
  elsewhere: ParameterTarget;
  own: { dashboardId: string; cardId: string };
  other: { dashboardId: string; cardId: string };
}

const hidden: Record<"column" | "tag", Hidden> = {} as Record<"column" | "tag", Hidden>;
/** A question OrdersOnly may see, and a query it may run, both on orders. */
let seenQuestion: string;
let mine: Query;

beforeAll(async () => {
  world = await buildSampleWorld();
  who = world.clients.ordersOnly;
  const admin = world.clients.admin;
  seenQuestion = world.ids.questions.byStatus;
  mine = {
    ...world.table("orders"),
    stages: [{ aggregations: [{ name: "count", expr: call("count", []) }] }],
  };
  const { collections } = await who.ok(collectionRoutes.tree, {});
  const theirs = collections.find((collection) => collection.personalOwnerId !== null)?.id ?? "";

  const byPlan = await admin.ok(questionRoutes.create, {
    body: {
      name: "Customers by plan",
      collectionId: world.ids.shared,
      query: {
        ...world.table("customers"),
        stages: [
          {
            breakouts: [{ name: "plan", expr: col("plan") }],
            aggregations: [{ name: "count", expr: call("count", []) }],
          },
        ],
      },
    },
  });
  const inSql = await admin.ok(questionRoutes.create, {
    body: {
      name: "Customers by plan in SQL",
      collectionId: world.ids.shared,
      query: world.native(
        "SELECT plan, count(*) AS count FROM customers WHERE 1 = 1 [[AND plan = {{plan}}]] [[AND country = {{country}}]] GROUP BY plan",
        [
          { name: "plan", kind: "value", type: "text", displayName: "Plan" },
          { name: "country", kind: "value", type: "text", displayName: "Country" },
        ],
      ),
    },
  });

  /** A dashboard in OrdersOnly's own items, its one card the hidden question wired to `target`. */
  const dashboardOf = async (questionId: string, target: ParameterTarget) => {
    const made = await admin.ok(dashboardRoutes.create, {
      body: { name: `Hidden ${newId().slice(-6)}`, collectionId: theirs },
    });
    const cardId = newId();
    await admin.ok(dashboardRoutes.save, {
      params: { id: made.id },
      body: {
        revision: made.revision,
        name: made.name,
        description: null,
        parameters: [filter],
        tabs: [],
        cards: [
          {
            id: cardId,
            tabId: null,
            kind: "question",
            questionId,
            x: 0,
            y: 0,
            w: 8,
            h: 4,
            wiring: [{ parameterId: filter.id, target }],
          },
        ],
      },
    });
    return { dashboardId: made.id, cardId };
  };
  const column = (name: string): ParameterTarget => ({
    type: "column",
    stage: 0,
    column: col(name),
  });
  const tag = (name: string): ParameterTarget => ({ type: "tag", name });
  for (const [kind, questionId, guess, elsewhere] of [
    ["column", byPlan.id, column("email"), column("name")],
    ["tag", inSql.id, tag("plan"), tag("country")],
  ] as const) {
    hidden[kind] = {
      questionId,
      guess,
      elsewhere,
      own: await dashboardOf(questionId, guess),
      other: await dashboardOf(questionId, elsewhere),
    };
  }
}, 120_000);
afterAll(() => world?.stop());

/** Everything one draft run answers and leaves, with what differs by place alone named alike. */
async function answerOf(
  on: { dashboardId: string; cardId: string },
  card: Omit<DraftRunCard, "id">,
  values: ParameterValues,
) {
  const recordedBefore = await recorded(on.dashboardId);
  const loggedBefore = world.server.logs.lines.length;
  const events = await rawRunEvents(who, runRoutes.dashboard, {
    params: { id: on.dashboardId },
    body: {
      cardIds: [on.cardId],
      parameters: values,
      draft: { parameters: [filter], cards: [{ ...card, id: on.cardId }] },
    },
  });
  const named = (text: string) =>
    text.replaceAll(on.dashboardId, "<dashboard>").replaceAll(on.cardId, "<card>");
  return {
    // The stream answered (rawRunEvents holds that it did with 200, as a stream).
    events: events
      .filter((event) => event.type !== "heartbeat")
      .map((event) => {
        const key = "key" in event && event.key !== undefined ? named(event.key) : undefined;
        if (event.type === "error") return { type: event.type, key, error: event.error };
        if (event.type === "result") {
          return { type: event.type, key, rows: resultRows(event.result) };
        }
        return { type: event.type, key };
      }),
    recorded: (await recorded(on.dashboardId)).slice(recordedBefore.length),
    logged: world.server.logs.lines.slice(loggedBefore).map((line) => {
      const { time: _time, ms: _ms, durationMs: _durationMs, requestId: _id, ...rest } = line;
      return JSON.parse(named(JSON.stringify(rest)));
    }),
  };
}

/** The runs recorded for a dashboard, oldest first: what asked, which question, how it ended. */
async function recorded(dashboardId: string) {
  const rows = await world.server.services.db
    .select({
      startedAt: queryExecutions.startedAt,
      context: queryExecutions.context,
      questionId: queryExecutions.questionId,
      errorCode: queryExecutions.errorCode,
      rowCount: queryExecutions.rowCount,
    })
    .from(queryExecutions)
    .where(eq(queryExecutions.dashboardId, dashboardId));
  return rows
    .sort((a, b) => a.startedAt.getTime() - b.startedAt.getTime())
    .map(({ startedAt: _startedAt, ...rest }) => rest);
}

describe("a draft's card under the id of a card the person may not see", () => {
  const cases: [string, "column" | "tag", "query" | "none", "hidden" | "seen" | "none", boolean][] =
    [];
  for (const target of ["column", "tag"] as const) {
    for (const query of ["query", "none"] as const) {
      for (const question of ["hidden", "seen", "none"] as const) {
        for (const value of [false, true]) {
          const words = [
            `a ${target} target`,
            query === "query" ? "with a query of its own" : "without a query",
            {
              hidden: "under the hidden question's id",
              seen: "under a question it sees",
              none: "under a question that does not exist",
            }[question],
            value ? "with a value" : "without a value",
          ];
          cases.push([words.join(", "), target, query, question, value]);
        }
      }
    }
  }

  it.each(cases)(
    "%s: answers alike whether the guess is the hidden card's own wire or not",
    async (_, target, query, question, value) => {
      const { questionId, guess, own, other } = hidden[target];
      const card: Omit<DraftRunCard, "id"> = {
        questionId: { hidden: questionId, seen: seenQuestion, none: newId() }[question],
        ...(query === "query" ? { query: mine } : {}),
        wiring: [{ parameterId: filter.id, target: guess }],
      };
      const values: ParameterValues = value ? { p: "x" } : {};
      const onOwn = await answerOf(own, card, values);
      const onOther = await answerOf(other, card, values);
      expect(onOwn).toEqual(onOther);
      // No guess here fits what the card runs: it is refused on both, never run on its own.
      expect(onOwn.events.some((event) => event.type === "result")).toBe(false);
    },
  );
});

describe("a save by someone who may not see a card's question", () => {
  it.each(["column", "tag"] as const)(
    "a %s target: saved alike whatever it guesses, and the card's wiring is left as it was",
    async (target) => {
      const { questionId, guess, elsewhere, own, other } = hidden[target];
      const save = async (on: { dashboardId: string; cardId: string }) => {
        const read = await who.ok(dashboardRoutes.get, { params: { id: on.dashboardId } });
        const result = await who.call(dashboardRoutes.save, {
          params: { id: on.dashboardId },
          body: {
            revision: read.revision,
            name: read.name,
            description: null,
            parameters: [filter],
            tabs: [],
            cards: [
              {
                id: on.cardId,
                tabId: null,
                kind: "question",
                questionId,
                x: 0,
                y: 0,
                w: 8,
                h: 4,
                wiring: [{ parameterId: filter.id, target: guess }],
              },
            ],
          },
        });
        const [stored] = await world.server.services.db
          .select({ wiring: dashboardCards.wiring })
          .from(dashboardCards)
          .where(eq(dashboardCards.id, on.cardId));
        return { status: result.status, stored: stored?.wiring };
      };
      const wired = (to: ParameterTarget): CardWiring[] => [{ parameterId: filter.id, target: to }];
      expect(await save(own)).toEqual({ status: 200, stored: wired(guess) });
      expect(await save(other)).toEqual({ status: 200, stored: wired(elsewhere) });
    },
  );

  it.each(["column", "tag"] as const)(
    "a %s target: a filter changed in what it asks is saved alike, and the card it may not see keeps no wire to it",
    async (target) => {
      const { questionId, own, other } = hidden[target];
      const save = async (on: { dashboardId: string; cardId: string }, parameter: Parameter) => {
        const read = await who.ok(dashboardRoutes.get, { params: { id: on.dashboardId } });
        const result = await who.call(dashboardRoutes.save, {
          params: { id: on.dashboardId },
          body: {
            revision: read.revision,
            name: read.name,
            description: null,
            parameters: [parameter],
            tabs: [],
            cards: [
              {
                id: on.cardId,
                tabId: null,
                kind: "question",
                questionId,
                x: 0,
                y: 0,
                w: 8,
                h: 4,
                wiring: [],
              },
            ],
          },
        });
        const [stored] = await world.server.services.db
          .select({ wiring: dashboardCards.wiring })
          .from(dashboardCards)
          .where(eq(dashboardCards.id, on.cardId));
        return { status: result.status, wires: stored?.wiring.length };
      };
      // Renamed, the filter asks what it asked: the wire it may not see is kept on both.
      const renamed = { ...filter, name: "Filter again" };
      expect(await save(own, renamed)).toEqual({ status: 200, wires: 1 });
      expect(await save(other, renamed)).toEqual({ status: 200, wires: 1 });
      // Asking "starts with", its wires would be made anew, by someone who may not see the card.
      const searching: Parameter = { ...renamed, operator: "starts-with" };
      expect(await save(own, searching)).toEqual({ status: 200, wires: 0 });
      expect(await save(other, searching)).toEqual({ status: 200, wires: 0 });
    },
  );
});
