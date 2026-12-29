import {
  call,
  col,
  datasourceRoutes,
  holds,
  lit,
  ROOT_COLLECTION_ID,
  type StructuredQuery,
} from "@novi/core";
import { mysql, postgres } from "@novi/sql";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";
import { builtinTools } from "../src/agents/builtin.ts";
import { callTool, createToolRegistry, defineTool } from "../src/agents/registry.ts";
import { readAgentSettings } from "../src/agents/settings.ts";
import { agentUsage, auditEvents } from "../src/db/schema.ts";
import { verifyAccessToken } from "../src/identity/access-tokens.ts";
import {
  connect,
  HERE,
  initializeMessage,
  makeToken,
  rawMcp,
  structured,
  turnOnAgents,
} from "./support/agents.ts";
import {
  type CountingState,
  countingState,
  createCountingDriver,
} from "./support/counting-driver.ts";
import { createTestServer, ORIGIN, type TestClient, type TestServer } from "./support/server.ts";
import { waitFor } from "./support/waiting.ts";

/**
 * Adding a tool: its own definition and one registration, served at once
 * with its schemas, its scope, and the registry's checks. And what the
 * endpoint does with a call the client stops, a body too large, and a body
 * that is not JSON.
 */

/** A tool of a build's own: who the token acts for, and what it may do. */
const whoAmI = defineTool({
  name: "who_am_i",
  title: "Who am I",
  description: "Says whom this token acts for, and what it may do.",
  scope: "content:read",
  discloses: "metadata",
  effects: { readOnly: true, idempotent: true },
  input: z.strictObject({}),
  output: z.strictObject({
    data: z.strictObject({
      name: holds("name", z.string()),
      scopes: holds("structure", z.array(z.string())),
    }),
  }),
  async handler(context) {
    return {
      data: {
        name: context.subject.name,
        scopes: [...context.subject.invocation.scopes],
      },
    };
  },
});

/** A tool that answers against its own contract. */
const broken = defineTool({
  name: "broken",
  title: "Broken",
  description: "Answers what its contract does not allow.",
  scope: "content:read",
  discloses: "metadata",
  effects: { readOnly: true, idempotent: true },
  input: z.strictObject({}),
  output: z.strictObject({ data: z.strictObject({ count: z.number() }) }),
  async handler() {
    return { data: { count: "many" } } as never;
  },
});

let server: TestServer;
let admin: TestClient;
let source: CountingState;
let datasourceId: string;
const mysqlSource = countingState(5);
let mysqlSourceId: string;

beforeAll(async () => {
  source = countingState(5);
  const tools = createToolRegistry(builtinTools());
  tools.register(whoAmI);
  tools.register(broken);
  server = await createTestServer({
    engines: [
      { driver: createCountingDriver(source), dialect: postgres },
      // MySQL's dialect over a source that counts what reaches it: the compiler's refusals.
      { driver: createCountingDriver(mysqlSource, "counting-mysql"), dialect: mysql },
    ],
    tools,
  });
  admin = await server.setupAdmin();
  const created = await admin.ok(datasourceRoutes.create, {
    body: {
      name: "Warehouse",
      engine: "counting",
      settings: { host: "warehouse" },
      access: "query",
      profiling: false,
      cacheTtlSeconds: 300,
    },
  });
  datasourceId = created.id;
  const onMysql = await admin.ok(datasourceRoutes.create, {
    body: {
      name: "Shop",
      engine: "counting-mysql",
      settings: { host: "shop" },
      access: "query",
      profiling: false,
    },
  });
  mysqlSourceId = onMysql.id;
  await server.services.jobs.runDue();
  await turnOnAgents(admin, { results: "rows" });
});

afterAll(async () => {
  await server?.stop();
});

describe("a tool added by a build", () => {
  it("is offered and answers, checked against its contract", async () => {
    const token = await makeToken(admin, []);
    const client = await connect(server, token.secret);
    const listed = await client.listTools();
    const tool = listed.tools.find((each) => each.name === "who_am_i");
    expect(tool).toMatchObject({ title: "Who am I", annotations: { readOnlyHint: true } });
    const result = await client.callTool({ name: "who_am_i", arguments: {} });
    expect(structured(result)).toEqual({ data: { name: "Ada Admin", scopes: ["content:read"] } });

    const refused = await client.callTool({ name: "broken", arguments: {} });
    expect(refused.isError).toBe(true);
    expect(structured(refused)).toMatchObject({ error: { code: "internal" } });
    expect(
      server.logs.lines.some((line) => String(line.msg).includes("does not match its contract")),
    ).toBe(true);
    await client.close();
  });

  it("is refused a name taken or not of the form", () => {
    const tools = createToolRegistry(builtinTools());
    expect(() => tools.register({ ...whoAmI, name: "find_content" })).toThrow(/already/);
    expect(() => tools.register({ ...whoAmI, name: "Who Am I" })).toThrow(/lower-case/);
  });
});

