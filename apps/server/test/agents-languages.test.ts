import { DatabaseSync } from "node:sqlite";
import type { Client } from "@modelcontextprotocol/client";
import {
  type Connection,
  DEFAULT_STATEMENT_LIMIT,
  type Driver,
  type DriverValue,
  type RunHandle,
} from "@novi/connectors";
import {
  AUTO_VISUALIZATION,
  call,
  col,
  dashboardRoutes,
  datasourceRoutes,
  draftRoutes,
  EVERYONE_GROUP_ID,
  lit,
  metadataRoutes,
  NoviError,
  newId,
  permissionRoutes,
  questionRoutes,
  ROOT_COLLECTION_ID,
  SQLITE_FUNCTIONS,
} from "@novi/core";
import { type Dialect, type NativeLanguage, sqlite, sqlLanguage } from "@novi/sql";
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { rowsOf } from "../src/db/database.ts";
import { queryExecutions } from "../src/db/schema.ts";
import { connect, makeToken, structured, turnOnAgents } from "./support/agents.ts";
import { createTestServer, type TestClient, type TestServer } from "./support/server.ts";
import { listedTables } from "./support/tables.ts";

/**
 * The agents' tools and an engine's languages: two toy engines over
 * SQLite in memory, one taking SQL and a language of its own, and one
 * taking only its own language, with no dialect. What the tools say of a
 * data source, what they take and refuse, and how results are kept apart,
 * are read from the engines' declarations alone. So are the saved questions
 * the builder offers to build on.
 */

/** A language of the toys' own: written and bound as SQLite's SQL is, run as requests of its own kind. */
const toyLanguage: NativeLanguage = {
  id: "toyql",
  displayName: "ToyQL",
  syntax: { ...sqlite.syntax, tagKinds: ["value"] },
  target: sqlite,
};

/** SQLite's SQL under the toy's own id. */
const toyDialect: Dialect = { ...sqlite, id: "toy-two", displayName: "Toy SQL" };

/** How many visits the toys estimate; nothing asks for one, so they hold none. */
const VISITS = 20_123_456;

/**
 * A toy driver over sales held in SQLite in memory. It runs any request of
 * a kind it takes as SQLite's SQL, and answers each row with one more
 * column, `language`, saying the kind of request that ran it, so the same
 * text in two languages gives two answers.
 */
