import type { Client } from "@modelcontextprotocol/client";
import {
  AUTO_VISUALIZATION,
  col,
  collectionRoutes,
  type Dashboard,
  type DashboardDocument,
  dashboardRoutes,
  datasourceRoutes,
  type ErrorBody,
  historyRoutes,
  metadataRoutes,
  newId,
  type OwnedQuestion,
  type ParameterTarget,
  permissionRoutes,
  publicLinkRoutes,
  type Query,
  questionRoutes,
  type RouteContract,
  type RouteInput,
  runRoutes,
  type SubscriptionSpec,
  searchRoutes,
  subscriptionRoutes,
} from "@novi/core";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { repairDepths } from "../src/db/question-reads.ts";
import { questions } from "../src/db/schema.ts";
import { connect, makeToken, structured, turnOnAgents } from "./support/agents.ts";
import { addOwnedQuestion, documentOf } from "./support/dashboards.ts";
import { runEvents } from "./support/sample-world.ts";
import { type CallResult, makeGroup, type TestClient } from "./support/server.ts";
import { buildWorld, type World } from "./support/world.ts";

/**
 * What a copy of a dashboard lets its maker do. A copy is theirs to change
 * where the one copied was not, and that is all it gives: each question the
 * copy brought along answers them as the first one does, whichever way they
 * reach it, and what they compose from it needs the rights composing needs.
 *
 * Two people, who may only see the dashboard copied: the viewer, who may see
 * its question on orders and neither the one on salaries nor the one in SQL;
 * and the builder, who may see all three and query the data, not write SQL.
 */

type Own = "Orders here" | "In SQL" | "Pay";

/** The dashboard copied, or a copy: its own questions and their cards, by the questions' names. */
interface Board {
  id: string;
  questions: Record<Own, { id: string; revision: number }>;
  cards: Record<Own, string>;
}

/** Someone, and an agent holding a token of theirs that may do all a token can. */
interface Person {
  client: TestClient;
  agent: Client;
  userId: string;
  personal: string;
}

const SQL_TEXT = "select id, region from public.orders [[where region = {{region}}]]";

let world: World;
let original: Board;
let viewer: Person;
let builder: Person;
let seller: Person;

const inSql = (text = SQL_TEXT): Query => ({
  type: "native",
  version: 1,
  language: "sql",
  datasourceId: world.ids.source,
  text,
  tags: text.includes("{{region}}") ? [{ name: "region", kind: "value", type: "text" }] : [],
});

/** A dashboard as someone who may see all of it reads it. */
async function boardOf(id: string): Promise<Board> {
  const read = await world.admin.ok(dashboardRoutes.get, { params: { id } });
  const found = (name: Own) => {
    const question = read.questions.find((each) => each.name === name);
    const card = read.cards.find(
      (each) => each.kind === "question" && each.questionId === question?.id,
    );
    if (!question?.revision || !card) throw new Error(`The dashboard has no card of ${name}.`);
    return { question: { id: question.id, revision: question.revision }, card: card.id };
  };
  const [orders, sql, pay] = [found("Orders here"), found("In SQL"), found("Pay")];
  return {
    id,
    questions: { "Orders here": orders.question, "In SQL": sql.question, Pay: pay.question },
    cards: { "Orders here": orders.card, "In SQL": sql.card, Pay: pay.card },
  };
}

async function personOf(client: TestClient): Promise<Person> {
  const { user } = await client.me();
  const token = await makeToken(client, [
    "data:read",
    "data:sql",
    "drafts:write",
    "content:publish",
  ]);
  return {
    client,
    agent: await connect(world.server, token.secret),
    userId: user.id,
    personal: user.personalCollectionId,
  };
}

/** The copy the person makes of the dashboard, in their own items. */
async function copyFor({ client, personal }: Person): Promise<Board> {
  const seen = await client.ok(dashboardRoutes.get, { params: { id: original.id } });
  const copy = await client.ok(dashboardRoutes.copy, {
    params: { id: original.id },
    body: { revision: seen.revision, name: "Mine", collectionId: personal },
  });
  return boardOf(copy.id);
}

