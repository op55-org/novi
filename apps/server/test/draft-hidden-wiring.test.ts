import type { Client } from "@modelcontextprotocol/client";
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
  resultRows,
  runRoutes,
} from "@novi/core";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { authorizeWire } from "../src/access/query-access.ts";
import {
  auditEvents,
  dashboardCards,
  dashboards,
  dashboardTabs,
  queryExecutions,
  questions,
  revisions,
} from "../src/db/schema.ts";
import { connect, makeToken, structured, turnOnAgents } from "./support/agents.ts";
import { buildSampleWorld, rawRunEvents, type SampleWorld } from "./support/sample-world.ts";
import type { TestClient } from "./support/server.ts";

// Counted, not changed: a refusal that judges nothing does no work that depends on how a card is wired.
vi.mock("../src/access/query-access.ts", async (importOriginal) => {
  const module = await importOriginal<typeof import("../src/access/query-access.ts")>();
  return { ...module, authorizeWire: vi.fn(module.authorizeWire) };
});
const judged = vi.mocked(authorizeWire);

/**
 * A card someone may not see tells them nothing of how it is wired: not
 * through a run of a draft that sends a card under its id, with a query of
 * the person's own or without, under its question's id or another's; and
 * not through a save. Each case runs one guess on two dashboards alike but
 * for the hidden card's stored wiring (on one the guess is its own wire, on
 * the other it is not) and holds that both answer the same, in events and
 * their order, words, status, what is recorded, and what is logged.
 *
 * Nor does a stored filter: someone who may not see every card may not
 * change what one asks or remove one, in a save, a draft's run, or an
 * agent's draft, and is refused alike whether the card they may not see is
 * wired to it or not (a third dashboard, `unwired`), judging nothing; its
 * name, address, need of a value, and default stay theirs to change.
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
  /** The same hidden card wired to nothing. */
  unwired: { dashboardId: string; cardId: string };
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
  const dashboardOf = async (questionId: string, target: ParameterTarget | null) => {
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
            wiring: target === null ? [] : [{ parameterId: filter.id, target }],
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
      unwired: await dashboardOf(questionId, null),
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
});

