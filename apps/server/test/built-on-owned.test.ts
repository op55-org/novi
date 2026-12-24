import type { Client } from "@modelcontextprotocol/client";
import {
  call,
  col,
  type Dashboard,
  dashboardRoutes,
  type ErrorBody,
  newId,
  type Query,
  questionRoutes,
  type RunEvent,
  runRoutes,
  type StructuredQuery,
} from "@novi/core";
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { questions } from "../src/db/schema.ts";
import { connect, makeToken, structured, turnOnAgents } from "./support/agents.ts";
import { addOwnedQuestion, documentOf } from "./support/dashboards.ts";
import { runEvents } from "./support/sample-world.ts";
import type { CallResult, TestClient } from "./support/server.ts";
import { buildWorld, type World } from "./support/world.ts";

/**
 * A question that belongs to a dashboard is built on only by that
 * dashboard's own questions. Anywhere else nobody on the dashboard could
 * see the tie: taking its card off would break something out of sight, and
 * what is out of sight would keep it from being deleted.
 */

type Who = "admin" | "analyst" | "seller";
/** What a question is built on: one in a collection, or a dashboard's own, open to all or not. */
type On = "a saved question" | "a dashboard's" | "a closed dashboard's";
type Answer = "saved" | "refused" | "not there";

let world: World;
let agents: Record<"analyst", Client>;
/** The dashboard whose question is built on, and one beside it. */
let board: Dashboard;
let beside: Dashboard;
let on: Record<On, string>;
/** Where each of them may save a question. */
let place: Record<Who, string>;

beforeAll(async () => {
  world = await buildWorld({ rows: true });
  const { admin, analyst, ids } = world;
  await turnOnAgents(admin, { results: "rows" });
  const token = await makeToken(analyst, ["content:read", "data:read", "drafts:write"]);
  agents = { analyst: await connect(world.server, token.secret) };
  place = { admin: ids.shared, analyst: ids.shared, seller: ids.salesTeam };
  const make = async (name: string, collectionId: string) =>
    admin.ok(dashboardRoutes.create, { body: { name, collectionId } });
  const query = world.table("orders");
  const own = async (dashboard: Dashboard, name: string) =>
    addOwnedQuestion(admin, dashboard.id, { name, query });
  const open = await own(await make("Shop", ids.shared), "Own orders");
  board = open.dashboard;
  // Finance is closed to the seller.
  const closed = await own(await make("Money", ids.finance), "Closed orders");
  beside = await make("Beside it", ids.shared);
  on = {
    "a saved question": ids.ordersQuestion,
    "a dashboard's": open.id,
    "a closed dashboard's": closed.id,
  };
});
afterAll(async () => {
  await agents?.analyst.close();
  await world?.server.stop();
});

const builtOn = (questionId: string): StructuredQuery => ({
  ...world.table("orders"),
  source: { type: "question", questionId },
  stages: [{ fields: [col("region")] }],
});

const joined = (questionId: string): StructuredQuery => ({
  ...world.table("orders"),
  stages: [
    {
      joins: [
        {
          alias: "o",
          source: { type: "question", questionId },
          strategy: "left",
          on: call("=", [col("id"), col("id", { join: "o" })]),
        },
      ],
      fields: [col("region")],
    },
  ],
});

/** A dashboard's document with one more question of its own, on a card. */
const withOwn = (dashboard: Dashboard, query: Query) => {
  const document = documentOf(dashboard);
  const id = newId();
  const box = { id: newId(), tabId: null, x: 0, y: 40, w: 6, h: 4 };
  return {
    ...document,
    cards: [...document.cards, { ...box, kind: "question" as const, questionId: id }],
    questions: [
      ...(document.questions ?? []),
      {
        id,
        name: "Narrowed",
        description: null,
        query,
        visualization: { type: "auto", settings: {} },
      },
    ],
  };
};

/** The dashboard as it is now, with one more question of its own, saved. */
const saveOn = async (client: TestClient, id: string, query: Query) => {
  const read = await client.ok(dashboardRoutes.get, { params: { id } });
  return client.call(dashboardRoutes.save, { params: { id }, body: withOwn(read, query) });
};

type Attempt = (client: TestClient, who: Who, on: string) => Promise<CallResult>;