beforeAll(async () => {
  world = await buildWorld({ rows: true });
  const { admin, server, ids } = world;
  const builders = await makeGroup(admin, "Builders");
  const data = await admin.ok(permissionRoutes.data, { params: { id: ids.source } });
  await admin.ok(permissionRoutes.replaceData, {
    params: { id: ids.source },
    body: {
      revision: data.revision,
      grants: [
        ...data.grants,
        {
          groupId: builders,
          datasourceId: ids.source,
          scope: { kind: "source" },
          level: "query",
        },
      ],
    },
  });
  const bea = await server.addUser(admin, {
    email: "builder@example.com",
    name: "Bea Builder",
    groupIds: [builders],
  });
  await turnOnAgents(admin, { results: "rows" });

  const made = await admin.ok(dashboardRoutes.create, {
    body: {
      name: "Weekly",
      description: null,
      collectionId: ids.shared,
      parameters: [{ id: "region", name: "Region", slug: "region", type: "text" }],
      tabs: [],
      cards: [],
    },
  });
  await addOwnedQuestion(admin, made.id, {
    name: "Orders here",
    query: world.orders(),
    wiring: [
      { parameterId: "region", target: { type: "column", stage: 0, column: col("region") } },
    ],
  });
  await addOwnedQuestion(admin, made.id, { name: "In SQL", query: inSql() });
  await addOwnedQuestion(admin, made.id, { name: "Pay", query: world.table("salaries") });
  original = await boardOf(made.id);
  viewer = await personOf(world.viewer);
  builder = await personOf(bea);
  seller = await personOf(world.seller);
});

afterAll(async () => {
  await viewer?.agent.close();
  await builder?.agent.close();
  await seller?.agent.close();
  await world?.server.stop();
});

// -- What someone does with a dashboard: the code of the refusal, or `ok` ------------------------

type Attempt = (person: Person, board: Board) => Promise<string>;

const outcome = ({ status, body }: CallResult): string =>
  status === 200 ? "ok" : (body as ErrorBody).error.code;

async function ran<R extends RouteContract>(
  client: TestClient,
  route: R,
  input: RouteInput<R>,
): Promise<string> {
  const failed = (await runEvents(client, route, input)).find((event) => event.type === "error");
  return failed?.type === "error" ? failed.error.code : "ok";
}

async function asked(agent: Client, name: string, args: Record<string, unknown>): Promise<string> {
  const answer = await agent.callTool({ name, arguments: args });
  return answer.isError ? (structured(answer) as ErrorBody).error.code : "ok";
}

const open =
  (name: Own): Attempt =>
  async ({ client }, board) =>
    outcome(await client.call(questionRoutes.get, { params: { id: board.questions[name].id } }));

const readHistory =
  (name: Own): Attempt =>
  async ({ client }, board) =>
    outcome(
      await client.call(historyRoutes.list, {
        params: { kind: "question", id: board.questions[name].id },
        query: {},
      }),
    );

const run =
  (name: Own): Attempt =>
  ({ client }, board) =>
    ran(client, runRoutes.question, { params: { id: board.questions[name].id }, body: {} });

const runCard =
  (name: Own): Attempt =>
  ({ client }, board) =>
    ran(client, runRoutes.dashboard, {
      params: { id: board.id },
      body: { cardIds: [board.cards[name]], parameters: {} },
    });

const download =
  (name: Own): Attempt =>
  async ({ client }, board) => {
    const { id, revision } = board.questions[name];
    return outcome(
      await client.call(runRoutes.downloadQuestion, {
        params: { id },
        body: { format: "csv", revision },
      }),
    );
  };

const downloadCard =
  (name: Own): Attempt =>
  async ({ client }, board) => {
    const { revision } = await client.ok(dashboardRoutes.get, { params: { id: board.id } });
    return outcome(
      await client.call(runRoutes.downloadCard, {
        params: { id: board.id, cardId: board.cards[name] },
        body: { format: "csv", revision, questionRevision: board.questions[name].revision },
      }),
    );
  };

const builtOn = (board: Board, name: Own): Query => ({
  ...world.orders(),
  source: { type: "question", questionId: board.questions[name].id },
});

const buildOn =
  (name: Own): Attempt =>
  ({ client }, board) =>
    ran(client, runRoutes.adHoc, { body: { query: builtOn(board, name) } });

const saveBuiltOn =
  (name: Own): Attempt =>
  async ({ client, personal }, board) =>
    outcome(
      await client.call(questionRoutes.create, {
        body: { name: "On it", collectionId: personal, query: builtOn(board, name) },
      }),
    );

