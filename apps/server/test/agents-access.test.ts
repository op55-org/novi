import type { Client } from "@modelcontextprotocol/client";
import {
  type AgentScope,
  call,
  col,
  type ErrorBody,
  groupRoutes,
  newId,
  type Query,
  questionRoutes,
  type ResultSet,
  ROOT_COLLECTION_ID,
  runRoutes,
  searchRoutes,
} from "@novi/core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { rowsWithin } from "../src/agents/answers.ts";
import { connect, makeToken, structured, turnOnAgents } from "./support/agents.ts";
import {
  buildSampleWorld,
  type Person,
  runEvents,
  type SampleWorld,
} from "./support/sample-world.ts";
import { listedTables } from "./support/tables.ts";

/**
 * Who an agent is: its person, as they are at each call, narrowed by what
 * the token allows. The table names who calls, with what token, which tool,
 * and the answer, the refusals included; the property after it holds for
 * every person and question of the sample: an agent never gets what its
 * person would be refused, and gets the same rows its person would.
 */

let world: SampleWorld;
const clients = new Map<string, Client>();

const ALL: AgentScope[] = ["data:read", "data:sql", "drafts:write", "content:publish"];

/** A connected client for `person` with a token of `scopes` (and limits), made once. */
async function agentOf(
  person: Person,
  scopes: AgentScope[] = ALL,
  limits: { dataSourceIds?: string[]; collectionIds?: string[] } = {},
): Promise<Client> {
  const key = JSON.stringify([person, scopes, limits]);
  const known = clients.get(key);
  if (known) return known;
  const token = await makeToken(world.clients[person], scopes, limits);
  const client = await connect(world.server, token.secret);
  clients.set(key, client);
  return client;
}

/** A tool's answer: `ok` with its structured content, or the refusal's code. */
async function outcome(
  client: Client,
  name: string,
  args: Record<string, unknown>,
): Promise<{ ok: true; value: Record<string, unknown> } | { ok: false; code: string }> {
  const result = await client.callTool({ name, arguments: args }).catch((error: unknown) => {
    // A tool the token may not call is not listed, and the SDK says so.
    if (String(error).includes("not found")) return null;
    throw error;
  });
  if (result === null) return { ok: false, code: "no-such-tool" };
  const value = structured(result);
  if (result.isError) return { ok: false, code: (value as ErrorBody).error.code };
  return { ok: true, value };
}

beforeAll(async () => {
  world = await buildSampleWorld();
  await turnOnAgents(world.clients.admin, {
    results: "rows",
    rowsPerCall: 2_000,
  });
});

afterAll(async () => {
  for (const client of clients.values()) await client.close();
  await world?.stop();
});

const byStatus = () => ({
  ...world.table("orders"),
  stages: [
    {
      breakouts: [{ name: "status", expr: col("status") }],
      aggregations: [{ name: "count", expr: call("count", []) }],
    },
  ],
});

const byCountry = () => ({
  ...world.table("customers"),
  stages: [
    {
      breakouts: [{ name: "country", expr: col("country") }],
      aggregations: [{ name: "count", expr: call("count", []) }],
    },
  ],
});

interface Case {
  who: Person;
  scopes?: AgentScope[];
  limits?: { dataSourceIds?: string[]; collectionIds?: string[] };
  tool: string;
  args: () => Record<string, unknown>;
  /** `ok`, or the refusal's code; `no-such-tool` for a tool the token is not offered. */
  expect: string;
  why: string;
  /** What the answer must not hold, as its JSON. */
  never?: RegExp;
}

/**
 * Who can open a collection, question, or dashboard (the groups' names, or
 * everyone) is told to people in the app, and never to an agent: it is how
 * the organization is arranged, not content or data, and an agent can do
 * nothing with it.
 */
const ORGANIZATION =
  /audience|Analysts|Builders|Viewers|Readers|Querying|Regional|OrdersOnly|Everyone/;