describe("what the compiler refuses", () => {
  it("is told by check_query and run_query in its own words, and nothing runs", async () => {
    const token = await makeToken(admin, ["data:read"]);
    const client = await connect(server, token.secret);
    const orders = { type: "table", schema: "public", table: "orders" };
    const full = {
      type: "structured",
      version: 1,
      datasourceId: mysqlSourceId,
      source: orders,
      stages: [
        {
          joins: [
            {
              alias: "o",
              source: orders,
              strategy: "full",
              // The counting source supplies no character set. Use an
              // expression so this tests the join strategy in isolation.
              on: call("=", [col("region"), call("lower", [col("region", { join: "o" })])]),
            },
          ],
        },
      ],
    };
    const problem = {
      path: "stages[0].joins[0]",
      message: "MySQL cannot do a full join.",
      severity: "error",
    };
    const checked = await client.callTool({ name: "check_query", arguments: { query: full } });
    expect(structured(checked)).toMatchObject({ ok: false, data: { problems: [problem] } });
    const ran = await client.callTool({ name: "run_query", arguments: { query: full } });
    expect(ran.isError).toBe(true);
    expect(structured(ran)).toMatchObject({
      error: { code: "unsupported" },
      data: { reason: problem.message, problems: [problem] },
    });
    expect(mysqlSource.received).toEqual([]);
    await client.close();
  });
});

describe("publishing into the root collection of a new installation", () => {
  it("needs a token limited to it, though everyone may save there", async () => {
    const bea = await server.addUser(admin, { email: "bea@example.com", name: "Bea" });
    const query = {
      type: "structured",
      version: 1,
      datasourceId,
      source: { type: "table", schema: "public", table: "orders" },
      stages: [{ aggregations: [{ name: "count", expr: call("count", []) }] }],
    };
    const publishInRoot = async (limits: { collectionIds?: string[] }) => {
      const token = await makeToken(bea, ["drafts:write", "content:publish"], limits);
      const client = await connect(server, token.secret);
      const drafted = structured(
        await client.callTool({
          name: "draft_question",
          arguments: { name: `Orders ${token.id}`, query, collectionId: ROOT_COLLECTION_ID },
        }),
      ) as { draft: { id: string } };
      const published = structured(
        await client.callTool({
          name: "publish_draft",
          arguments: { draftId: drafted.draft.id, change: "Counts orders." },
        }),
      );
      await client.close();
      return published;
    };
    // Bea may save into the root herself: a draft there is hers to open and save.
    expect(await publishInRoot({})).toMatchObject({ error: { code: "forbidden" } });
    expect(await publishInRoot({ collectionIds: [ROOT_COLLECTION_ID] })).toMatchObject({
      published: { kind: "question" },
    });
  });
});

describe("a call through the registry", () => {
  it("counts against the budgets even when refused for its name or its input", async () => {
    const token = await makeToken(admin, []);
    const verified = await verifyAccessToken(server.services, token.secret, HERE);
    const invocation = verified?.subject.invocation;
    if (!verified || !invocation) throw new Error("The token was not verified.");
    const subject = { ...verified.subject, invocation };
    const settings = {
      ...(await readAgentSettings(server.services.db)),
      tokenBudget: { calls: 2, statements: 10, rows: 100, bytes: 1_000_000, bytesRead: null },
    };
    const options = { settings, signal: new AbortController().signal, request: null };
    const call = (name: string, input: unknown) =>
      callTool(server.services, subject, name, input, options);
    expect(await call("no_such_tool", {})).toMatchObject({
      ok: false,
      refusal: { error: { code: "not-found" } },
    });
    expect(await call("read_question", { questionId: "nope" })).toMatchObject({
      ok: false,
      refusal: { error: { code: "invalid-request" } },
    });
    expect(await call("who_am_i", {})).toMatchObject({
      ok: false,
      refusal: { error: { code: "rate-limited", retryAfterSeconds: expect.any(Number) } },
    });
  });
});

describe("an answer kept", () => {
  it("says so and from when in the text an agent reads, whole or cut to fit, and `fresh` asks the source", async () => {
    const token = await makeToken(admin, ["data:read"]);
    const client = await connect(server, token.secret);
    // Forty rows of 2 KB: more than the 64 KB an answer holds.
    source.large = (text) => (text.includes("total") ? { batches: 40, bytes: 2_048 } : null);
    try {
      for (const cut of [false, true]) {
        const query: StructuredQuery = {
          type: "structured",
          version: 1,
          datasourceId,
          source: { type: "table", schema: "public", table: "orders" },
          stages: [
            { fields: [col("region")], filters: cut ? [call(">", [col("total"), lit(0)])] : [] },
          ],
        };
        const run = async (more: { fresh?: boolean } = {}) => {
          const before = source.received.length;
          const result = await client.callTool({
            name: "run_query",
            arguments: { query, ...more },
          });
          const [content] = result.content as { type: string; text: string }[];
          const read = JSON.parse(content?.text ?? "") as Record<string, unknown>;
          return { ...read, statements: source.received.length - before };
        };
        const first = server.clock.now().toISOString();
        const now = { computedAt: first, fromCache: false, statements: 1, truncated: cut };
        expect(await run()).toMatchObject({ ...now, note: expect.not.stringContaining("kept") });

        server.clock.advance(60_000);
        expect(await run()).toMatchObject({
          computedAt: first,
          fromCache: true,
          statements: 0,
          truncated: cut,
          note: expect.stringContaining(`kept from an earlier run, computed ${first}`),
        });
        expect(await run({ fresh: true })).toMatchObject({
          ...now,
          computedAt: server.clock.now().toISOString(),
          note: expect.not.stringContaining("kept"),
        });
      }
      // Three calls of each query: one the cache answered, and one asked afresh, cost as any.
      const [used] = await server.services.db
        .select({ statements: agentUsage.statements })
        .from(agentUsage)
        .where(eq(agentUsage.key, `token:${token.id}`));
      expect(used?.statements).toBe(6);
    } finally {
      source.large = undefined;
      await client.close();
    }
  });
});