/** Saves the dashboard as the person reads it, with `change` made to it. */
const save =
  (change: (document: DashboardDocument, board: Board) => Partial<DashboardDocument>): Attempt =>
  async ({ client }, board) => {
    const read: Dashboard = await client.ok(dashboardRoutes.get, { params: { id: board.id } });
    const document = documentOf(read);
    return outcome(
      await client.call(dashboardRoutes.save, {
        params: { id: board.id },
        body: { ...document, ...change(document, board) },
      }),
    );
  };

const rewrite = (name: Own, query: () => Query): Attempt =>
  save((document, board) => {
    const { id, revision } = board.questions[name];
    const listed: OwnedQuestion = document.questions?.find((each) => each.id === id) ?? {
      id,
      name,
      description: null,
      query: query(),
      visualization: AUTO_VISUALIZATION,
      revision,
    };
    const others = (document.questions ?? []).filter((each) => each.id !== id);
    return { questions: [...others, { ...listed, query: query() }] };
  });

const wire = (name: Own, target: ParameterTarget): Attempt =>
  save((document, board) => ({
    parameters: [
      ...document.parameters,
      { id: "another", name: "Another", slug: "another", type: "text" },
    ],
    cards: document.cards.map((card) =>
      card.id === board.cards[name] && card.kind === "question"
        ? { ...card, wiring: [...(card.wiring ?? []), { parameterId: "another", target }] }
        : card,
    ),
  }));

const changeFilter = save((document) => ({
  parameters: document.parameters.map((filter) => ({ ...filter, multiple: true })),
}));

const addSql = save((document) => {
  const id = newId();
  return {
    cards: [
      ...document.cards,
      { id: newId(), tabId: null, kind: "question", questionId: id, x: 0, y: 40, w: 6, h: 4 },
    ],
    questions: [
      ...(document.questions ?? []),
      {
        id,
        name: "More SQL",
        description: null,
        query: inSql("select 1"),
        visualization: AUTO_VISUALIZATION,
      },
    ],
  };
});

const publish: Attempt = async ({ client }, board) =>
  outcome(
    await client.call(publicLinkRoutes.preview, { body: { kind: "dashboard", id: board.id } }),
  );

const subscribeTo =
  (name: Own): Attempt =>
  async ({ client, userId }, board) => {
    const spec: SubscriptionSpec = {
      version: 1,
      channel: "email",
      item: { kind: "question", id: board.questions[name].id },
      tabId: null,
      parameters: {},
      schedule: { frequency: "daily", hour: 8, minute: 0 },
      people: [userId],
      groups: [],
      csv: false,
    };
    return outcome(await client.call(subscriptionRoutes.save, { body: { edit: null, spec } }));
  };

const agentReads =
  (name: Own): Attempt =>
  ({ agent }, board) =>
    asked(agent, "read_question", { questionId: board.questions[name].id });

const agentRuns =
  (name: Own): Attempt =>
  ({ agent }, board) =>
    asked(agent, "run_query", { questionId: board.questions[name].id });

const agentBuildsOn =
  (name: Own): Attempt =>
  ({ agent }, board) =>
    asked(agent, "run_query", { query: builtOn(board, name) });

/**
 * What each tries, and the code it is refused with on the dashboard copied
 * and on their copy of it. A change of the one copied is refused for the
 * collection it is in; the same change of the copy, for the data.
 */
type Row = [what: string, attempt: Attempt, original: string, copy: string];

/** What each person's row answers on a dashboard, all of them at once. */
async function answersTo(person: Person, board: Board, rows: readonly Row[]) {
  const answers: Record<string, string> = {};
  for (const [what, attempt] of rows) answers[what] = await attempt(person, board);
  return answers;
}

async function holds(person: Person, rows: readonly Row[]) {
  const copy = await copyFor(person);
  const stored = async () => [
    await world.admin.ok(dashboardRoutes.get, { params: { id: original.id } }),
    await world.admin.ok(dashboardRoutes.get, { params: { id: copy.id } }),
  ];
  const before = await stored();
  const expected = (at: 2 | 3) => Object.fromEntries(rows.map((row) => [row[0], row[at]]));
  expect({
    original: await answersTo(person, original, rows),
    copy: await answersTo(person, copy, rows),
  }).toEqual({ original: expected(2), copy: expected(3) });
  expect(await stored()).toEqual(before);
  return copy;
}