function toyDriver(
  id: string,
  options: { structured: boolean; kinds: readonly string[]; received: string[] },
): Driver {
  return {
    id,
    displayName: `Toy (${id})`,
    experimental: false,
    form: { sections: [{ controls: [{ key: "note", kind: "text", label: "Note" }] }] },
    defaultStatementLimit: DEFAULT_STATEMENT_LIMIT,
    statementLimitPerServer: false,
    capabilities: {
      structured: options.structured,
      native: true,
      schemas: false,
      foreignKeys: false,
      cancellation: "abandon",
      readOnly: "connection",
      binds: true,
      limits: { time: false, rows: false, bytes: false, read: false },
      billsByRead: false,
      resumesListing: false,
    },
    async connect(_config, context): Promise<Connection> {
      const db = new DatabaseSync(":memory:");
      for (const name of context.session.functions ?? []) {
        const scalar = SQLITE_FUNCTIONS.scalar[name];
        const aggregate = SQLITE_FUNCTIONS.aggregate[name];
        if (scalar) db.function(name, { deterministic: true }, scalar as never);
        else if (aggregate) db.aggregate(name, aggregate as never);
      }
      db.exec(
        "CREATE TABLE sales (region TEXT, amount REAL); INSERT INTO sales VALUES ('North', 10.5), ('South', 20), ('North', 4.5)",
      );
      return {
        async test() {
          return { version: "Toy 1" };
        },
        async *introspect() {
          yield [
            {
              schema: null,
              name: "sales",
              kind: "table" as const,
              description: null,
              rowEstimate: 3,
              columns: [
                ["region", "string", "TEXT"],
                ["amount", "float", "REAL"],
              ].map(([name, baseType, databaseType], position) => ({
                name: name as string,
                databaseType: databaseType as string,
                baseType: baseType as "string",
                temporalStorage: null,
                nullable: true,
                primaryKey: false,
                declaredPrimaryKey: false,
                position,
                description: null,
              })),
              foreignKeys: [],
              partitionKey: [],
              sortKey: [],
              mainTime: null,
            },
            {
              schema: null,
              name: "visits",
              kind: "table" as const,
              description: null,
              // Large, by the setting a new installation has, and kept by a time.
              rowEstimate: VISITS,
              columns: [
                {
                  name: "placed",
                  databaseType: "DATE",
                  baseType: "date" as const,
                  temporalStorage: "date" as const,
                  nullable: true,
                  primaryKey: false,
                  declaredPrimaryKey: false,
                  position: 0,
                  description: null,
                },
                {
                  name: "region",
                  databaseType: "TEXT",
                  baseType: "string" as const,
                  temporalStorage: null,
                  nullable: true,
                  primaryKey: false,
                  declaredPrimaryKey: false,
                  position: 1,
                  description: null,
                },
              ],
              foreignKeys: [],
              partitionKey: ["placed"],
              sortKey: [],
              mainTime: "placed",
            },
          ];
        },
        async run(request): Promise<RunHandle> {
          if (!options.kinds.includes(request.kind) || typeof request.text !== "string") {
            throw new NoviError("unsupported", "The toy does not run that.");
          }
          options.received.push(request.kind);
          const statement = db.prepare(request.text);
          statement.setReturnArrays(true);
          const params = Array.isArray(request.params) ? request.params : [];
          const rows = statement.all(...(params as never[])) as unknown as DriverValue[][];
          const columns = statement.columns().map((column, index) => ({
            name: column.name,
            databaseType: column.type ?? "",
            baseType:
              typeof rows[0]?.[index] === "number" ? ("float" as const) : ("string" as const),
          }));
          return {
            readAhead: () => ({ rows: 0, bytes: 0 }),
            columns: [
              ...columns,
              { name: "language", databaseType: "TEXT", baseType: "string" as const },
            ],
            engineId: null,
            batches: (async function* () {
              if (rows.length > 0) yield rows.map((row) => [...row, request.kind]);
              return { complete: true } as const;
            })(),
          };
        },
        async close() {
          db.close();
        },
      };
    },
  };
}

/** What every answer about a table says of its size. */
type Told = { large: boolean; mainTime: string | null; rowEstimate: number | null };

let server: TestServer;
let admin: TestClient;
let agent: Client;
const twoReceived: string[] = [];
const ownReceived: string[] = [];
let twoId: string;
let ownId: string;

beforeAll(async () => {
  server = await createTestServer({
    engines: [
      {
        driver: toyDriver("toy-two", {
          structured: true,
          kinds: ["sql", "toyql"],
          received: twoReceived,
        }),
        dialect: toyDialect,
        languages: [sqlLanguage(toyDialect), toyLanguage],
      },
      {
        driver: toyDriver("toy-own", {
          structured: false,
          kinds: ["toyql"],
          received: ownReceived,
        }),
        languages: [toyLanguage],
      },
    ],
  });
  admin = await server.setupAdmin();
  const add = async (name: string, engine: string) =>
    (
      await admin.ok(datasourceRoutes.create, {
        body: {
          name,
          engine,
          settings: {},
          access: "query",
          profiling: false,
          // Results are kept, so a run that met a kept one would not reach the engine.
          cacheTtlSeconds: 600,
        },
      })
    ).id;
  twoId = await add("Two languages", "toy-two");
  ownId = await add("Its own language", "toy-own");
  await server.services.jobs.runDue();
  await turnOnAgents(admin, { results: "rows" });
  const token = await makeToken(admin, [
    "data:read",
    "data:sql",
    "drafts:write",
    "content:publish",
  ]);
  agent = await connect(server, token.secret);
});

afterAll(async () => {
  await agent?.close();
  await server?.stop();
});

