import type { Client } from "@modelcontextprotocol/client";
import * as api from "@novi/core";
import {
  AUTO_VISUALIZATION,
  call,
  dashboardRoutes,
  datasourceRoutes,
  metadataRoutes,
  newId,
  questionRoutes,
  type RouteContract,
  type RouteInput,
  type StructuredQuery,
} from "@novi/core";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";
import { rowsOf } from "../src/db/database.ts";
import { connect, makeToken, structured, turnOnAgents } from "./support/agents.ts";
import { allowing, askedOf, registerApp, requestOf, SITE } from "./support/app-client.ts";
import { buildSampleWorld, type SampleWorld } from "./support/sample-world.ts";
import { tableIdOf } from "./support/tables.ts";

/**
 * A data source, or a table or field of one, that the caller may not use
 * answers as an id that names nothing: access is decided before the source
 * is looked for, so neither its existence nor its engine is told. For a
 * token limited to other sources, for a person with no grant on it through
 * any token, and for that person on the app's own routes.
 *
 * Nothing here is a list someone must remember to extend: every route
 * contract of the API and every tool an agent may call is walked, and each
 * that takes a data source's, table's, or field's id (in its path, its
 * query, or its body) is asked with one of each. One added later is found
 * the same way, and the walk refuses to pass until it has a request to
 * ask it with.
 */

const NOTHING = "00000000-0000-7000-8000-00000000dead";
/** A card of a dashboard's draft, and the question it would make: the same in every request. */
const DRAFT_CARD = newId();
const DRAFT_QUESTION = newId();
/** What two answers to one app's request to connect name. */
const connectTickets: string[] = [];

let world: SampleWorld;
/** A source the analyst may query, outside the token limited to Shop. */
let other = "";
/** A table of it. */
let otherOrders = "";
/** A source the analyst has no grant on, a table of it, and a field of that table. */
let closed = "";
let closedOrders = "";
let closedField = "";
/** The analyst's own collection, question, and dashboard, for routes that make or change one. */
let analystPersonal = "";
let ownQuestion = { id: "", revision: 1 };
let ownDashboard = { id: "", revision: 1 };
let onShop: Client;
let unlimited: Client;

const counted = (datasourceId: string): StructuredQuery => ({
  ...world.table("orders"),
  datasourceId,
  stages: [{ aggregations: [{ name: "count", expr: call("count", []) }] }],
});
const native = (datasourceId: string, language = "sql") => ({
  type: "native" as const,
  version: 1 as const,
  datasourceId,
  language,
  text: "SELECT 1",
  tags: [],
});

beforeAll(async () => {
  world = await buildSampleWorld({ env: { NOVI_SITE_URL: SITE } });
  const { admin, analyst } = world.clients;
  await turnOnAgents(admin, { results: "rows" });
  for (const [name, access] of [
    ["Other", "query"],
    ["Closed", "none"],
  ] as const) {
    const made = await admin.ok(datasourceRoutes.create, {
      body: { name, engine: "sqlite", settings: { path: world.samplePath }, access },
    });
    await world.server.services.jobs.runDue();
    const orders = await tableIdOf(admin, made.id, "orders");
    if (name === "Other") [other, otherOrders] = [made.id, orders];
    else [closed, closedOrders] = [made.id, orders];
  }
  const [field] = rowsOf(
    await world.server.services.db.execute(
      sql`select id::text as id from fields where table_id = ${closedOrders}::uuid limit 1`,
    ),
  );
  closedField = String(field?.id);
  const { query } = requestOf(await registerApp(world.server));
  for (let index = 0; index < 2; index++) {
    connectTickets.push((await askedOf(world.server, analyst, query)).ticket);
  }
  const personal = (await analyst.me()).user.personalCollectionId;
  analystPersonal = personal;
  const question = await analyst.ok(questionRoutes.create, {
    body: { name: "Mine", collectionId: personal, query: world.table("orders") },
  });
  ownQuestion = { id: question.id, revision: question.revision };
  const dashboard = await analyst.ok(dashboardRoutes.create, {
    body: { name: "Mine", collectionId: personal },
  });
  ownDashboard = { id: dashboard.id, revision: dashboard.revision };
  const all = ["data:read", "data:sql", "drafts:write"] as const;
  onShop = await connect(
    world.server,
    (await makeToken(analyst, [...all], { dataSourceIds: [world.ids.source] })).secret,
  );
  unlimited = await connect(world.server, (await makeToken(analyst, [...all])).secret);
});