const CASES: Case[] = [
  {
    who: "analyst",
    tool: "run_query",
    args: () => ({ query: byStatus() }),
    expect: "ok",
    why: "a person who may query, with data:read",
  },
  {
    who: "analyst",
    scopes: [],
    tool: "run_query",
    args: () => ({ query: byStatus() }),
    expect: "no-such-tool",
    why: "a token without data:read is not offered rows",
  },
  {
    who: "analyst",
    scopes: ["data:read"],
    tool: "run_query",
    args: () => ({ query: world.native("SELECT 1 AS one") }),
    expect: "forbidden",
    why: "SQL needs data:sql, though the person may write it",
  },
  {
    who: "analyst",
    tool: "run_query",
    args: () => ({ query: world.native("SELECT 1 AS one") }),
    expect: "ok",
    why: "data:sql, and a person who may write SQL",
  },
  {
    who: "builder",
    tool: "run_query",
    args: () => ({ query: world.native("SELECT 1 AS one") }),
    expect: "forbidden",
    why: "data:sql never lets a person write SQL they may not",
  },
  {
    who: "viewer",
    tool: "run_query",
    args: () => ({ query: byStatus() }),
    expect: "forbidden",
    why: "view on the source answers saved questions, not new queries",
  },
  {
    who: "viewer",
    tool: "run_query",
    args: () => ({ questionId: world.ids.questions.byStatus }),
    expect: "ok",
    why: "view runs a saved question as saved",
  },
  {
    who: "builder",
    tool: "read_question",
    args: () => ({ questionId: world.ids.questions.finance }),
    expect: "not-found",
    why: "a question in a collection the person may not see does not exist",
  },
  {
    who: "builder",
    tool: "run_query",
    args: () => ({ questionId: world.ids.questions.finance }),
    expect: "not-found",
    why: "nor may it be run",
  },
  {
    who: "contentOnly",
    tool: "read_question",
    args: () => ({ questionId: world.ids.questions.byStatus }),
    expect: "forbidden",
    why: "seeing a question needs seeing what it reads",
  },
  {
    who: "nobody",
    tool: "list_tables",
    args: () => ({ dataSourceId: world.ids.source }),
    expect: "not-found",
    why: "a data source the person may not use does not exist",
  },
  {
    who: "ordersOnly",
    tool: "run_query",
    args: () => ({ query: byCountry() }),
    expect: "invalid-query",
    why: "a table not granted does not exist for the person",
  },
  {
    who: "analyst",
    limits: { dataSourceIds: [newId()] },
    tool: "list_tables",
    args: () => ({ dataSourceId: world.ids.source }),
    expect: "not-found",
    why: "a token limited to other data sources",
  },
  {
    who: "analyst",
    limits: { dataSourceIds: [newId()] },
    tool: "run_query",
    args: () => ({ questionId: world.ids.questions.byStatus }),
    expect: "forbidden",
    why: "nor run a question it may see over one, as a person who may not read its tables",
  },
  {
    who: "analyst",
    limits: { collectionIds: [] as string[] },
    tool: "read_question",
    args: () => ({ questionId: world.ids.questions.byStatus }),
    expect: "not-found",
    why: "a token limited to Finance does not see Shared (limits filled in below)",
  },
  {
    who: "analyst",
    limits: { collectionIds: [] as string[] },
    tool: "read_question",
    args: () => ({ questionId: world.ids.questions.finance }),
    expect: "ok",
    why: "and does see Finance",
  },
  {
    who: "analyst",
    scopes: ["drafts:write"],
    tool: "publish_draft",
    args: () => ({ draftId: newId(), change: "x" }),
    expect: "no-such-tool",
    why: "publishing needs content:publish",
  },
  {
    who: "viewer",
    tool: "draft_question",
    args: () => ({ name: "Mine", query: byStatus() }),
    expect: "forbidden",
    why: "a draft is judged as the person would save it",
  },
  {
    who: "admin",
    tool: "read_dashboard",
    args: () => ({ dashboardId: world.ids.dashboard }),
    expect: "ok",
    why: "an administrator's agent reads what they may",
    never: ORGANIZATION,
  },
  {
    who: "builder",
    tool: "read_dashboard",
    args: () => ({ dashboardId: world.ids.dashboard }),
    expect: "ok",
    why: "who can open the dashboard and each card is not told",
    never: ORGANIZATION,
  },
  {
    who: "viewer",
    tool: "read_question",
    args: () => ({ questionId: world.ids.questions.byStatus }),
    expect: "ok",
    why: "who can open the question is not told",
    never: ORGANIZATION,
  },
  {
    who: "analyst",
    tool: "find_content",
    args: () => ({ words: "o" }),
    expect: "ok",
    why: "who can open what is found is not told",
    never: ORGANIZATION,
  },
  {
    who: "regional",
    tool: "list_data_sources",
    args: () => ({}),
    expect: "ok",
    why: "nor who may use a data source",
    never: ORGANIZATION,
  },
];

describe("what an agent may do, by person and token", () => {
  for (const [index, row] of CASES.entries()) {
    it(`${row.who} → ${row.tool}: ${row.expect} (${row.why})`, async () => {
      const limits =
        row.limits?.collectionIds !== undefined
          ? { ...row.limits, collectionIds: [world.ids.finance] }
          : row.limits;
      const client = await agentOf(row.who, row.scopes ?? ALL, limits ?? {});
      const answer = await outcome(client, row.tool, row.args());
      expect(answer.ok ? "ok" : answer.code, `case ${index}`).toBe(row.expect);
      if (row.never && answer.ok) expect(JSON.stringify(answer.value)).not.toMatch(row.never);
    });
  }

  it("a token limited to a collection reaches the collections inside it", async () => {
    const client = await agentOf("analyst", ALL, { collectionIds: [ROOT_COLLECTION_ID] });
    for (const questionId of [world.ids.questions.byStatus, world.ids.questions.finance]) {
      expect(await outcome(client, "read_question", { questionId })).toMatchObject({ ok: true });
    }
  });
});

