import type { Client } from "@modelcontextprotocol/client";
import { col, meRoutes, tokenRoutes } from "@novi/core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  changeAgentSettings,
  connect,
  initializeMessage,
  makeToken,
  rawMcp,
  structured,
  turnOnAgents,
} from "./support/agents.ts";
import { buildSampleWorld, type SampleWorld } from "./support/sample-world.ts";
import { changePerson, ORIGIN } from "./support/server.ts";

/**
 * The endpoint as clients meet it, through the maintained SDK's client:
 * off, refused without a live token, from another site's page, and with
 * one; both protocol eras; the tools a token's scopes offer; a call of
 * each; and the refusals a client must be able to read.
 */

let world: SampleWorld;

beforeAll(async () => {
  world = await buildSampleWorld();
});

afterAll(async () => {
  await world?.stop();
});

const TOOLS_READ = [
  "find_content",
  "read_question",
  "read_dashboard",
  "read_history",
  "read_version",
  "list_data_sources",
  "list_tables",
  "describe_table",
  "check_query",
];

describe("the endpoint while agents are off", () => {
  it("answers as a path that does not exist, and so does its metadata", async () => {
    const response = await rawMcp(world.server, { body: initializeMessage() });
    expect(response.status).toBe(404);
    const metadata = await rawMcp(world.server, {
      method: "GET",
      path: "/.well-known/oauth-protected-resource/mcp",
    });
    expect(metadata.status).toBe(404);
  });

  it("refuses to make tokens", async () => {
    const refused = await world.clients.analyst.fails(
      tokenRoutes.create,
      { body: { name: "Mine", scopes: [] } },
      "forbidden",
    );
    expect(refused.message).toMatch(/turned off/);
  });
});