const create =
  (query: (on: string) => Query): Attempt =>
  (client, who, id) =>
    client.call(questionRoutes.create, {
      body: { name: "Narrowed", collectionId: place[who], query: query(id) },
    });

const change: Attempt = async (client, who, id) => {
  const made = await client.ok(questionRoutes.create, {
    body: { name: "Changed", collectionId: place[who], query: world.table("orders") },
  });
  return client.call(questionRoutes.update, {
    params: { id: made.id },
    body: { revision: made.revision, query: builtOn(id) },
  });
};

const firstSave: Attempt = (client, who, id) => {
  const { revision: _none, ...document } = withOwn({ ...beside, cards: [] }, builtOn(id));
  return client.call(dashboardRoutes.create, {
    body: { ...document, name: "New", collectionId: place[who] },
  });
};

/** What an agent's tool answers, as a route would have: the words are the reason in its data. */
const drafted =
  (name: string, input: (id: string) => Record<string, unknown>): Attempt =>
  async (_client, _who, id) => {
    const answer = await agents.analyst.callTool({ name, arguments: input(id) });
    const headers = new Headers();
    if (!answer.isError) return { status: 200, body: structured(answer), headers };
    const { error, data } = structured(answer) as {
      error: { code: string };
      data?: { reason?: string };
    };
    return { status: 400, body: { error: { ...error, message: data?.reason } }, headers };
  };

const draftDashboard = (id: string) => {
  const { cards, questions: own } = withOwn({ ...beside, cards: [] }, builtOn(id));
  return { name: "Drafted", cards, questions: own };
};

const WORDS = (name: string) =>
  `“${name}” belongs to a dashboard, and only that dashboard's own questions can be built on it. Build on a question saved in a collection instead.`;
const NOT_THERE = "A saved question this reads does not exist, or you do not have access to it.";
const NAMES: Partial<Record<On, string>> = {
  "a dashboard's": "Own orders",
  "a closed dashboard's": "Closed orders",
};