afterAll(async () => {
  await onShop?.close();
  await unlimited?.close();
  await world?.stop();
});

const answer = async (client: Client, name: string, args: Record<string, unknown>) =>
  JSON.stringify(structured(await client.callTool({ name, arguments: args })));

/** The ids a request names: a data source's, one of its tables', one of that table's fields'. */
interface Named {
  source: string;
  table: string;
  field: string;
}

/** Where a request names a source, a table, or a field, by key, in its query or body. */
const NAMING_KEYS = /"(datasourceId|dataSourceId|dataSourceIds|tableId|tableIds|fieldId)"/;

/** The kind of id a path parameter is, by the segment before it. */
const PATH_NAMES: Record<string, keyof Named> = {
  datasources: "source",
  data: "source",
  tables: "table",
  fields: "field",
};

/** A request's input as JSON Schema text, to look for the keys that name a source in it. */
const schemaText = (schema: unknown) =>
  schema === undefined
    ? ""
    : JSON.stringify(z.toJSONSchema(schema as z.ZodType, { unrepresentable: "any", io: "input" }));

/** Each way a tool takes a source or a table: one argument list or more per tool. */
const TOOL_SAMPLES: Record<string, [string, (named: Named) => Record<string, unknown>][]> = {
  list_tables: [["", (named) => ({ dataSourceId: named.source })]],
  describe_table: [["", (named) => ({ tableId: named.table })]],
  check_query: [
    ["built", (named) => ({ query: counted(named.source) })],
    ["SQL", (named) => ({ query: native(named.source) })],
    [
      "in a language the engine does not take",
      (named) => ({ query: native(named.source, "influxql") }),
    ],
  ],
  run_query: [
    ["built", (named) => ({ query: counted(named.source) })],
    ["SQL", (named) => ({ query: native(named.source) })],
  ],
  draft_question: [["", (named) => ({ name: "x", query: counted(named.source) })]],
  draft_dashboard: [
    [
      "with its own question",
      (named) => {
        const id = `${named.source.slice(0, 24)}aaaaaaaaaaaa`;
        return {
          name: "x",
          cards: [
            { id: newId(), tabId: null, kind: "question", questionId: id, x: 0, y: 0, w: 6, h: 4 },
          ],
          questions: [
            {
              id,
              name: "q",
              description: null,
              query: counted(named.source),
              visualization: AUTO_VISUALIZATION,
            },
          ],
        };
      },
    ],
  ],
};

/** Every tool that takes a source, a table, or a query, with each way it is asked. */
function toolCases(): [string, string, (named: Named) => Record<string, unknown>][] {
  const tools = world.server.services.tools;
  const out: [string, string, (named: Named) => Record<string, unknown>][] = [];
  for (const tool of tools.list()) {
    if (!NAMING_KEYS.test(JSON.stringify(tools.jsonSchemas(tool).input))) continue;
    const samples = TOOL_SAMPLES[tool.name];
    if (!samples) {
      throw new Error(
        `The tool ${tool.name} takes a data source, table, or query: give it arguments in TOOL_SAMPLES.`,
      );
    }
    for (const [variant, args] of samples) {
      out.push([variant ? `${tool.name}, ${variant}` : tool.name, tool.name, args]);
    }
  }
  return out;
}

