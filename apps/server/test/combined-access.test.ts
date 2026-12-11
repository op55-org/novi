import type { Client } from "@modelcontextprotocol/client";
import {
  type AgentScope,
  call,
  col,
  collectionRoutes,
  draftRoutes,
  EVERYONE_GROUP_ID,
  metadataRoutes,
  permissionRoutes,
  questionRoutes,
  type RouteContract,
  type RouteInput,
  type RunEvent,
  runRoutes,
  type StructuredQuery,
  searchRoutes,
} from "@novi/core";
import { MAX_INPUTS, tooManyInputs } from "@novi/query";
import { asc, eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { accessFor } from "../src/access/checker.ts";
import { placeAllows, readsAllow } from "../src/content/items.ts";
import { rowsOf as rowsOfDb } from "../src/db/database.ts";
import { agentUsage, queryExecutionInputs, questions } from "../src/db/schema.ts";
import { loadUserSubject } from "../src/identity/subject.ts";
import { connect, makeToken, structured, turnOnAgents } from "./support/agents.ts";
import {
  buildCombinedWorld,
  type CombinedPerson,
  type CombinedWorld,
} from "./support/combined-world.ts";
import { rawRequest } from "./support/sample-world.ts";
import { changePerson, type TestClient } from "./support/server.ts";

/**
 * Who may do what with a question over several data sources: each input is
 * judged at its own source, as a question of one source is judged on its
 * table, everywhere a question is judged. A person who may not read one
 * input is answered as for a question of one source whose table they may
 * not read.
 *
 * | Person | Has |
 * | --- | --- |
 * | admin | everything |
 * | builder | `query` on every source |
 * | viewer | `view` on every source |
 * | shopOnly | `query` on Shop, nothing of Ledger: a builder without one source |
 * | notAccounts | `query` on Shop and on Ledger's `notes`: a builder without one table of the second source |
 * | regional | `query` on every source, Shop's orders only of their customers: a row policy on one input |
 */

let world: CombinedWorld;
const ids = { withAccounts: "", withNotes: "", accounts: "", onAccounts: "", open: "" };

beforeAll(async () => {
  world = await buildCombinedWorld({ cacheTtlSeconds: 300 });
  const { admin } = world.clients;
  const save = async (name: string, query: StructuredQuery) =>
    (
      await admin.ok(questionRoutes.create, {
        body: { name, collectionId: world.ids.shared, query },
      })
    ).id;
  const joinOf = (source: StructuredQuery["stages"][number]["joins"]) => ({
    ...world.table("shop", "orders"),
    stages: [{ joins: source }],
  });
  const ledgerJoin = (name: string) => ({
    alias: "a",
    strategy: "left" as const,
    source: world.joined("ledger", name),
    on: call("=", [col("customer_id"), col("customer_id", { join: "a" })]),
  });
  ids.withAccounts = await save("Orders with accounts", joinOf([ledgerJoin("accounts")]));
  ids.withNotes = await save("Orders with notes", joinOf([ledgerJoin("notes")]));
  ids.accounts = await save("Accounts", world.table("ledger", "accounts"));
  ids.onAccounts = await save(
    "Orders on the accounts question",
    joinOf([
      {
        alias: "q",
        strategy: "left",
        source: { type: "question", questionId: ids.accounts },
        on: call("=", [col("customer_id"), col("customer_id", { join: "q" })]),
      },
    ]),
  );
  // A collection everyone may open, for what a move there would show.
  ids.open = (
    await admin.ok(collectionRoutes.create, {
      body: { name: "Open", parentId: world.ids.shared },
    })
  ).id;
  const content = await admin.ok(permissionRoutes.content, {});
  await admin.ok(permissionRoutes.replaceContent, {
    body: {
      revision: content.revision,
      grants: [
        ...content.grants,
        { groupId: EVERYONE_GROUP_ID, collectionId: ids.open, level: "view" },
      ],
    },
  });
}, 120_000);
afterAll(() => world?.stop());

/** A route's answer as a word: `ok`, or the error code it refused with. */
async function outcome<R extends RouteContract>(
  who: TestClient,
  route: R,
  input: RouteInput<R>,
): Promise<string> {
  const response = await rawRequest(world.server, who, route, input);
  const text = await response.text();
  if (response.status !== 200) return (JSON.parse(text) as { error: { code: string } }).error.code;
  if (route.stream !== "ndjson") return "ok";
  const events = text
    .split("\n")
    .filter((line) => line.trim() !== "")
    .map((line) => JSON.parse(line) as RunEvent);
  const error = events.find((event) => event.type === "error");
  return error?.type === "error" ? error.error.code : "ok";
}

const ofSource = (id: keyof typeof ids) => (id === "accounts" ? world.ids.ledger : world.ids.shop);

/** What a person gets of a question: running, listing, opening, building on, downloading. */
async function judged(person: CombinedPerson, id: keyof typeof ids) {
  const who = world.clients[person];
  const questionId = ids[id];
  const items = await who.ok(collectionRoutes.items, {
    params: { id: world.ids.shared },
    query: {},
  });
  const found = await who.ok(searchRoutes.search, { query: { q: "accounts", type: "question" } });
  const picker = await who.call(metadataRoutes.questions, {
    params: { id: ofSource(id) },
    query: {},
  });
  const buildOn: StructuredQuery = {
    type: "structured",
    version: 1,
    datasourceId: ofSource(id),
    source: { type: "question", questionId },
    stages: [{}],
  };
  return {
    run: await outcome(who, runRoutes.question, { params: { id: questionId }, body: {} }),
    listed: items.items.some((item) => item.id === questionId),
    found: found.items.some((item) => item.id === questionId),
    open: await outcome(who, questionRoutes.get, { params: { id: questionId } }),
    offered:
      picker.status === 200 &&
      (picker.body as { questions: { id: string }[] }).questions.some(
        (question) => question.id === questionId,
      ),
    build: await outcome(who, runRoutes.adHoc, { body: { query: buildOn } }),
    download: await outcome(who, runRoutes.downloadQuestion, {
      params: { id: questionId },
      body: { format: "csv", revision: 1 },
    }),
  };
}

type Judged = Awaited<ReturnType<typeof judged>>;
const ALL: Judged = {
  run: "ok",
  listed: true,
  found: true,
  open: "ok",
  offered: true,
  build: "ok",
  download: "ok",
};
/** What one may see and run as saved, but not build on. */
const VIEWS: Judged = { ...ALL, offered: false, build: "forbidden" };
/** What one may not read: answered as a question of one source whose table they may not read. */
const NOTHING: Judged = {
  run: "forbidden",
  listed: false,
  found: false,
  open: "forbidden",
  offered: false,
  build: "forbidden",
  download: "forbidden",
};

/**
 * | Person | Orders with accounts (Shop and Ledger) | Orders on the accounts question (Shop, built on Ledger's) | Accounts (Ledger alone) |
 * | --- | --- | --- | --- |
 * | admin, builder, regional | everything | everything | everything |
 * | viewer | runs, opens, downloads; may not build on it | the same | the same |
 * | shopOnly | nothing | nothing | nothing (building on it: no such source) |
 * | notAccounts | nothing | nothing | nothing |
 *
 * `found` is a search for "accounts", which "Orders with notes" does not match.
 */
type Person = Exclude<CombinedPerson, "analyst">;
const TABLE: Record<
  Person,
  Record<"withAccounts" | "withNotes" | "accounts" | "onAccounts", Judged>
> = {
  admin: { withAccounts: ALL, withNotes: { ...ALL, found: false }, accounts: ALL, onAccounts: ALL },
  builder: {
    withAccounts: ALL,
    withNotes: { ...ALL, found: false },
    accounts: ALL,
    onAccounts: ALL,
  },
  regional: {
    withAccounts: ALL,
    withNotes: { ...ALL, found: false },
    accounts: ALL,
    onAccounts: ALL,
  },
  viewer: {
    withAccounts: VIEWS,
    withNotes: { ...VIEWS, found: false },
    accounts: VIEWS,
    onAccounts: VIEWS,
  },
  shopOnly: {
    withAccounts: NOTHING,
    withNotes: NOTHING,
    // A data source they may not use answers as one that does not exist.
    accounts: { ...NOTHING, build: "not-found" },
    onAccounts: NOTHING,
  },
  notAccounts: {
    withAccounts: NOTHING,
    withNotes: { ...ALL, found: false },
    accounts: NOTHING,
    onAccounts: NOTHING,
  },
};

describe("a question over several data sources, judged on every input", () => {
  for (const [person, row] of Object.entries(TABLE) as [Person, (typeof TABLE)[Person]][]) {
    it(`for ${person}: running, listing, opening, building on, and downloading`, async () => {
      for (const [id, expected] of Object.entries(row) as [keyof typeof row, Judged][]) {
        expect([id, await judged(person, id)]).toEqual([id, expected]);
      }
    });
  }

  it("is let through a list's statement only where every table of every source is readable", async () => {
    const { services } = world.server;
    const listed = async (person: CombinedPerson) => {
      const me = await world.clients[person].me();
      const subject = await loadUserSubject(services.db, me.user.id, null);
      if (subject === null) throw new Error(`No ${person}.`);
      const checker = accessFor(services, subject);
      const where = sql`${await placeAllows(checker, "question", "view")} and ${await readsAllow(checker, "view")}`;
      const rows = rowsOfDb(
        await services.db.execute(
          sql`select ${questions.id}::text as id from ${questions} where ${where}`,
        ),
      );
      const found = new Set(rows.map((row) => String(row.id)));
      return (["withAccounts", "withNotes", "accounts", "onAccounts"] as const).filter((id) =>
        found.has(ids[id]),
      );
    };
    expect(await listed("builder")).toEqual([
      "withAccounts",
      "withNotes",
      "accounts",
      "onAccounts",
    ]);
    expect(await listed("viewer")).toEqual(["withAccounts", "withNotes", "accounts", "onAccounts"]);
    expect(await listed("shopOnly")).toEqual([]);
    expect(await listed("notAccounts")).toEqual(["withNotes"]);
  });

  it("keeps each table it reads at its own source, and what it is built on of any source", async () => {
    const rows = await world.server.services.db
      .select({ id: questions.id, readTables: questions.readTables, builtOn: questions.builtOn })
      .from(questions);
    const byId = new Map(rows.map((row) => [row.id, row]));
    expect(byId.get(ids.withAccounts)?.readTables).toEqual([
      { schema: null, table: "orders" },
      { datasourceId: world.ids.ledger, schema: "main", table: "accounts" },
    ]);
    expect(byId.get(ids.accounts)?.readTables).toEqual([{ schema: "main", table: "accounts" }]);
    expect(byId.get(ids.onAccounts)?.builtOn).toEqual([ids.accounts]);
    // One that follows a key at its own source, worked out with the metadata as the pipeline resolves it.
    const viaKey = await world.clients.admin.ok(questionRoutes.create, {
      body: {
        name: "Countries with accounts",
        collectionId: world.ids.shared,
        query: {
          ...world.table("shop", "orders"),
          stages: [
            {
              joins: [
                {
                  alias: "a",
                  strategy: "inner",
                  source: world.joined("ledger", "accounts"),
                  on: call("=", [col("customer_id"), col("customer_id", { join: "a" })]),
                },
              ],
              fields: [col("country", { via: ["customer_id"] }), col("tier", { join: "a" })],
            },
          ],
        },
      },
    });
    const [stored] = await world.server.services.db
      .select({ readTables: questions.readTables, readsBasis: questions.readsBasis })
      .from(questions)
      .where(eq(questions.id, viaKey.id));
    expect(stored?.readTables).toEqual([
      { schema: null, table: "orders" },
      { datasourceId: world.ids.ledger, schema: "main", table: "accounts" },
      { schema: null, table: "customers" },
    ]);
    expect(stored?.readsBasis?.resolved).toBe(true);
    const dependents = await world.clients.admin.ok(questionRoutes.dependents, {
      params: { id: ids.accounts },
    });
    expect(dependents.count).toBe(1);
  });

  it("shows as able to see its data only those who may read every input", async () => {
    const seeing = async (id: keyof typeof ids) => {
      const preview = await world.clients.admin.ok(questionRoutes.movePreview, {
        params: { id: ids[id] },
        query: { to: ids.open },
      });
      return preview.data;
    };
    // The first three by name, and more (Viewers, and administrators).
    const everyInput = { groups: ["Analysts", "Builders", "Regional"], others: true };
    const named = (data: Awaited<ReturnType<typeof seeing>>) =>
      data && { groups: data.groups.map((group) => group.name), others: data.others };
    expect(named(await seeing("withAccounts"))).toEqual(everyInput);
    expect(named(await seeing("onAccounts"))).toEqual(everyInput);
    expect(named(await seeing("withNotes"))).toEqual({
      groups: ["Analysts", "Builders", "NotAccounts"],
      others: true,
    });
  });

  it("never gives one person's combined answer to someone under another row policy", async () => {
    const { admin } = world.clients;
    const other = await world.server.addUser(admin, {
      email: "regional-two@example.com",
      name: "Regional two",
      groupIds: [world.groups.regional],
    });
    await changePerson(admin, (await other.me()).user.id, { attributes: { customer_ids: [3] } });
    const answer = async (who: TestClient) => {
      const response = await rawRequest(world.server, who, runRoutes.question, {
        params: { id: ids.withAccounts },
        body: {},
      });
      const events = (await response.text())
        .split("\n")
        .filter((line) => line.trim() !== "")
        .map((line) => JSON.parse(line) as RunEvent);
      const values = events.filter((event) => event.type === "result-values");
      const result = events.find((event) => event.type === "result");
      if (result?.type !== "result") throw new Error(JSON.stringify(events));
      const inputs = await world.server.services.db
        .select()
        .from(queryExecutionInputs)
        .where(eq(queryExecutionInputs.executionId, result.result.runId))
        .orderBy(asc(queryExecutionInputs.position));
      return {
        rows: result.result.rowCount,
        values: values.length,
        hits: inputs.map((input) => input.cacheHit),
      };
    };
    const everyone = await answer(world.clients.builder);
    const regional = await answer(world.clients.regional);
    const two = await answer(other);
    // All seven orders; three of customers 1 and 2 (two of 1 with one account each, one of 2); customer 3's one with two.
    expect([everyone.rows, regional.rows, two.rows]).toEqual([8, 3, 2]);
    // The orders are read again under the new person's own policy; the accounts, under none, are shared.
    expect(two.hits).toEqual([false, true]);
  });

  it("is refused while a question it is built on of another source is in the trash, and runs once it is back", async () => {
    const { admin } = world.clients;
    const current = await admin.ok(questionRoutes.get, { params: { id: ids.accounts } });
    const trashed = await admin.ok(questionRoutes.trash, {
      params: { id: ids.accounts },
      body: { revision: current.revision },
    });
    const refused = await outcome(world.clients.builder, runRoutes.question, {
      params: { id: ids.onAccounts },
      body: {},
    });
    expect(refused).toBe("conflict");
    await admin.ok(questionRoutes.restore, {
      params: { id: ids.accounts },
      body: { revision: trashed.revision },
    });
    expect(
      await outcome(world.clients.builder, runRoutes.question, {
        params: { id: ids.onAccounts },
        body: {},
      }),
    ).toBe("ok");
  });
});

describe("an agent's tools on a question over several data sources", () => {
  /** A tool's answer: `ok` with its structured content, or the refusal's code. */
  async function tool(client: Client, name: string, args: Record<string, unknown>) {
    const result = await client.callTool({ name, arguments: args });
    const value = structured(result);
    if (result.isError) return (value as { error: { code: string } }).error.code;
    return value;
  }
  let limited: Client;
  let unlimited: Client;
  beforeAll(async () => {
    await turnOnAgents(world.clients.admin, { results: "rows", rowsPerCall: 2_000 });
    const scopes: AgentScope[] = ["content:read", "data:read"];
    const shopOnly = await makeToken(world.clients.builder, scopes, {
      dataSourceIds: [world.ids.shop],
    });
    limited = await connect(world.server, shopOnly.secret);
    unlimited = await connect(
      world.server,
      (await makeToken(world.clients.builder, scopes)).secret,
    );
  });
  afterAll(async () => {
    await limited?.close();
    await unlimited?.close();
  });

  const composed = (): StructuredQuery => ({
    ...world.table("shop", "orders"),
    stages: [
      {
        joins: [
          {
            alias: "a",
            strategy: "inner",
            source: world.joined("ledger", "accounts"),
            on: call("=", [col("customer_id"), col("customer_id", { join: "a" })]),
          },
        ],
        aggregations: [{ name: "count", expr: call("count", []) }],
      },
    ],
  });

  it("checks and runs one as any other, within what the token may read", async () => {
    expect(await tool(unlimited, "check_query", { query: composed() })).toMatchObject({ ok: true });
    expect(await tool(unlimited, "run_query", { query: composed() })).toMatchObject({
      data: { rows: [[5]] },
    });
    expect(await tool(unlimited, "run_query", { questionId: ids.withAccounts })).toMatchObject({
      rowCount: 8,
    });
  });

  /** The statements taken in the day of a budget's counter (`token:…` or `person:…`). */
  const statementsOf = async (key: string) =>
    (
      await world.server.services.db
        .select({ statements: agentUsage.statements })
        .from(agentUsage)
        .where(eq(agentUsage.key, key))
    )[0]?.statements;
  /** The orders counted, of Shop alone. */
  const oneSource = (): StructuredQuery => ({
    ...world.table("shop", "orders"),
    stages: [{ aggregations: [{ name: "count", expr: call("count", []) }] }],
  });

  it("takes a statement of the day's budget for each input, as a run of one source takes one", async () => {
    const token = await makeToken(world.clients.builder, ["content:read", "data:read"]);
    const client = await connect(world.server, token.secret);
    const statements = () => statementsOf(`token:${token.id}`);
    try {
      await tool(client, "run_query", { query: composed() });
      expect(await statements()).toBe(2);
      await tool(client, "run_query", { query: oneSource() });
      expect(await statements()).toBe(3);
      // The cache answers both again, and each costs what it did: one statement, or one for
      // each input.
      expect(await tool(client, "run_query", { query: composed() })).toMatchObject({
        fromCache: true,
      });
      expect(await statements()).toBe(5);
      expect(await tool(client, "run_query", { query: oneSource() })).toMatchObject({
        fromCache: true,
      });
      expect(await statements()).toBe(6);
    } finally {
      await client.close();
    }
  });

  it("refuses a call whose inputs the token's budget cannot all hold, taking none of them", async () => {
    const before = await turnOnAgents(world.clients.admin);
    await turnOnAgents(world.clients.admin, {
      tokenBudget: { ...before.tokenBudget, statements: 3 },
    });
    const token = await makeToken(world.clients.builder, ["content:read", "data:read"]);
    const client = await connect(world.server, token.secret);
    const statements = () => statementsOf(`token:${token.id}`);
    const inputsRun = async () =>
      (await world.server.services.db.select().from(queryExecutionInputs)).length;
    try {
      expect(await tool(client, "run_query", { query: composed() })).toMatchObject({
        data: { rows: [[5]] },
      });
      expect(await statements()).toBe(2);
      const ran = await inputsRun();
      // One statement is left of three, and the call needs two: it takes neither.
      const refused = await client.callTool({
        name: "run_query",
        arguments: { query: composed() },
      });
      expect(structured(refused)).toMatchObject({
        error: {
          code: "rate-limited",
          message: expect.stringMatching(
            /^This token's budget of queries for the day has 1 left, and this query needs 2, one for each part it is read in\. It renews in /,
          ),
        },
      });
      expect(await inputsRun()).toBe(ran);
      expect(await statements()).toBe(2);
      // The one left is there for a run of one source.
      expect(await tool(client, "run_query", { query: oneSource() })).toMatchObject({
        data: { rows: [[expect.anything()]] },
      });
      expect(await statements()).toBe(3);
      const spent = await client.callTool({ name: "run_query", arguments: { query: oneSource() } });
      expect(structured(spent)).toMatchObject({
        error: {
          code: "rate-limited",
          message: expect.stringMatching(/^This token's budget of queries for the day is spent\./),
        },
      });
      expect(await statements()).toBe(3);
    } finally {
      await client.close();
      await turnOnAgents(world.clients.admin, { tokenBudget: before.tokenBudget });
    }
  });

  it("refuses a call whose inputs the person's budget cannot all hold, taking none from the token's", async () => {
    const before = await turnOnAgents(world.clients.admin);
    const me = await world.clients.analyst.me();
    const person = () => statementsOf(`person:${me.user.id}`);
    const taken = (await person()) ?? 0;
    await turnOnAgents(world.clients.admin, {
      personBudget: { ...before.personBudget, statements: taken + 3 },
    });
    const token = await makeToken(world.clients.analyst, ["content:read", "data:read"]);
    const client = await connect(world.server, token.secret);
    const statements = () => statementsOf(`token:${token.id}`);
    try {
      expect(await tool(client, "run_query", { query: composed() })).toMatchObject({
        data: { rows: [[5]] },
      });
      expect(await statements()).toBe(2);
      expect(await person()).toBe(taken + 2);
      const refused = await client.callTool({
        name: "run_query",
        arguments: { query: composed() },
      });
      expect(structured(refused)).toMatchObject({
        error: {
          code: "rate-limited",
          message: expect.stringMatching(
            /^Your budget of queries for the day has 1 left, and this query needs 2, /,
          ),
        },
      });
      expect(await statements()).toBe(2);
      expect(await person()).toBe(taken + 2);
      expect(await tool(client, "run_query", { query: oneSource() })).toMatchObject({
        data: { rows: [[expect.anything()]] },
      });
      expect(await statements()).toBe(3);
      expect(await person()).toBe(taken + 3);
    } finally {
      await client.close();
      await turnOnAgents(world.clients.admin, { personBudget: before.personBudget });
    }
  });

  it("checks a question of more inputs than one may have as refused, in the library's words", async () => {
    // Saved questions of Ledger's accounts, each its own input.
    const accounts = await Promise.all(
      Array.from({ length: 16 }, async (_, at) => {
        const saved = await world.clients.admin.ok(questionRoutes.create, {
          body: {
            name: `Accounts past ${-at}`,
            collectionId: world.ids.shared,
            query: {
              ...world.table("ledger", "accounts"),
              stages: [
                { filters: [call(">", [col("customer_id"), { type: "literal", value: -at }])] },
              ],
            },
          },
        });
        return saved.id;
      }),
    );
    const query: StructuredQuery = {
      ...composed(),
      stages: [
        {
          joins: accounts.map((questionId, at) => ({
            alias: `a${at}`,
            strategy: "left" as const,
            source: { type: "question" as const, questionId },
            on: call("=", [col("customer_id"), col("customer_id", { join: `a${at}` })]),
          })),
          aggregations: [{ name: "count", expr: call("count", []) }],
        },
      ],
    };
    const checked = await tool(unlimited, "check_query", { query });
    expect(JSON.stringify(checked)).toContain(tooManyInputs(17));
  });

  it("checks one in a sentence that names the data source it joins", async () => {
    const checked = await tool(unlimited, "check_query", { query: composed() });
    expect(checked).toMatchObject({
      ok: true,
      data: { sentence: "Count from Orders with matching Accounts from Ledger" },
    });
  });

  it("drafts one for the person, and refuses it to a token given one of its data sources", async () => {
    const scopes: AgentScope[] = ["content:read", "drafts:write"];
    const everywhere = await connect(
      world.server,
      (await makeToken(world.clients.builder, scopes)).secret,
    );
    const shopAlone = await connect(
      world.server,
      (await makeToken(world.clients.builder, scopes, { dataSourceIds: [world.ids.shop] })).secret,
    );
    try {
      const drafted = await tool(everywhere, "draft_question", {
        name: "Orders with accounts",
        query: composed(),
      });
      expect(drafted).toMatchObject({
        data: { sentence: expect.stringContaining("Accounts from Ledger") },
      });
      const { id } = (drafted as { draft: { id: string } }).draft;
      expect(await world.clients.builder.ok(draftRoutes.get, { params: { id } })).toMatchObject({
        kind: "question",
        query: composed(),
      });
      // Ledger's table is not there for the token, as a table of the question's own source it
      // may not see; nothing is saved.
      const before = (await world.clients.builder.ok(draftRoutes.list, {})).drafts.length;
      expect(
        await tool(shopAlone, "draft_question", {
          name: "Orders with accounts",
          query: composed(),
        }),
      ).toBe("invalid-query");
      expect((await world.clients.builder.ok(draftRoutes.list, {})).drafts).toHaveLength(before);
    } finally {
      await everywhere.close();
      await shopAlone.close();
    }
  });

  it("says in its tools' descriptions how a query joins another data source, and what it costs", async () => {
    const scopes: AgentScope[] = ["content:read", "data:read", "drafts:write"];
    const client = await connect(
      world.server,
      (await makeToken(world.clients.builder, scopes)).secret,
    );
    try {
      const { tools } = await client.listTools();
      const said = (name: string) => tools.find((listed) => listed.name === name)?.description;
      expect(said("check_query")).toContain(`"datasourceId":"<that data source's id>"`);
      expect(said("check_query")).toContain(`at most ${MAX_INPUTS} parts`);
      expect(said("check_query")).toContain("refused, never cut");
      expect(said("run_query")).toContain(
        "a statement of the day's budget, or one for each part it is read in",
      );
      expect(said("run_query")).toContain("all before any runs, or none");
      expect(said("run_query")).toContain("One the cache answers costs the same");
      expect(said("draft_question")).toContain("other data sources the person may run queries on");
      expect(said("describe_table")).toContain("a query of another data source may join it");
    } finally {
      await client.close();
    }
  });

  it("refuses one reading a source the token is not given", async () => {
    // Its table is not there for the token: as a table of the question's own source it may not see.
    const joined = await tool(limited, "run_query", { query: composed() });
    expect(joined).toBe("invalid-query");
    expect(await tool(limited, "run_query", { questionId: ids.withAccounts })).toBe("forbidden");
    const checked = await tool(limited, "check_query", { query: composed() });
    expect(checked).toMatchObject({ ok: false });
  });
});