describe("a copy gives its maker nothing of the data the one copied did not", () => {
  it("to someone who may not see some of its questions, nor query the data", async () => {
    const copy = await holds(viewer, [
      ["open the question on salaries", open("Pay"), "forbidden", "forbidden"],
      ["open the one in SQL", open("In SQL"), "forbidden", "forbidden"],
      ["read the history of salaries", readHistory("Pay"), "not-found", "not-found"],
      ["run salaries", run("Pay"), "forbidden", "forbidden"],
      ["run the SQL", run("In SQL"), "forbidden", "forbidden"],
      ["run the card of salaries", runCard("Pay"), "forbidden", "forbidden"],
      ["run the card in SQL", runCard("In SQL"), "forbidden", "forbidden"],
      ["download salaries", download("Pay"), "forbidden", "forbidden"],
      ["download the card of salaries", downloadCard("Pay"), "forbidden", "forbidden"],
      ["build on salaries", buildOn("Pay"), "forbidden", "forbidden"],
      ["build on orders", buildOn("Orders here"), "forbidden", "forbidden"],
      ["save one built on orders", saveBuiltOn("Orders here"), "forbidden", "forbidden"],
      [
        "change what orders asks",
        rewrite("Orders here", () => world.table("customers")),
        "forbidden",
        "forbidden",
      ],
      [
        "put another query in place of salaries",
        rewrite("Pay", () => world.orders()),
        "forbidden",
        "not-found",
      ],
      [
        "wire a filter to orders",
        wire("Orders here", { type: "column", stage: 0, column: col("region") }),
        "forbidden",
        "forbidden",
      ],
      ["change what a filter asks", changeFilter, "forbidden", "forbidden"],
      ["publish it", publish, "forbidden", "forbidden"],
      ["subscribe to salaries", subscribeTo("Pay"), "not-found", "not-found"],
      ["have an agent read salaries", agentReads("Pay"), "forbidden", "forbidden"],
      ["have an agent run salaries", agentRuns("Pay"), "forbidden", "forbidden"],
      ["have an agent run the SQL", agentRuns("In SQL"), "forbidden", "forbidden"],
      ["have an agent build on orders", agentBuildsOn("Orders here"), "forbidden", "forbidden"],
    ]);

    // Nothing of the two they may not see is told where they read the copy or its history.
    const { client } = viewer;
    const read = await client.ok(dashboardRoutes.get, { params: { id: copy.id } });
    const past = await client.ok(historyRoutes.get, {
      params: { kind: "dashboard", id: copy.id, version: 1 },
    });
    for (const told of [JSON.stringify(read), JSON.stringify(past)]) {
      expect(told).toContain("Orders here");
      expect(told).not.toMatch(/salaries|Pay|In SQL|select id/);
    }
    // What was refused is the thing asked: the copy itself is theirs to use and to rename.
    expect(await runCard("Orders here")(viewer, copy)).toBe("ok");
    expect(await save(() => ({ name: "Renamed" }))(viewer, original)).toBe("forbidden");
    expect(await save(() => ({ name: "Renamed" }))(viewer, copy)).toBe("ok");
  });

  it("to someone who may query the data and not write SQL", async () => {
    const copy = await holds(builder, [
      [
        "change the SQL",
        rewrite("In SQL", () => inSql("select * from hr.salaries")),
        "forbidden",
        "forbidden",
      ],
      ["add another in SQL", addSql, "forbidden", "forbidden"],
      [
        "wire a filter to the SQL's variable",
        wire("In SQL", { type: "tag", name: "region" }),
        "forbidden",
        "forbidden",
      ],
      ["build on the SQL", buildOn("In SQL"), "forbidden", "forbidden"],
      ["save one built on the SQL", saveBuiltOn("In SQL"), "forbidden", "forbidden"],
      ["publish it", publish, "forbidden", "forbidden"],
      ["have an agent build on the SQL", agentBuildsOn("In SQL"), "forbidden", "forbidden"],
    ]);

    // They may see the SQL and run it as it is, on either.
    for (const board of [original, copy]) {
      expect(await open("In SQL")(builder, board)).toBe("ok");
      expect(await run("In SQL")(builder, board)).toBe("ok");
    }
    // What needs no SQL is theirs to change on the copy.
    const customers = rewrite("Orders here", () => ({
      ...world.orders(),
      stages: [{ fields: [col("id"), col("region")] }],
    }));
    expect(await customers(builder, original)).toBe("forbidden");
    expect(await customers(builder, copy)).toBe("ok");
  });

  it("nor to anyone who may not open the place it is in", async () => {
    const copy = await copyFor(viewer);
    const inIt = async (board: Board) => [
      outcome(await seller.client.call(dashboardRoutes.get, { params: { id: board.id } })),
      await open("Orders here")(seller, board),
      await agentReads("Orders here")(seller, board),
    ];
    expect(await inIt(original)).toEqual(["ok", "ok", "ok"]);
    expect(await inIt(copy)).toEqual(["not-found", "not-found", "not-found"]);
  });
});