describe("a question that belongs to a dashboard", () => {
  const rows: [who: Who, saves: string, attempt: Attempt, on: On, answer: Answer][] = [
    ["analyst", "a new question", create(builtOn), "a dashboard's", "refused"],
    ["analyst", "a new question that joins it", create(joined), "a dashboard's", "refused"],
    ["analyst", "a change of a question", change, "a dashboard's", "refused"],
    ["analyst", "a new dashboard's own", firstSave, "a dashboard's", "refused"],
    [
      "analyst",
      "another dashboard's own",
      (client, _who, id) => saveOn(client, beside.id, builtOn(id)),
      "a dashboard's",
      "refused",
    ],
    [
      "analyst",
      "an agent's draft of a question",
      drafted("draft_question", (id) => ({ name: "Drafted", query: builtOn(id) })),
      "a dashboard's",
      "refused",
    ],
    [
      "analyst",
      "an agent's draft of a dashboard",
      drafted("draft_dashboard", draftDashboard),
      "a dashboard's",
      "refused",
    ],
    ["admin", "a new question", create(builtOn), "a dashboard's", "refused"],
    ["seller", "a new question", create(builtOn), "a dashboard's", "refused"],
    // Who may see the closed one is told the same of it; who may not, nothing.
    ["analyst", "a new question", create(builtOn), "a closed dashboard's", "refused"],
    ["seller", "a new question", create(builtOn), "a closed dashboard's", "not there"],
    ["seller", "a change of a question", change, "a closed dashboard's", "not there"],
    // The dashboard's own, and what is built on a question in a collection, wherever it is.
    [
      "analyst",
      "the dashboard's own",
      (client, _who, id) => saveOn(client, board.id, builtOn(id)),
      "a dashboard's",
      "saved",
    ],
    ["analyst", "a new question", create(builtOn), "a saved question", "saved"],
    ["analyst", "a new dashboard's own", firstSave, "a saved question", "saved"],
    [
      "analyst",
      "an agent's draft of a question",
      drafted("draft_question", (id) => ({ name: "Drafted", query: builtOn(id) })),
      "a saved question",
      "saved",
    ],
  ];

  it.each(rows)("%s saves %s", async (who, _saves, attempt, what, answer) => {
    const { status, body } = await attempt(world[who], who, on[what]);
    if (answer === "saved") {
      expect({ status, body }).toMatchObject({ status: 200 });
      return;
    }
    const { error } = body as ErrorBody;
    expect(error).toMatchObject(
      answer === "refused"
        ? { code: "invalid-request", message: WORDS(NAMES[what] ?? "") }
        : { code: "not-found", message: NOT_THERE },
    );
  });

  it("is told of as one that does not exist to who may not see the dashboard", async () => {
    const { seller } = world;
    const closed = await create(builtOn)(seller, "seller", on["a closed dashboard's"]);
    const none = await create(builtOn)(seller, "seller", newId());
    expect({ status: closed.status, body: closed.body }).toEqual({
      status: none.status,
      body: none.body,
    });
  });

  const answered = (events: RunEvent[]) => events.some((event) => event.type === "result");

  it("runs under a query nobody saves", async () => {
    const query = builtOn(on["a dashboard's"]);
    for (const who of ["analyst", "seller"] as const) {
      expect(answered(await runEvents(world[who], runRoutes.adHoc, { body: { query } }))).toBe(
        true,
      );
    }
  });

  /**
   * Has a stored question, and every version of it, read the dashboard's
   * question in place of the saved one, as no save would write it.
   */
  const tie = async (id: string) => {
    const { db } = world.server.services;
    const [from, to] = [on["a saved question"], on["a dashboard's"]];
    await db.execute(sql`update questions set query = replace(query::text, ${from}, ${to})::jsonb,
      built_on = array[${to}::uuid] where id = ${id}::uuid`);
    await db.execute(sql`update revisions set snapshot = replace(snapshot::text, ${from}, ${to})::jsonb
      where entity_id = ${id}::uuid`);
  };

  it("is read by a stored one as it is, and no restore brings that back", async () => {
    const { analyst } = world;
    const { id, revision } = await analyst.ok(questionRoutes.create, {
      body: {
        name: "Tied",
        collectionId: place.analyst,
        query: builtOn(on["a saved question"]),
      },
    });
    await tie(id);
    const params = { id };
    const run = async () =>
      answered(await runEvents(analyst, runRoutes.question, { params, body: {} }));
    expect(await run()).toBe(true);
    // Its name is changed, and a version that reads what it reads now is restored, as any other's.
    const renamed = await analyst.ok(questionRoutes.update, {
      params,
      body: { revision, name: "Tied still" },
    });
    const back = await analyst.ok(questionRoutes.restoreVersion, {
      params,
      body: { revision: renamed.revision, version: 1 },
    });
    expect(back.name).toBe("Tied");
    expect(await run()).toBe(true);

    const changed = await analyst.ok(questionRoutes.update, {
      params,
      body: { revision: back.revision, query: world.table("orders") },
    });
    const refused = await analyst.fails(
      questionRoutes.restoreVersion,
      { params, body: { revision: changed.revision, version: 1 } },
      "invalid-request",
    );
    expect(refused.message).toBe(WORDS("Own orders"));
    const [row] = await world.server.services.db
      .select({ builtOn: questions.builtOn })
      .from(questions)
      .where(eq(questions.id, id));
    expect(row?.builtOn).toBeNull();
  });

  it("is not brought back under another dashboard's own by its restore", async () => {
    const { analyst } = world;
    const params = { id: beside.id };
    const { id, dashboard } = await addOwnedQuestion(analyst, beside.id, {
      name: "Tied",
      query: builtOn(on["a saved question"]),
    });
    await tie(id);
    const document = documentOf(await analyst.ok(dashboardRoutes.get, { params }));
    // Saved with it as it is stored, then with another query in its place.
    const renamed = await analyst.ok(dashboardRoutes.save, {
      params,
      body: { ...document, name: "Beside it still" },
    });
    const changed = await analyst.ok(dashboardRoutes.save, {
      params,
      body: {
        ...documentOf(renamed),
        questions: renamed.questions.map((each) =>
          each.id === id ? { ...each, query: world.table("orders") } : each,
        ),
      },
    });
    const refused = await analyst.fails(
      dashboardRoutes.restoreVersion,
      { params, body: { revision: changed.revision, version: dashboard.revision } },
      "invalid-request",
    );
    expect(refused.message).toBe(WORDS("Own orders"));
  });
});