async function callOk(name: string, args: Record<string, unknown>) {
  const result = await agent.callTool({ name, arguments: args });
  if (result.isError) throw new Error(`${name} refused: ${JSON.stringify(result.content)}`);
  return structured(result);
}

async function callRefused(name: string, args: Record<string, unknown>) {
  const result = await agent.callTool({ name, arguments: args });
  expect(result.isError, `${name} should be refused`).toBe(true);
  return structured(result) as { error: { code: string }; data: { reason: string } };
}

const native = (datasourceId: string, text: string, language?: string) => ({
  type: "native",
  version: 1,
  datasourceId,
  ...(language === undefined ? {} : { language }),
  text,
  tags: [{ name: "region", kind: "value", type: "text" }],
});

const structuredQuery = (datasourceId: string) => ({
  type: "structured",
  version: 1,
  datasourceId,
  source: { type: "table", schema: null, table: "sales" },
  stages: [{ aggregations: [{ name: "n", expr: call("count", []) }] }],
});

const TEXT = "SELECT region, amount FROM sales WHERE region = {{region}} ORDER BY amount";

describe("what the tools say of a data source", () => {
  it("is its languages by the engine's own names, and whether questions can be built on it", async () => {
    const listed = (await callOk("list_data_sources", {})) as {
      data: { dataSources: { id: string }[] };
    };
    const byId = new Map(listed.data.dataSources.map((source) => [source.id, source]));
    expect(byId.get(twoId)).toMatchObject({
      structured: true,
      sql: true,
      languages: [
        { id: "sql", name: "SQL", variables: ["value", "field-filter"], optionalClauses: true },
        { id: "toyql", name: "ToyQL", variables: ["value"], optionalClauses: true },
      ],
    });
    expect(byId.get(ownId)).toMatchObject({
      structured: false,
      sql: true,
      languages: [{ id: "toyql", name: "ToyQL", variables: ["value"], optionalClauses: true }],
    });

    const sales = (await listedTables(admin, ownId)).find((table) => table.name === "sales");
    if (sales === undefined) throw new Error("Sync found no sales table.");
    const described = await callOk("describe_table", { tableId: sales.id });
    expect(described.engine).toEqual({
      name: "Toy (toy-own)",
      structured: false,
      languages: [{ id: "toyql", name: "ToyQL", variables: ["value"], optionalClauses: true }],
      sql: true,
      functions: [],
    });
  });
});

describe("whether a table is large", () => {
  it("is told where a question can be built on it, and not where its engine takes none", async () => {
    // Someone whose rows a policy limits, who is not told how many there are.
    const limited = await server.addUser(admin, {
      email: "north@example.com",
      name: "Nora North",
      groupIds: [],
    });
    for (const id of [twoId, ownId]) {
      const visits = (await listedTables(admin, id)).find((table) => table.name === "visits");
      if (visits === undefined) throw new Error("Sync found no visits table.");
      const params = { id };
      const { revision, grants } = await admin.ok(permissionRoutes.data, { params });
      await admin.ok(permissionRoutes.replaceData, {
        params,
        body: {
          revision,
          grants: [
            ...grants,
            {
              groupId: EVERYONE_GROUP_ID,
              datasourceId: id,
              scope: { kind: "table", tableId: visits.id },
              level: "query",
              rowPolicy: call("=", [col("region"), lit("North")]),
            },
          ],
        },
      });
      const secret = (await makeToken(limited, ["content:read"])).secret;
      const theirs = await connect(server, secret);
      try {
        const page = await limited.ok(metadataRoutes.table, { params: { id: visits.id } });
        const named = await limited.ok(metadataRoutes.tableFields, {
          params,
          body: { tableIds: [visits.id] },
        });
        const described = structured(
          await theirs.callTool({ name: "describe_table", arguments: { tableId: visits.id } }),
        ) as { data: { table: Told } };
        const listed = structured(
          await theirs.callTool({
            name: "list_tables",
            arguments: { dataSourceId: id, words: "visits" },
          }),
        ) as { data: { tables: Told[] } };
        const answers = [page, ...named.tables, described.data.table, ...listed.data.tables];
        const told = { large: id === twoId, mainTime: "placed", rowEstimate: null };
        expect(
          answers.map(({ large, mainTime, rowEstimate }) => ({ large, mainTime, rowEstimate })),
        ).toEqual([told, told, told, told]);
      } finally {
        await theirs.close();
      }
      // Nor an administrator, who reads the estimate beside it.
      const whole = await admin.ok(metadataRoutes.table, { params: { id: visits.id } });
      expect(whole).toMatchObject({ large: id === twoId, rowEstimate: VISITS });
      const changed = await admin.ok(metadataRoutes.updateTable, {
        params: { id: visits.id },
        body: { expected: whole, description: "Visits to the shop." },
      });
      expect(changed.large).toBe(id === twoId);
    }
  });
});