/**
 * The seller copies a dashboard with two questions they may not see: one on
 * a table they may not read, one in SQL on a data source they may not use.
 * They are the maker of the copies, and lists let a person's own work
 * through to be judged where its row does not tell what it reads
 * (`access/statements.ts`), so each is looked for in both states of its row.
 */
describe("a copied question its copier may not see", () => {
  const HIDDEN = /Zebra|salaries|Vault|vault_rows/;
  let vault = "";
  let copy: Dashboard;
  let hidden: { id: string; name: string }[] = [];

  beforeAll(async () => {
    const { admin, ids, server } = world;
    vault = (
      await admin.ok(datasourceRoutes.create, {
        body: {
          name: "Vault",
          engine: "fake",
          settings: { host: "vault", database: "vault", password: "right" },
          access: "none",
        },
      })
    ).id;
    await server.services.jobs.runDue();
    const made = await admin.ok(dashboardRoutes.create, {
      body: { name: "Herd", collectionId: ids.shared },
    });
    await addOwnedQuestion(admin, made.id, { name: "Orders here", query: world.orders() });
    await addOwnedQuestion(admin, made.id, { name: "Zebra pay", query: world.table("salaries") });
    const whole = await addOwnedQuestion(admin, made.id, {
      name: "Zebra vault",
      query: { ...inSql("select * from vault_rows"), datasourceId: vault },
    });
    copy = await seller.client.ok(dashboardRoutes.copy, {
      params: { id: made.id },
      body: {
        revision: whole.dashboard.revision,
        name: "Herd again",
        collectionId: ids.salesTeam,
      },
    });
    const all = await admin.ok(dashboardRoutes.get, { params: { id: copy.id } });
    hidden = all.questions.filter((question) => question.name.startsWith("Zebra"));
    expect(hidden).toHaveLength(2);
  });

  const told = async (name: string, args: Record<string, unknown>) => {
    const answer = await seller.agent.callTool({ name, arguments: args });
    const text = JSON.stringify(structured(answer));
    if (answer.isError) throw new Error(`${name} refused the seller's agent: ${text}`);
    return text;
  };

  /** Everything that lists content to the seller, as they and their agent read it. */
  async function lists(): Promise<Record<string, string>> {
    const { client } = seller;
    const { ids } = world;
    const items = (id: string) =>
      client.ok(collectionRoutes.items, { params: { id }, query: { limit: 100 } });
    const answers = {
      "the collection it is in": await items(ids.salesTeam),
      "their own items": await items(seller.personal),
      "the dashboard": await client.ok(dashboardRoutes.get, { params: { id: copy.id } }),
      "search by its name": await client.ok(searchRoutes.search, { query: { q: "Zebra" } }),
      "search without words": await client.ok(searchRoutes.search, { query: { limit: 100 } }),
      "recent items": await client.ok(searchRoutes.recents, {}),
      "questions to build on": await client.ok(metadataRoutes.questions, {
        params: { id: ids.source },
        query: { limit: 100 },
      }),
    };
    return {
      ...Object.fromEntries(
        Object.entries(answers).map(([where, answer]) => [where, JSON.stringify(answer)]),
      ),
      "an agent's search by its name": await told("find_content", { words: "Zebra" }),
      "an agent's list": await told("find_content", { limit: 25 }),
      "an agent's read of the dashboard": await told("read_dashboard", { dashboardId: copy.id }),
      "an agent's data sources": await told("list_data_sources", {}),
      "an agent's tables": await told("list_tables", { dataSourceId: ids.source }),
    };
  }

  it("is in no list, whether or not its row tells what it reads", async () => {
    const { db } = world.server.services;
    const rows = () =>
      db
        .select({ name: questions.name, depth: questions.depth, maker: questions.createdBy })
        .from(questions)
        .where(eq(questions.dashboardId, copy.id));
    // They try to open both, which is what recent items are written from.
    for (const { id } of hidden) {
      await seller.client.fails(questionRoutes.get, { params: { id } }, "forbidden");
    }
    const states: [string, () => Promise<unknown>, number | null][] = [
      ["as copied", async () => {}, 0],
      [
        "before what it reads is worked out",
        () => db.update(questions).set({ depth: null }).where(eq(questions.dashboardId, copy.id)),
        null,
      ],
      [
        "after it is",
        async () => {
          for (const source of [world.ids.source, vault]) await repairDepths(db, source);
        },
        0,
      ],
    ];
    for (const [state, reach, depth] of states) {
      await reach();
      const stored = await rows();
      expect(stored, state).toHaveLength(3);
      for (const row of stored) expect(row, state).toMatchObject({ depth, maker: seller.userId });

      const answers = await lists();
      const where = Object.keys(answers).filter((each) => HIDDEN.test(answers[each] ?? ""));
      expect({ state, where }).toEqual({ state, where: [] });
      // The lists are the ones the copy is in.
      for (const each of [
        "the collection it is in",
        "search without words",
        "recent items",
        "an agent's list",
      ]) {
        expect(answers[each], `${state}: ${each}`).toContain("Herd again");
      }
      expect(answers["the dashboard"], state).toContain("Orders here");
    }
    // Nor is the data source of the one in SQL there for them.
    await seller.client.fails(
      metadataRoutes.questions,
      { params: { id: vault }, query: {} },
      "not-found",
    );
  });

  it("keeps its versions from them, though they are the author of the first", async () => {
    const { client, agent } = seller;
    const { admin } = world;
    // A second version of each, by someone who may see them, so there is one to restore over.
    const read = documentOf(await admin.ok(dashboardRoutes.get, { params: { id: copy.id } }));
    const changed = await admin.ok(dashboardRoutes.save, {
      params: { id: copy.id },
      body: {
        ...read,
        questions: read.questions?.map((question) => ({ ...question, description: "Counted." })),
      },
    });
    for (const { id, name } of hidden) {
      const target = { kind: "question" as const, id };
      const first = await admin.ok(historyRoutes.get, { params: { ...target, version: 1 } });
      expect(first).toMatchObject({ by: { id: seller.userId }, question: { name } });

      const answers = {
        list: outcome(await client.call(historyRoutes.list, { params: target, query: {} })),
        first: outcome(await client.call(historyRoutes.get, { params: { ...target, version: 1 } })),
        second: outcome(
          await client.call(historyRoutes.get, { params: { ...target, version: 2 } }),
        ),
        restore: outcome(
          await client.call(questionRoutes.restoreVersion, {
            params: { id },
            body: { version: 1, revision: 2 },
          }),
        ),
        agentList: await asked(agent, "read_history", target),
        agentFirst: await asked(agent, "read_version", { ...target, revision: 1 }),
      };
      expect({ name, ...answers }).toEqual({
        name,
        list: "not-found",
        first: "not-found",
        second: "not-found",
        restore: "not-found",
        agentList: "not-found",
        agentFirst: "not-found",
      });
    }

    // The dashboard's own history tells them of its changes, and nothing of those two.
    const board = { kind: "dashboard" as const, id: copy.id };
    const past = [
      JSON.stringify(await client.ok(historyRoutes.list, { params: board, query: {} })),
      await told("read_history", board),
    ];
    for (const version of [1, changed.revision]) {
      const whole = JSON.stringify(
        await client.ok(historyRoutes.get, { params: { ...board, version } }),
      );
      expect(whole).toContain("Orders here");
      past.push(whole, await told("read_version", { ...board, revision: version }));
    }
    for (const each of past) expect(each).not.toMatch(HIDDEN);
    const refused = await client.fails(
      dashboardRoutes.restoreVersion,
      { params: { id: copy.id }, body: { version: 1, revision: changed.revision } },
      "not-found",
    );
    expect(JSON.stringify(refused)).not.toMatch(HIDDEN);
    expect(await admin.ok(dashboardRoutes.get, { params: { id: copy.id } })).toEqual(changed);
  });
});