describe("the endpoint", () => {
  let analyst: { secret: string; id: string };

  beforeAll(async () => {
    await turnOnAgents(world.clients.admin);
    analyst = await makeToken(world.clients.analyst, ["data:read", "drafts:write"]);
  });

  it("challenges a request without a token, naming its metadata", async () => {
    const response = await rawMcp(world.server, { body: initializeMessage() });
    expect(response.status).toBe(401);
    const challenge = response.headers.get("www-authenticate") ?? "";
    expect(challenge).toMatch(/^Bearer /);
    // Without credentials, no error code (RFC 6750): it is how a client first finds the metadata.
    expect(challenge).not.toMatch(/error=/);
    expect(challenge).toContain(
      `resource_metadata="${ORIGIN}/.well-known/oauth-protected-resource/mcp"`,
    );
    const metadata = await rawMcp(world.server, {
      method: "GET",
      path: "/.well-known/oauth-protected-resource/mcp",
    });
    expect(await metadata.json()).toMatchObject({
      resource: `${ORIGIN}/mcp`,
      bearer_methods_supported: ["header"],
      scopes_supported: ["content:read"],
    });
  });

  it("refuses text that is not a live token alike, and never reads the session cookie", async () => {
    const wrong = `${analyst.secret.slice(0, -1)}${analyst.secret.endsWith("A") ? "B" : "A"}`;
    for (const authorization of [`Bearer ${wrong}`, "Bearer novi_pat_short", "Basic abc"]) {
      const response = await rawMcp(world.server, {
        body: initializeMessage(),
        headers: { authorization },
      });
      expect(response.status, authorization).toBe(401);
      if (authorization.startsWith("Bearer ")) {
        expect(response.headers.get("www-authenticate")).toMatch(/error="invalid_token"/);
      }
      expect(await response.text()).not.toContain("novi_pat_");
    }
    const cookie = world.clients.analyst.cookie ?? "";
    expect(cookie).not.toBe("");
    const withCookie = await rawMcp(world.server, {
      body: initializeMessage(),
      headers: { cookie },
    });
    expect(withCookie.status).toBe(401);
  });

  it("refuses a request from another site's page", async () => {
    const response = await rawMcp(world.server, {
      body: initializeMessage(),
      headers: { authorization: `Bearer ${analyst.secret}`, origin: "https://evil.example" },
    });
    expect(response.status).toBe(403);
  });

  it("answers with the site's security headers, its policy admitting nothing inline", async () => {
    const refused = await rawMcp(world.server, { body: initializeMessage() });
    const answered = await rawMcp(world.server, {
      body: initializeMessage(),
      headers: { authorization: `Bearer ${analyst.secret}` },
    });
    expect(answered.status).toBe(200);
    for (const response of [refused, answered]) {
      const policy = response.headers.get("content-security-policy") ?? "";
      for (const directive of [
        "default-src 'self'",
        "frame-ancestors 'none'",
        "script-src 'self'",
        "script-src-attr 'none'",
        "style-src-attr 'none'",
        "img-src 'self'",
      ]) {
        expect(policy).toContain(directive);
      }
      // Not a page: no style nonce is made for it.
      expect(policy).not.toContain("nonce-");
      expect(response.headers.get("x-frame-options")).toBe("DENY");
      expect(response.headers.get("x-content-type-options")).toBe("nosniff");
      expect(response.headers.get("referrer-policy")).toBe("same-origin");
    }
  });

  it("is not a way into the app's own routes", async () => {
    const response = await world.server.app.request(`${ORIGIN}/api/v1/me`, {
      headers: { authorization: `Bearer ${analyst.secret}` },
    });
    expect(response.status).toBe(401);
  });

  it("refuses a batch whole: one message for each request", async () => {
    const response = await rawMcp(world.server, {
      body: [
        { jsonrpc: "2.0", id: 1, method: "tools/list" },
        { jsonrpc: "2.0", id: 2, method: "tools/list" },
      ],
      headers: { authorization: `Bearer ${analyst.secret}`, "mcp-protocol-version": "2025-11-25" },
    });
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: { code: -32600 }, id: null });
  });

  it("refuses a request that names no revision, but a 2025 client's initialize", async () => {
    const unnamed = await rawMcp(world.server, {
      body: { jsonrpc: "2.0", id: 2, method: "tools/list" },
      headers: { authorization: `Bearer ${analyst.secret}` },
    });
    expect(unnamed.status).toBe(400);
    expect(await unnamed.json()).toMatchObject({ error: { code: -32600 } });
    const initialize = await rawMcp(world.server, {
      body: initializeMessage(),
      headers: { authorization: `Bearer ${analyst.secret}` },
    });
    expect(initialize.status).toBe(200);
  });

  it("answers nothing under its path, and never with the app's page", async () => {
    for (const method of ["GET", "POST"]) {
      const response = await rawMcp(world.server, {
        method,
        path: "/mcp/anything",
        headers: { authorization: `Bearer ${analyst.secret}` },
        ...(method === "POST" ? { body: initializeMessage() } : {}),
      });
      expect(response.status).toBe(404);
      expect(response.headers.get("content-type") ?? "").not.toMatch(/html/);
    }
  });

  it("refuses a protocol revision it does not speak", async () => {
    const response = await rawMcp(world.server, {
      body: { jsonrpc: "2.0", id: 2, method: "tools/list" },
      headers: { authorization: `Bearer ${analyst.secret}`, "mcp-protocol-version": "1999-01-01" },
    });
    expect(response.status).toBe(400);
  });

  for (const mode of ["legacy", "auto"] as const) {
    describe(`a client of the ${mode === "legacy" ? "2025" : "2026"} protocol`, () => {
      let client: Client;

      beforeAll(async () => {
        client = await connect(world.server, analyst.secret, { mode });
      });

      afterAll(async () => {
        await client?.close();
      });

      it("negotiates a revision the server speaks", () => {
        const version = client.getNegotiatedProtocolVersion();
        expect(version).toBe(mode === "legacy" ? "2025-11-25" : "2026-07-28");
      });

      it("lists the tools the token's scopes offer where results hold metadata only", async () => {
        const { tools } = await client.listTools();
        expect(tools.map((tool) => tool.name)).toEqual([
          ...TOOLS_READ,
          "draft_question",
          "draft_dashboard",
        ]);
        const find = tools.find((tool) => tool.name === "find_content");
        expect(find?.annotations).toMatchObject({ readOnlyHint: true, destructiveHint: false });
        expect(find?.outputSchema).toBeDefined();
      });

      it("calls a tool and answers with structured content and the same as text", async () => {
        const result = await client.callTool({
          name: "list_data_sources",
          arguments: {},
        });
        const answer = structured(result);
        expect(answer).toMatchObject({
          // The analyst may write SQL there, but this token was not given data:sql.
          data: { dataSources: [{ id: world.ids.source, name: "Shop", sql: false }] },
        });
        const content = result.content as { type: string; text: string }[];
        expect(JSON.parse(content[0]?.text ?? "")).toEqual(answer);
      });

      it("refuses a tool the token does not have, as one that does not exist", async () => {
        const result = await client
          .callTool({ name: "publish_draft", arguments: {} })
          .catch((error: unknown) => ({ thrown: String(error) }));
        expect(JSON.stringify(result)).toMatch(/publish_draft/);
        expect(JSON.stringify(result)).not.toMatch(/"published"/);
      });

      it("refuses input that does not fit, saying where", async () => {
        const result = await client.callTool({
          name: "read_question",
          arguments: { questionId: "not an id" },
        });
        expect(result.isError).toBe(true);
        expect(JSON.stringify(result)).toMatch(/questionId/);
      });
    });
  }

  it("names the client a token was last used from", async () => {
    // A client that names itself anew is written once a few seconds have passed since the last.
    world.server.clock.advance(5_000);
    const client = await connect(world.server, analyst.secret, { name: "Desk agent" });
    await client.listTools();
    await client.close();
    const { tokens } = await world.clients.analyst.ok(tokenRoutes.list, {});
    expect(tokens.find((token) => token.id === analyst.id)).toMatchObject({
      lastClient: "Desk agent 1.0",
      lastUsedAt: expect.any(String),
    });
  });

  it("offers run_query only where results may hold rows, and only with data:read", async () => {
    await changeAgentSettings(world.clients.admin, { results: "rows" });
    try {
      const reader = await makeToken(world.clients.analyst, []);
      const readerClient = await connect(world.server, reader.secret);
      expect((await readerClient.listTools()).tools.map((tool) => tool.name)).toEqual(TOOLS_READ);
      await readerClient.close();

      const client = await connect(world.server, analyst.secret, { mode: "auto" });
      const names = (await client.listTools()).tools.map((tool) => tool.name);
      expect(names).toContain("run_query");
      const result = await client.callTool({
        name: "run_query",
        arguments: { query: world.table("orders"), limit: 3 },
      });
      // A table with no sort: some rows, which the note says are not the first of anything.
      expect(structured(result)).toMatchObject({
        rowCount: 3,
        truncated: true,
        // When its data source answered, and that it was read now.
        computedAt: world.server.clock.now().toISOString(),
        fromCache: false,
        asOf: null,
        note: expect.stringMatching(/in no particular order: they are not the top or the first/),
      });
      const sorted = await client.callTool({
        name: "run_query",
        arguments: {
          query: {
            ...world.table("orders"),
            stages: [{ orderBy: [{ by: col("total"), direction: "desc" }] }],
          },
          limit: 3,
        },
      });
      expect(structured(sorted)).toMatchObject({ rowCount: 3, truncated: true });
      expect(structured(sorted)).not.toMatchObject({
        note: expect.stringMatching(/no particular order/),
      });
      await client.close();
    } finally {
      await changeAgentSettings(world.clients.admin, { results: "metadata" });
    }
  });

  it("refuses the next request of a token revoked between calls", async () => {
    const token = await makeToken(world.clients.builder, []);
    const client = await connect(world.server, token.secret);
    await client.callTool({ name: "list_data_sources", arguments: {} });
    await world.clients.builder.ok(tokenRoutes.revoke, { params: { id: token.id } });
    const after = await client
      .callTool({ name: "list_data_sources", arguments: {} })
      .then(() => "answered")
      .catch((error: unknown) => String(error));
    expect(after).not.toBe("answered");
    expect(after).toMatch(/invalid_token/);
    await client.close().catch(() => undefined);
  });

  it("refuses at once when agents are turned off between calls", async () => {
    const token = await makeToken(world.clients.viewer, []);
    const client = await connect(world.server, token.secret);
    await client.callTool({ name: "list_data_sources", arguments: {} });
    await changeAgentSettings(world.clients.admin, { enabled: false });
    try {
      const after = await client
        .callTool({ name: "list_data_sources", arguments: {} })
        .then(() => "answered")
        .catch((error: unknown) => String(error));
      expect(after).toMatch(/404|Not Found/i);
    } finally {
      await changeAgentSettings(world.clients.admin, { enabled: true });
      await client.close().catch(() => undefined);
    }
  });

  // Last: deactivating someone ends their sessions.
  it("acts for a person only while they may sign in", async () => {
    const token = await makeToken(world.clients.dataOnly, []);
    const me = await world.clients.dataOnly.ok(meRoutes.get, {});
    await changePerson(world.clients.admin, me.user.id, { active: false });
    try {
      const response = await rawMcp(world.server, {
        body: initializeMessage(),
        headers: { authorization: `Bearer ${token.secret}` },
      });
      expect(response.status).toBe(401);
    } finally {
      await changePerson(world.clients.admin, me.user.id, { active: true });
    }
  });
});