describe("a query written by hand", () => {
  it("runs in the language it names, its values bound; one naming none is in SQL", async () => {
    const before = ownReceived.length;
    const unnamed = await callRefused("run_query", {
      query: native(ownId, TEXT),
      parameters: { region: "North" },
    });
    expect(unnamed.data.reason).toBe(
      "This data source does not take questions written in “sql”. Write it in ToyQL.",
    );
    const first = await callOk("run_query", {
      query: native(ownId, TEXT, "toyql"),
      parameters: { region: "North" },
    });
    expect(first.data).toMatchObject({
      rows: [
        ["North", 4.5, "toyql"],
        ["North", 10.5, "toyql"],
      ],
    });
    expect(ownReceived.slice(before)).toEqual(["toyql"]);
    const checked = await callOk("check_query", { query: native(twoId, TEXT, "toyql") });
    expect(checked).toMatchObject({ ok: true });
  });

  it("is refused in a language its engine does not take, in the pipeline's words, and nothing runs", async () => {
    const before = [twoReceived.length, ownReceived.length];
    const words =
      "This data source does not take questions written in “nope”. Write it in SQL or ToyQL.";
    const checked = await callOk("check_query", { query: native(twoId, TEXT, "nope") });
    expect(checked).toMatchObject({ ok: false, data: { problems: [{ message: words }] } });
    const ran = await callRefused("run_query", {
      query: native(twoId, TEXT, "nope"),
      parameters: { region: "North" },
    });
    expect(ran).toMatchObject({ error: { code: "unsupported" }, data: { reason: words } });
    // A language another engine takes is not this one's.
    const sql = await callRefused("run_query", {
      query: native(ownId, TEXT, "sql"),
      parameters: { region: "North" },
    });
    expect(sql.data.reason).toBe(
      "This data source does not take questions written in “sql”. Write it in ToyQL.",
    );
    expect([twoReceived.length, ownReceived.length]).toEqual(before);
  });
});

describe("a question built without writing a query, on an engine with no dialect", () => {
  it("is refused with what to write it in, by check_query and run_query, and nothing runs", async () => {
    const before = ownReceived.length;
    const words =
      "This data source cannot run questions built without SQL. Write the question in ToyQL, which its engine takes.";
    const checked = await callOk("check_query", { query: structuredQuery(ownId) });
    expect(checked).toMatchObject({ ok: false, data: { problems: [{ message: words }] } });
    const ran = await callRefused("run_query", { query: structuredQuery(ownId) });
    expect(ran).toMatchObject({ error: { code: "unsupported" }, data: { reason: words } });
    expect(ownReceived.length).toBe(before);
  });
});