describe("a source outside a token's limit", () => {
  it("answers every tool as for an id that names nothing", async () => {
    const cases = toolCases();
    expect(cases.length).toBeGreaterThanOrEqual(9);
    for (const [what, tool, args] of cases) {
      const outside = await answer(
        onShop,
        tool,
        args({ source: other, table: otherOrders, field: NOTHING }),
      );
      expect(outside).not.toMatch(/"rows":\[\[/);
      expect({ what, answer: outside }).toEqual({
        what,
        answer: await answer(
          onShop,
          tool,
          args({ source: NOTHING, table: NOTHING, field: NOTHING }),
        ),
      });
    }
  });
});

/**
 * A route's request naming `named`, beyond the ids in its path; `made`
 * names the keys whose values are what the request itself makes (a new
 * token's id and text), which differ between any two answers.
 */
type Sample = (named: Named) => { query?: unknown; body?: unknown; made?: string[] };

/**
 * What to send each route that takes a source, a table, or a field in its
 * query or body, by method and path. A route of the user's whose input
 * needs more than its path is refused by the walk until it has one here.
 */
const ROUTE_SAMPLES: Record<string, Sample> = {
  "POST /api/v1/me/tokens": (named) => ({
    // Making a token asks for the person's password again (the sample world's people's).
    body: {
      name: "Limited",
      scopes: ["data:read"],
      dataSourceIds: [named.source],
      password: "a good password",
    },
    made: ["id", "secret"],
  }),
  // A ticket each: the first answer to one is the only one it takes.
  "POST /api/v1/agents/connect/answer": (named) => ({
    body: {
      ticket: named.source === closed ? connectTickets[0] : connectTickets[1],
      allow: allowing(world.clients.analyst, { dataSourceIds: [named.source] }),
    },
    made: ["location"],
  }),
  "POST /api/v1/dashboards": (named) => ({
    body: {
      collectionId: analystPersonal,
      name: "Mine",
      description: null,
      parameters: [],
      tabs: [],
      cards: [
        {
          id: DRAFT_CARD,
          tabId: null,
          kind: "question",
          questionId: DRAFT_QUESTION,
          x: 0,
          y: 0,
          w: 6,
          h: 4,
        },
      ],
      questions: [
        {
          id: DRAFT_QUESTION,
          name: "q",
          description: null,
          query: counted(named.source),
          visualization: AUTO_VISUALIZATION,
        },
      ],
    },
  }),
  "POST /api/v1/collections/:id/dashboard-run": (named) => ({
    body: {
      cardIds: [DRAFT_CARD],
      draft: {
        parameters: [],
        cards: [
          { id: DRAFT_CARD, questionId: DRAFT_QUESTION, query: counted(named.source), wiring: [] },
        ],
      },
    },
  }),
  "PUT /api/v1/dashboards/:id": (named) => {
    const id = `${named.source.slice(0, 24)}bbbbbbbbbbbb`;
    return {
      body: {
        revision: ownDashboard.revision,
        name: "Mine",
        description: null,
        parameters: [],
        tabs: [],
        cards: [
          { id: newId(), tabId: null, kind: "question", questionId: id, x: 0, y: 0, w: 6, h: 4 },
        ],
        questions: [
          {
            id,
            name: "q",
            description: null,
            query: counted(named.source),
            visualization: AUTO_VISUALIZATION,
          },
        ],
      },
    };
  },
  "POST /api/v1/dashboards/:id/run": (named) => ({
    // The analyst's own dashboard, run as a draft whose one card is a query of the source.
    body: {
      cardIds: [DRAFT_CARD],
      draft: {
        parameters: [],
        cards: [
          { id: DRAFT_CARD, questionId: DRAFT_QUESTION, query: counted(named.source), wiring: [] },
        ],
      },
    },
  }),
  "POST /api/v1/questions": (named) => ({
    body: { name: "x", collectionId: analystPersonal, query: counted(named.source) },
  }),
  "PATCH /api/v1/questions/:id": (named) => ({
    body: { revision: ownQuestion.revision, query: counted(named.source) },
  }),
  "POST /api/v1/queries/run": (named) => ({ body: { query: counted(named.source) } }),
  "POST /api/v1/queries/download": (named) => ({
    body: { query: counted(named.source), format: "csv" },
  }),
  "POST /api/v1/queries/sql": (named) => ({ body: { query: counted(named.source) } }),
  "POST /api/v1/queries/window": (named) => ({
    body: {
      query: counted(named.source),
      view: { version: 1, sort: [] },
      window: { part: "rows", parent: [], after: null, skip: 0, limit: 10 },
      reading: null,
    },
  }),
  "POST /api/v1/datasources/:id/tables/fields": (named) => ({
    body: { tableIds: [named.table] },
  }),
};

/** Ids in a path that are not a source's, a table's, or a field's: the analyst's own things. */
const OTHER_PARAMS: Record<string, () => string> = {
  "/api/v1/dashboards/:id": () => ownDashboard.id,
  "/api/v1/dashboards/:id/run": () => ownDashboard.id,
  "/api/v1/collections/:id/dashboard-run": () => analystPersonal,
  "/api/v1/questions/:id": () => ownQuestion.id,
};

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

/** The kind of each `:name` segment of a path that names a source, a table, or a field. */
function namedParams(path: string): Record<string, keyof Named> {
  const segments = path.split("/");
  const out: Record<string, keyof Named> = {};
  for (const [index, segment] of segments.entries()) {
    if (!segment.startsWith(":")) continue;
    const kind = PATH_NAMES[segments[index - 1] ?? ""];
    if (kind) out[segment.slice(1)] = kind;
  }
  return out;
}

/** Each route that takes a source, a table, or a field, with how to ask it naming `named`. */
function routeCases(): [
  string,
  RouteContract,
  (named: Named) => RouteInput<RouteContract>,
  readonly string[],
][] {
  const out: [
    string,
    RouteContract,
    (named: Named) => RouteInput<RouteContract>,
    readonly string[],
  ][] = [];
  for (const route of everyRoute()) {
    const inPath = namedParams(route.path);
    const inInput = NAMING_KEYS.test(schemaText(route.query) + schemaText(route.body));
    if (Object.keys(inPath).length === 0 && !inInput) continue;
    const key = `${route.method} ${route.path}`;
    const sample = ROUTE_SAMPLES[key];
    // An administrator's route refuses everyone else before reading anything they send.
    const theirs = route.access !== "admin";
    if (!sample && theirs && (inInput || route.body !== undefined)) {
      throw new Error(
        `The route ${key} takes a data source, table, or field: give it a request in ROUTE_SAMPLES.`,
      );
    }
    out.push([
      key,
      route,
      (named) => {
        const params: Record<string, string> = {};
        for (const name of route.path.split("/").filter((part) => part.startsWith(":"))) {
          const kind = inPath[name.slice(1)];
          const other = OTHER_PARAMS[route.path];
          params[name.slice(1)] = kind ? named[kind] : other ? other() : NOTHING;
        }
        const extra = sample?.(named) ?? {};
        const body = extra.body ?? (route.body !== undefined ? {} : undefined);
        return {
          ...(Object.keys(params).length > 0 ? { params } : {}),
          ...(route.query !== undefined ? { query: extra.query ?? {} } : {}),
          ...(body !== undefined ? { body } : {}),
        } as RouteInput<RouteContract>;
      },
      sample?.({ source: NOTHING, table: NOTHING, field: NOTHING }).made ?? [],
    ]);
  }
  return out;
}

/** Headers that differ between any two answers, whatever they are to. */
const PER_ANSWER = new Set(["date", "set-cookie", "x-request-id"]);

/**
 * What an answer tells, with what is the request's own set aside: the ids
 * it named, a run's id, and the values of the keys `made` names.
 */
function told(
  result: { status: number; body: unknown; headers: Headers },
  named: Named,
  made: readonly string[] = [],
): { status: number; body: string; headers: [string, string][] } {
  let body = JSON.stringify(result.body).replace(/runId\\?":\\?"[^"\\]+/g, "runId");
  for (const [kind, id] of Object.entries(named)) body = body.split(id).join(`<${kind}>`);
  for (const key of made)
    body = body.replace(new RegExp(`"${key}":"[^"]*"`, "g"), `"${key}":"<made>"`);
  const headers = [...result.headers.entries()].filter(([name]) => !PER_ANSWER.has(name));
  return { status: result.status, body, headers };
}

describe("a source the person has no grant on", () => {
  it("answers every tool as for an id that names nothing", async () => {
    for (const [what, tool, args] of toolCases()) {
      expect({
        what,
        answer: await answer(
          unlimited,
          tool,
          args({ source: closed, table: closedOrders, field: closedField }),
        ),
      }).toEqual({
        what,
        answer: await answer(
          unlimited,
          tool,
          args({ source: NOTHING, table: NOTHING, field: NOTHING }),
        ),
      });
    }
  });

  it("answers every route that takes one as for an id that names nothing", async () => {
    const { analyst } = world.clients;
    const cases = routeCases();
    // The walk finds what the API has: the routes the person may call among them.
    for (const route of [
      metadataRoutes.questions,
      metadataRoutes.tableList,
      metadataRoutes.table,
      api.runRoutes.adHoc,
      api.runRoutes.fieldValues,
      datasourceRoutes.update,
    ]) {
      expect(cases.map(([key]) => key)).toContain(`${route.method} ${route.path}`);
    }
    for (const [key, route, input, made] of cases) {
      const closedIds = { source: closed, table: closedOrders, field: closedField };
      const nothing = { source: NOTHING, table: NOTHING, field: NOTHING };
      const seen = await analyst.call(route, input(closedIds));
      const none = await analyst.call(route, input(nothing));
      // Not refused for its shape: the request reached what decides.
      if (route.access !== "admin") {
        expect({ key, body: none.body }).not.toMatchObject({
          body: { error: { code: "invalid-request", details: { issues: expect.anything() } } },
        });
      }
      expect({ key, ...told(seen, closedIds, made) }).toEqual({
        key,
        ...told(none, nothing, made),
      });
    }
  });
});