/** What a person's own run answers: its rows as tools give them, or its refusal. */
async function personRun(
  person: Person,
  input: { query: Query } | { questionId: string },
): Promise<{ ok: true; rows: unknown[][] } | { ok: false; code: string }> {
  const events =
    "query" in input
      ? await runEvents(world.clients[person], runRoutes.adHoc, { body: { query: input.query } })
      : await runEvents(world.clients[person], runRoutes.question, {
          params: { id: input.questionId },
          body: {},
        });
  const result = events.find((event) => event.type === "result");
  if (result?.type === "result") {
    return { ok: true, rows: rowsWithin(result.result as ResultSet, 2_000, Infinity).rows };
  }
  const error = events.find((event) => event.type === "error");
  if (error?.type !== "error") throw new Error("A run ended without a result or an error.");
  return { ok: false, code: error.error.code };
}

const PEOPLE: Person[] = [
  "analyst",
  "builder",
  "viewer",
  "contentOnly",
  "dataOnly",
  "nobody",
  "regional",
  "regionalUnion",
  "regionalMissing",
  "regionalLifted",
  "ordersOnly",
];

describe("an agent never gets more than its person", () => {
  const runs: { name: string; input: () => { query: Query } | { questionId: string } }[] = [
    { name: "orders by status", input: () => ({ query: byStatus() }) },
    { name: "customers by country", input: () => ({ query: byCountry() }) },
    {
      name: "SQL",
      input: () => ({ query: world.native("SELECT count(*) AS n FROM orders") }),
    },
    { name: "a saved question", input: () => ({ questionId: world.ids.questions.byStatus }) },
    { name: "one in Finance", input: () => ({ questionId: world.ids.questions.finance }) },
    {
      name: "one through a key",
      input: () => ({ questionId: world.ids.questions.byCountryVia }),
    },
    { name: "one in SQL", input: () => ({ questionId: world.ids.questions.native }) },
  ];

  for (const person of PEOPLE) {
    it(`for ${person}, every run answers as the person's own, or is refused`, async () => {
      const client = await agentOf(person);
      for (const run of runs) {
        const input = run.input();
        const own = await personRun(person, input);
        const agent = await outcome(client, "run_query", input);
        if (!own.ok) {
          expect(agent.ok, `${run.name}: the person is refused (${own.code})`).toBe(false);
          continue;
        }
        if (agent.ok) {
          const rows = (agent.value as { data: { rows: unknown[][] } }).data.rows;
          expect(rows, run.name).toEqual(own.rows.slice(0, rows.length));
        }
      }
    });

    it(`for ${person}, what an agent finds and reads the person may see`, async () => {
      const client = await agentOf(person);
      const found = await outcome(client, "find_content", { words: "orders" });
      const own = await world.clients[person].ok(searchRoutes.search, {
        query: { q: "orders" },
      });
      const ownIds = new Set(own.items.map((item) => item.id));
      if (found.ok) {
        const items = (found.value as { data: { items: { id: string }[] } }).data.items;
        for (const item of items) expect(ownIds, item.id).toContain(item.id);
      }
      for (const questionId of Object.values(world.ids.questions)) {
        const agent = await outcome(client, "read_question", { questionId });
        const mine = await world.clients[person].call(questionRoutes.get, {
          params: { id: questionId },
        });
        if (agent.ok) expect(mine.status, questionId).toBe(200);
      }
      const tables = await outcome(client, "list_tables", { dataSourceId: world.ids.source });
      if (tables.ok) {
        const own = await listedTables(world.clients[person], world.ids.source);
        const ownNames = new Set(own.map((table) => table.name));
        for (const table of (tables.value as { data: { tables: { name: string }[] } }).data
          .tables) {
          expect(ownNames).toContain(table.name);
        }
      }
    });
  }
});

describe("an agent between calls", () => {
  it("loses what its person loses, at the next call", async () => {
    const client = await agentOf("builder", ["data:read"]);
    expect((await outcome(client, "run_query", { query: byStatus() })).ok).toBe(true);
    const groups = await world.clients.admin.ok(groupRoutes.list, {});
    const builders = groups.groups.find((group) => group.name === "Builders");
    if (!builders) throw new Error("The sample has no Builders group.");
    const me = await world.clients.builder.me();
    await world.clients.admin.ok(groupRoutes.removeMember, {
      params: { id: builders.id, userId: me.user.id },
    });
    const after = await outcome(client, "run_query", { query: byStatus() });
    expect(after).toMatchObject({ ok: false });
  });

  it("keeps a person's row policies", async () => {
    const client = await agentOf("regional");
    const answer = await outcome(client, "run_query", { query: byCountry() });
    if (!answer.ok) throw new Error(`The run was refused: ${answer.code}`);
    const rows = (answer.value as { data: { rows: unknown[][] } }).data.rows;
    expect(rows.map((row) => row[0])).toEqual([world.country]);
  });
});