describe("the same text in two languages", () => {
  it("is two runs and two answers, each kept apart from the other", async () => {
    const before = twoReceived.length;
    const run = async (language?: string) =>
      (await callOk("run_query", {
        query: native(twoId, TEXT, language),
        parameters: { region: "South" },
      })) as { data: { rows: unknown[][] } };
    const inSql = await run();
    const keptSql = await run("sql");
    const inToyql = await run("toyql");
    const keptToyql = await run("toyql");
    expect(inSql.data.rows).toEqual([["South", 20, "sql"]]);
    expect(inToyql.data.rows).toEqual([["South", 20, "toyql"]]);
    // A second run in each language met the first's kept result: two statements reached the engine.
    expect(keptSql.data.rows).toEqual(inSql.data.rows);
    expect(keptToyql.data.rows).toEqual(inToyql.data.rows);
    expect(twoReceived.slice(before)).toEqual(["sql", "toyql"]);
    // Recorded as runs: each language's first reached the engine, its second met what was kept.
    const runs = await server.services.db
      .select({ cacheHit: queryExecutions.cacheHit })
      .from(queryExecutions)
      .where(eq(queryExecutions.datasourceId, twoId));
    expect(runs.slice(-4).map((each) => each.cacheHit)).toEqual([false, true, false, true]);
  });
});

describe("a question written by hand, drafted", () => {
  it("keeps its language, and one its engine does not take is refused", async () => {
    const query = native(ownId, TEXT, "toyql");
    const drafted = (await callOk("draft_question", { name: "Sales in ToyQL", query })) as {
      draft: { id: string };
    };
    const draft = await admin.ok(draftRoutes.get, { params: { id: drafted.draft.id } });
    expect(draft).toMatchObject({ kind: "question", query: { type: "native", language: "toyql" } });

    // One drafted naming no language is kept naming SQL, the language it is in.
    const unnamed = (await callOk("draft_question", {
      name: "Sales in SQL",
      query: native(twoId, TEXT),
    })) as { draft: { id: string } };
    const [kept] = rowsOf(
      await server.services.db.execute(
        sql`select document->'query'->>'language' as language from drafts where id = ${unnamed.draft.id}::uuid`,
      ),
    );
    expect(kept).toEqual({ language: "sql" });

    const refused = await callRefused("draft_question", {
      name: "Sales in SQL",
      query: native(ownId, TEXT, "sql"),
    });
    expect(refused.data.reason).toBe(
      "This data source does not take questions written in “sql”. Write it in ToyQL.",
    );
  });
});

describe("a dashboard's own question written by hand, drafted and published", () => {
  it("keeps its language", async () => {
    const questionId = newId();
    const drafted = (await callOk("draft_dashboard", {
      name: "Sales by hand",
      cards: [{ id: newId(), tabId: null, kind: "question", questionId, x: 0, y: 0, w: 6, h: 4 }],
      questions: [
        {
          id: questionId,
          name: "Northern sales",
          description: null,
          query: { ...native(twoId, "SELECT region, amount FROM sales", "toyql"), tags: [] },
          visualization: AUTO_VISUALIZATION,
        },
      ],
    })) as { draft: { id: string } };
    const published = (await callOk("publish_draft", {
      draftId: drafted.draft.id,
      change: "Sales written in ToyQL.",
    })) as { published: { id: string } };
    const dashboard = await admin.ok(dashboardRoutes.get, {
      params: { id: published.published.id },
    });
    expect(dashboard.questions.map((question) => question.query)).toMatchObject([
      { type: "native", language: "toyql" },
    ]);
  });
});

describe("saved questions offered to build on", () => {
  it("are those written in the engine's SQL, and none on an engine with no dialect", async () => {
    const save = (name: string, datasourceId: string, language?: string) =>
      admin.ok(questionRoutes.create, {
        body: {
          name,
          collectionId: ROOT_COLLECTION_ID,
          query: {
            type: "native" as const,
            version: 1 as const,
            datasourceId,
            ...(language === undefined ? {} : { language }),
            text: "SELECT region FROM sales",
            tags: [],
          },
        },
      });
    await save("Naming none", twoId);
    await save("In SQL", twoId, "sql");
    await save("In ToyQL", twoId, "toyql");
    await save("Only ToyQL", ownId, "toyql");
    const offered = async (id: string) =>
      (await admin.ok(metadataRoutes.questions, { params: { id }, query: {} })).questions.map(
        (question) => question.name,
      );
    // A question in ToyQL is not embedded in SQL, so nothing is built on it.
    expect(await offered(twoId)).toEqual(["In SQL", "Naming none"]);
    expect(await offered(ownId)).toEqual([]);
  });
});