describe("a call the client stops", () => {
  const query = (): StructuredQuery => ({
    type: "structured",
    version: 1,
    datasourceId,
    source: { type: "table", schema: "public", table: "orders" },
    stages: [{}],
  });

  for (const mode of ["legacy", "auto"] as const) {
    it(`stops its statement (${mode === "legacy" ? "2025" : "2026"} protocol)`, async () => {
      const token = await makeToken(admin, ["data:read"]);
      const client = await connect(server, token.secret, { mode });
      const cancelledBefore = source.cancelled;
      let started: () => void = () => undefined;
      const running = new Promise<void>((resolve) => {
        started = resolve;
      });
      // The statement waits until it is stopped.
      source.hold = () => {
        started();
        return new Promise<void>(() => undefined);
      };
      try {
        const controller = new AbortController();
        const call = client
          .callTool(
            { name: "run_query", arguments: { query: query() } },
            { signal: controller.signal },
          )
          .then(
            () => "answered",
            (error: unknown) => String(error),
          );
        await running;
        controller.abort();
        expect(await call).not.toBe("answered");
        await waitFor(() => source.cancelled > cancelledBefore);
        await waitFor(async () => {
          const events = await server.services.db
            .select()
            .from(auditEvents)
            .where(eq(auditEvents.agentTokenId, token.id));
          return events.some((event) => event.details?.outcome === "query-cancelled");
        });
      } finally {
        source.hold = undefined;
        await client.close().catch(() => undefined);
      }
    });
  }
});

describe("a 2025 client that goes away", () => {
  it("has not cancelled its call: it runs to its end (2025-11-25, Transports)", async () => {
    const token = await makeToken(admin, ["data:read"]);
    const cancelledBefore = source.cancelled;
    let started: () => void = () => undefined;
    const running = new Promise<void>((resolve) => {
      started = resolve;
    });
    let release: () => void = () => undefined;
    source.hold = () => {
      started();
      return new Promise<void>((resolve) => {
        release = resolve;
      });
    };
    try {
      const gone = new AbortController();
      const request = Promise.resolve(
        server.app.request(
          new Request(new URL("/mcp", ORIGIN), {
            method: "POST",
            signal: gone.signal,
            headers: {
              authorization: `Bearer ${token.secret}`,
              "content-type": "application/json",
              accept: "application/json, text/event-stream",
              "mcp-protocol-version": "2025-11-25",
            },
            body: JSON.stringify({
              jsonrpc: "2.0",
              id: 7,
              method: "tools/call",
              params: {
                name: "run_query",
                arguments: {
                  query: {
                    type: "structured",
                    version: 1,
                    datasourceId,
                    source: { type: "table", schema: "public", table: "orders" },
                    stages: [{ aggregations: [{ name: "count", expr: call("count", []) }] }],
                  },
                },
              },
            }),
          }),
        ),
      )
        .then((response) => response.body?.cancel())
        .catch(() => undefined);
      await running;
      gone.abort();
      await request;
      for (let turn = 0; turn < 20; turn++) await new Promise((resolve) => setImmediate(resolve));
      expect(source.cancelled).toBe(cancelledBefore);
      release();
      await waitFor(async () => {
        const events = await server.services.db
          .select()
          .from(auditEvents)
          .where(eq(auditEvents.agentTokenId, token.id));
        return events.some((event) => event.details?.outcome === "ok");
      });
      expect(source.cancelled).toBe(cancelledBefore);
    } finally {
      source.hold = undefined;
    }
  });
});

describe("what the endpoint refuses to read", () => {
  it("a body past its limit", async () => {
    const token = await makeToken(admin, []);
    const response = await rawMcp(server, {
      body: JSON.stringify({ ...initializeMessage(), padding: "x".repeat(1024 * 1024 + 1) }),
      headers: { authorization: `Bearer ${token.secret}` },
    });
    expect(response.status).toBe(413);
  });

  it("a body that is not JSON", async () => {
    const token = await makeToken(admin, []);
    const response = await rawMcp(server, {
      body: "{ not json",
      headers: { authorization: `Bearer ${token.secret}` },
    });
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: { code: -32700 } });
  });
});
