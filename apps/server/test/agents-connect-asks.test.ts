import {
  type AgentScope,
  AUTO_VISUALIZATION,
  dashboardRoutes,
  datasourceRoutes,
  newId,
  type OwnedQuestion,
  type Query,
} from "@novi/core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  changeAgentSettings,
  connect,
  makeToken,
  structured,
  turnOnAgents,
} from "./support/agents.ts";
import { askedOf, callOf, connectApp, registerApp, requestOf, SITE } from "./support/app-client.ts";
import { addOwnedQuestion, documentOf } from "./support/dashboards.ts";
import { buildSampleWorld, type Person, type SampleWorld } from "./support/sample-world.ts";

/**
 * What an app that is connected is told to ask its person for, when a call
 * needs more than it was allowed: what they could allow it, and nothing
 * that would tell of what they may not see. How an app connects is in
 * `agents-connect.test.ts`.
 */

describe("what a person may be asked for", () => {
  let world: SampleWorld;
  /** An app every person here has allowed something. */
  let known: string;
  beforeAll(async () => {
    world = await buildSampleWorld({ env: { NOVI_SITE_URL: SITE } });
    await turnOnAgents(world.clients.admin, { results: "rows" });
    known = await registerApp(world.server);
  });
  afterAll(() => world?.stop());

  /** What `person`'s app, given `scopes`, is told to ask for by a call; null when it is answered as any is. */
  async function toldToAsk(
    person: Person,
    scopes: AgentScope[],
    name: string,
    args: Record<string, unknown>,
    limits: { dataSourceIds?: string[] } = {},
  ): Promise<string | null> {
    const choices = { scopes, ...limits };
    const held = await connectApp(world.server, world.clients[person], {
      clientId: known,
      choices,
    });
    const response = await callOf(world.server, held.access, name, args);
    if (response.status === 200) return null;
    expect(response.status).toBe(403);
    const challenge = response.headers.get("www-authenticate") ?? "";
    expect(challenge).toContain('error="insufficient_scope"');
    return /scope="([^"]*)"/.exec(challenge)?.[1] ?? "";
  }

  const table = () => ({ query: world.table("orders") });
  const byHand = () => ({ query: world.native("SELECT 1 AS one") });
  const onOneByHand = () => ({
    query: {
      ...world.table("orders"),
      source: { type: "question", questionId: world.ids.questions.native },
    },
  });
  /** A dashboard with a question written by hand, which it makes. */
  const dashboard = () => ({
    name: "Orders",
    cards: [],
    questions: [
      {
        id: newId(),
        name: "One",
        description: null,
        query: world.native("SELECT 1 AS one"),
        visualization: AUTO_VISUALIZATION,
      },
    ],
  });
  const ROWS = "content:read data:read";
  const SQL = "content:read data:read data:sql";

  it.each<[string, Person, AgentScope[], string, () => Record<string, unknown>, string | null]>([
    ["rows, for a query", "analyst", [], "run_query", table, ROWS],
    ["both at once, for one by hand", "analyst", [], "run_query", byHand, SQL],
    ["SQL, for one by hand", "analyst", ["data:read"], "run_query", byHand, SQL],
    ["SQL, for one built on that", "analyst", ["data:read"], "run_query", onOneByHand, SQL],
    ["SQL, to check one", "analyst", [], "check_query", byHand, SQL],
    [
      "SQL, to draft one",
      "analyst",
      ["drafts:write"],
      "draft_question",
      () => ({ name: "One", ...byHand() }),
      `${SQL} drafts:write`,
    ],
    [
      "SQL, to draft one on a dashboard",
      "analyst",
      ["drafts:write"],
      "draft_dashboard",
      () => dashboard(),
      `${SQL} drafts:write`,
    ],
    ["nothing it has already", "analyst", ["data:read"], "run_query", table, null],
    ["nothing with SQL", "analyst", ["data:read", "data:sql"], "run_query", byHand, null],
    [
      "nothing for one saved by hand",
      "analyst",
      ["data:read"],
      "run_query",
      () => ({ questionId: world.ids.questions.native }),
      null,
    ],
    ["no SQL they may not write", "builder", ["data:read"], "run_query", byHand, null],
    ["rows alone, then", "builder", [], "run_query", byHand, ROWS],
    ["no rows they may not see", "contentOnly", [], "run_query", table, null],
  ])("is what the call needs: %s", async (_, person, scopes, name, args, told) => {
    expect(await toldToAsk(person, scopes, name, args())).toBe(told);
  });

  /** A dashboard `person` saved in their own collection, and one question of its own, as a draft over it sends them. */
  async function savedDashboard(person: Person, query: Query) {
    const client = world.clients[person];
    const collectionId = (await client.me()).user.personalCollectionId;
    const made = await client.ok(dashboardRoutes.create, {
      body: { name: "Orders", collectionId },
    });
    const { id, dashboard: saved } = await addOwnedQuestion(client, made.id, {
      name: "Orders",
      query,
    });
    const { name, cards, tabs, revision, questions = [] } = documentOf(saved);
    const question = questions.find((each) => each.id === id);
    if (question?.revision === undefined) throw new Error("The question was not saved.");
    const draft = (query: Query, change: Partial<OwnedQuestion> = {}) => ({
      name,
      cards,
      tabs,
      replaces: { dashboardId: made.id, revision },
      questions: [{ ...question, query, ...change }],
    });
    return { id, draft };
  }
  const DRAFTS: AgentScope[] = ["data:read", "drafts:write"];
  /** Whether `person`'s app, given `scopes`, saves a draft by a call. */
  async function drafts(person: Person, scopes: AgentScope[], args: Record<string, unknown>) {
    const { access } = await connectApp(world.server, world.clients[person], {
      clientId: known,
      choices: { scopes },
    });
    const response = await callOf(world.server, access, "draft_dashboard", args);
    const body = await response.text();
    return response.status === 200 && body.includes("Saved as a draft");
  }

  it.each<[string, () => Query, () => Query, boolean]>([
    ["as it is saved", () => world.table("orders"), () => world.table("orders"), false],
    [
      "as it is saved, by hand",
      () => world.native("SELECT 1 AS one"),
      () => world.native("SELECT 1 AS one"),
      false,
    ],
    ["changed to SQL", () => world.table("orders"), () => world.native("SELECT 1 AS one"), true],
    [
      "changed from SQL to other SQL",
      () => world.native("SELECT 1 AS one"),
      () => world.native("SELECT 2 AS two"),
      true,
    ],
    [
      "changed to one built on SQL",
      () => world.table("orders"),
      () => onOneByHand().query as Query,
      true,
    ],
    [
      "changed from SQL to a table",
      () => world.native("SELECT 1 AS one"),
      () => world.table("orders"),
      false,
    ],
  ])(
    "for a question its dashboard holds, %s, is what saving it needs",
    async (_, before, after, asks) => {
      const { draft } = await savedDashboard("analyst", before());
      const args = draft(after());
      const told = await toldToAsk("analyst", DRAFTS, "draft_dashboard", args);
      expect(told).toBe(asks ? `${SQL} drafts:write` : null);
      // What is asked for is what the save needs: no more where nothing is, and enough where it is.
      expect(await drafts("analyst", asks ? [...DRAFTS, "data:sql"] : DRAFTS, args)).toBe(true);
    },
  );

  it("is nothing for a question the draft's dashboard does not hold, whatever is said of its query", async () => {
    const byHand = world.native("SELECT 1 AS one");
    const other = await savedDashboard("analyst", world.table("orders"));
    const { draft } = await savedDashboard("analyst", world.table("orders"));
    const none = await savedDashboard("admin", world.table("orders"));
    const inNew = (id: string) => {
      const { replaces: _, ...anew } = other.draft(byHand, { id });
      return anew;
    };
    const cases: [string, Record<string, unknown>][] = [
      ["another dashboard's", draft(byHand, { id: other.id })],
      ["one in a collection", draft(byHand, { id: world.ids.questions.native })],
      ["one there is not", draft(byHand, { id: newId() })],
      ["one of a dashboard they may not see", none.draft(byHand)],
      ["one another dashboard holds, in a new one", inNew(other.id)],
      ["one in a collection, in a new one", inNew(world.ids.questions.native)],
    ];
    for (const [what, args] of cases) {
      expect(await toldToAsk("analyst", DRAFTS, "draft_dashboard", args), what).toBeNull();
      expect(await drafts("analyst", [...DRAFTS, "data:sql"], args), what).toBe(false);
    }
  });

  it("is no SQL on a data source the app was kept from", async () => {
    const elsewhere = { dataSourceIds: [newId()] };
    const told = await toldToAsk("analyst", ["data:read"], "run_query", byHand(), elsewhere);
    expect(told).toBeNull();
  });

  it("shows the limits of the connection there is, by the names its person sees", async () => {
    const { analyst } = world.clients;
    const id = world.ids.source;
    const clientId = await registerApp(world.server);
    const choices = { scopes: ["data:read" as const], dataSourceIds: [id] };
    await connectApp(world.server, analyst, { clientId, choices });
    const { connected } = await askedOf(world.server, analyst, requestOf(clientId).query);
    const { name } = await world.clients.admin.ok(datasourceRoutes.get, { params: { id } });
    expect(connected).toMatchObject({ dataSources: [{ id, name }], collections: null });
  });

  it("allowed to publish once it has drafted, publishes what it drafted, and no other app does", async () => {
    const { analyst } = world.clients;
    const drafting = { scopes: ["data:read", "drafts:write"] as AgentScope[] };
    const publishing = { scopes: [...drafting.scopes, "content:publish"] as AgentScope[] };
    const clientId = await registerApp(world.server);
    const call = async (token: string, name: string, args: Record<string, unknown>) => {
      const client = await connect(world.server, token);
      const result = await client.callTool({ name, arguments: args });
      await client.close();
      return { ok: result.isError !== true, value: structured(result) };
    };
    const first = await connectApp(world.server, analyst, { clientId, choices: drafting });
    const drafted = await call(first.access, "draft_question", { name: "Orders", ...table() });
    const { id: draftId } = (drafted.value as { draft: { id: string } }).draft;
    const publish = { draftId, change: "Made" };
    // Asked before the app itself is allowed more, which would take back what another had taken.
    const other = await connectApp(world.server, analyst, { choices: publishing });
    expect(await call(other.access, "publish_draft", publish)).toMatchObject({ ok: false });
    const next = await connectApp(world.server, analyst, { clientId, choices: publishing });
    // The same app of someone else takes nothing of the analyst's.
    await connectApp(world.server, world.clients.builder, { clientId, choices: publishing });
    for (const token of [other.access, (await makeToken(analyst, publishing.scopes)).secret]) {
      expect(await call(token, "publish_draft", publish)).toMatchObject({ ok: false });
    }
    expect(await call(next.access, "publish_draft", publish)).toMatchObject({
      ok: true,
      value: { published: { kind: "question" } },
    });
    // One that is done stays with the connection that did it, which alone can say who saved it.
    const last = await connectApp(world.server, analyst, { clientId, choices: publishing });
    expect(await call(last.access, "publish_draft", publish)).toMatchObject({
      ok: false,
      value: { error: { code: "not-found" } },
    });
  });

  it("is no SQL where results may hold no rows", async () => {
    await changeAgentSettings(world.clients.admin, { results: "metadata" });
    try {
      expect(await toldToAsk("analyst", [], "check_query", byHand())).toBeNull();
    } finally {
      await changeAgentSettings(world.clients.admin, { results: "rows" });
    }
  });

  it.each<[Person, AgentScope[]]>([
    ["admin", ["content:read", "data:read", "data:sql", "drafts:write", "content:publish"]],
    ["analyst", ["content:read", "data:read", "data:sql", "drafts:write", "content:publish"]],
    ["ordersOnly", ["content:read", "data:read", "drafts:write", "content:publish"]],
    ["regional", ["content:read", "data:read", "drafts:write", "content:publish"]],
    ["contentOnly", ["content:read", "drafts:write", "content:publish"]],
    ["nobody", ["content:read", "drafts:write", "content:publish"]],
  ])("is what they may do: %s", async (person, scopes) => {
    const clientId = await registerApp(world.server);
    const question = await askedOf(world.server, world.clients[person], requestOf(clientId).query);
    expect(question.scopes).toEqual(scopes);
  });
});