describe("a stored filter, by someone who may not see every card", () => {
  const REFUSED =
    "This dashboard has cards you do not have access to, and this filter may apply to them. Ask someone who can see every card to change or remove it; you can add a filter of your own.";
  /** What the filter becomes: null takes it off. */
  const changes: [string, Parameter | null][] = [
    ["asking “starts with”", { ...filter, operator: "starts-with" }],
    ["taking several values", { ...filter, multiple: true }],
    ["listing its columns' values", { ...filter, values: { source: "targets" } }],
    ["as a number", { ...filter, type: "number" }],
    ["taken off", null],
  ];
  /** What stays theirs: the filter asks what it asked. */
  const kept: [string, Parameter][] = [
    ["renamed", { ...filter, name: "Filter again" }],
    ["at another address", { ...filter, slug: "p-again" }],
    ["needing a value, with a default", { ...filter, required: true, default: "Pro" }],
    // A list of its own asks a column for nothing, as a free-form input does not.
    [
      "listing values of its own",
      { ...filter, values: { source: "list", options: [{ value: "Pro" }] } },
    ],
  ];

  /** The cards as OrdersOnly reads them, sent back as they are. */
  const document = async (
    on: { dashboardId: string },
    parameters: Parameter[],
    reader: TestClient = who,
  ) => {
    const read = await reader.ok(dashboardRoutes.get, { params: { id: on.dashboardId } });
    return {
      revision: read.revision,
      name: read.name,
      description: null,
      parameters,
      tabs: [],
      cards: read.cards.map((card) => ({
        id: card.id,
        tabId: card.tabId,
        kind: "question" as const,
        questionId: card.kind === "question" ? card.questionId : "",
        x: card.x,
        y: card.y,
        w: card.w,
        h: card.h,
        wiring: [],
      })),
    };
  };
  /** The whole stored dashboard, revision history and both kinds of Activity record. */
  const stored = async ({ dashboardId: id }: { dashboardId: string }) => {
    const db = world.server.services.db;
    return {
      dashboard: await db.select().from(dashboards).where(eq(dashboards.id, id)),
      tabs: await db
        .select()
        .from(dashboardTabs)
        .where(eq(dashboardTabs.dashboardId, id))
        .orderBy(dashboardTabs.id),
      cards: await db
        .select()
        .from(dashboardCards)
        .where(eq(dashboardCards.dashboardId, id))
        .orderBy(dashboardCards.id),
      questions: await db
        .select()
        .from(questions)
        .where(eq(questions.dashboardId, id))
        .orderBy(questions.id),
      revisions: await db
        .select()
        .from(revisions)
        .where(eq(revisions.entityId, id))
        .orderBy(revisions.id),
      events: await db
        .select()
        .from(auditEvents)
        .where(eq(auditEvents.entityId, id))
        .orderBy(auditEvents.id),
      executions: await db
        .select()
        .from(queryExecutions)
        .where(eq(queryExecutions.dashboardId, id))
        .orderBy(queryExecutions.id),
    };
  };
  /** A save's answer and what it left, the dashboard's own ids named alike. */
  const saved = async (on: { dashboardId: string; cardId: string }, parameters: Parameter[]) => {
    const before = await stored(on);
    judged.mockClear();
    const result = await who.call(dashboardRoutes.save, {
      params: { id: on.dashboardId },
      body: await document(on, parameters),
    });
    expect(await stored(on)).toEqual(before);
    return {
      status: result.status,
      error: result.status === 200 ? null : result.body,
      judged: judged.mock.calls.length,
    };
  };
  /** A draft run's answer, with the filter as the draft has it, the card sent without wiring. */
  const ran = async (on: { dashboardId: string; cardId: string }, parameters: Parameter[]) => {
    const before = await stored(on);
    judged.mockClear();
    const events = await rawRunEvents(who, runRoutes.dashboard, {
      params: { id: on.dashboardId },
      body: {
        cardIds: [on.cardId],
        draft: {
          parameters,
          cards: [{ id: on.cardId, questionId: hidden.column.questionId, wiring: [] }],
        },
      },
    });
    expect(await stored(on)).toEqual(before);
    return {
      events: events
        .filter((event) => event.type !== "heartbeat")
        .map((event) => (event.type === "error" ? { error: event.error } : { type: event.type })),
      judged: judged.mock.calls.length,
    };
  };

  const table = (["column", "tag"] as const).flatMap((target) =>
    changes.map(([name, changed]) => [target, name, changed] as const),
  );

  it.each(table)(
    "a %s target, the filter %s: the save and the draft's run refuse it alike, wired or not",
    async (target, _, changed) => {
      const { own, unwired } = hidden[target];
      const parameters = changed === null ? [] : [changed];
      const refusal = {
        status: 403,
        error: { error: { code: "forbidden", message: REFUSED, details: { parameterId: "p" } } },
        judged: 0,
      };
      expect(await saved(own, parameters)).toEqual(refusal);
      expect(await saved(unwired, parameters)).toEqual(refusal);
      const onOwn = await ran(own, parameters);
      expect(onOwn).toEqual(await ran(unwired, parameters));
      expect(onOwn.judged).toBe(0);
      expect(onOwn.events[0]).toEqual({
        error: { code: "forbidden", message: REFUSED, details: { parameterId: "p" } },
      });
    },
  );

  it.each(
    (["column", "tag"] as const).flatMap((target) =>
      kept.map(([name, changed]) => [target, name, changed] as const),
    ),
  )(
    "a %s target, the filter %s: saved, and the card it may not see keeps its wiring whole",
    async (target, _, changed) => {
      const { guess, own, unwired } = hidden[target];
      for (const [on, wiring] of [
        [own, [{ parameterId: filter.id, target: guess }]],
        [unwired, []],
      ] as const) {
        const result = await who.call(dashboardRoutes.save, {
          params: { id: on.dashboardId },
          body: await document(on, [changed]),
        });
        expect(result.status).toBe(200);
        expect((await stored(on)).cards[0]?.wiring).toEqual(wiring);
        // Back as it was, for the next case.
        await who.ok(dashboardRoutes.save, {
          params: { id: on.dashboardId },
          body: await document(on, [filter]),
        });
      }
    },
  );

  it("lets them add a filter of their own beside it", async () => {
    const { guess, own } = hidden.column;
    const theirs: Parameter = { id: "q", name: "Theirs", slug: "q", type: "text" };
    const result = await who.call(dashboardRoutes.save, {
      params: { id: own.dashboardId },
      body: await document(own, [filter, theirs]),
    });
    expect(result.status).toBe(200);
    expect(await stored(own)).toMatchObject({
      dashboard: [{ parameters: [filter, theirs] }],
      cards: [{ wiring: [{ parameterId: filter.id, target: guess }] }],
    });
    // Once stored, it is a stored filter like any other: a card they may not see may be wired to it since.
    expect(
      (
        await who.call(dashboardRoutes.save, {
          params: { id: own.dashboardId },
          body: await document(own, [filter]),
        })
      ).status,
    ).toBe(403);
    // Someone who sees every card takes it off; the hidden card keeps the wire it had.
    const admin = world.clients.admin;
    const read = await admin.ok(dashboardRoutes.get, { params: { id: own.dashboardId } });
    await admin.ok(dashboardRoutes.save, {
      params: { id: own.dashboardId },
      body: {
        ...(await document(own, [filter], admin)),
        cards: read.cards.map((card) => ({
          id: card.id,
          tabId: card.tabId,
          kind: "question" as const,
          questionId: card.kind === "question" ? card.questionId : "",
          x: card.x,
          y: card.y,
          w: card.w,
          h: card.h,
          wiring: card.kind === "question" ? card.wiring : [],
        })),
      },
    });
    expect((await stored(own)).cards[0]?.wiring).toEqual([
      { parameterId: filter.id, target: guess },
    ]);
  });

  it("refuses an agent's draft of it by the same rule, wired or not", async () => {
    await turnOnAgents(world.clients.admin);
    const agent: Client = await connect(
      world.server,
      (await makeToken(who, ["drafts:write", "content:publish"])).secret,
    );
    try {
      const drafted = async (on: { dashboardId: string; cardId: string }) => {
        const read = await who.ok(dashboardRoutes.get, { params: { id: on.dashboardId } });
        const result = await agent.callTool({
          name: "draft_dashboard",
          arguments: {
            replaces: { dashboardId: on.dashboardId, revision: read.revision },
            name: read.name,
            filters: [{ ...filter, operator: "starts-with" }],
            cards: (await document(on, [])).cards,
          },
        });
        return { refused: result.isError, answer: structured(result) };
      };
      const onOwn = await drafted(hidden.column.own);
      expect(onOwn).toEqual(await drafted(hidden.column.unwired));
      expect(onOwn.refused).toBe(true);
      expect(JSON.stringify(onOwn.answer)).toContain("you can add a filter of your own");
    } finally {
      await agent.close();
    }
  });
});
