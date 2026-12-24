import {
  agentAdminRoutes,
  DEFAULT_AGENT_SETTINGS,
  MAX_TOKENS_PER_PERSON,
  personalTokenPattern,
  tokenRoutes,
} from "@novi/core";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { accessTokens, auditEvents, settings } from "../src/db/schema.ts";
import { TOKENS_MADE_PER_PERSON } from "../src/identity/access-tokens.ts";
import { connect, makeToken, turnOnAgents } from "./support/agents.ts";
import { createTestServer, type TestClient, type TestServer } from "./support/server.ts";

/**
 * Personal access tokens as people and administrators manage them: shown
 * once, kept as a hash, listed and revoked by their owner, listed and
 * revoked by administrators, bounded in number and lifetime, and recorded.
 */

let server: TestServer;
let admin: TestClient;
let ann: TestClient;
let bob: TestClient;

beforeAll(async () => {
  server = await createTestServer();
  admin = await server.setupAdmin();
  ann = await server.addUser(admin, { email: "ann@example.com", name: "Ann" });
  bob = await server.addUser(admin, { email: "bob@example.com", name: "Bob" });
});

afterAll(async () => {
  await server?.stop();
});

describe("the settings", () => {
  it("are off by default, and an administrator's alone", async () => {
    const read = await admin.ok(agentAdminRoutes.settings, {});
    expect(read.settings).toEqual(DEFAULT_AGENT_SETTINGS);
    await ann.fails(agentAdminRoutes.settings, {}, "forbidden");
    await ann.fails(
      agentAdminRoutes.updateSettings,
      { body: { revision: read.revision, settings: { ...read.settings, enabled: true } } },
      "forbidden",
    );
  });

  it("refuse a change made from a stale revision", async () => {
    const read = await admin.ok(agentAdminRoutes.settings, {});
    await turnOnAgents(admin);
    await admin.fails(
      agentAdminRoutes.updateSettings,
      { body: { revision: read.revision, settings: { ...read.settings, rowsPerCall: 5 } } },
      "conflict",
    );
  });

  it("read as each earlier version holds them, with a new installation's choice of what it did not say", async () => {
    const chosen = { ...DEFAULT_AGENT_SETTINGS, enabled: true, rowsPerCall: 7 };
    const { apps: _ways, ...second } = chosen;
    const { requestsPerMinute: _left, ...first } = second;
    const stored = async (value: { version: number; settings: Record<string, unknown> }) => {
      await server.services.db
        .insert(settings)
        .values({ key: "agents", value, updatedAt: new Date(), updatedBy: null })
        .onConflictDoUpdate({ target: settings.key, set: { value } });
      return (await admin.ok(agentAdminRoutes.settings, {})).settings;
    };
    expect(await stored({ version: 1, settings: first })).toEqual(chosen);
    expect(await stored({ version: 2, settings: second })).toEqual(chosen);
    // One that says what its version could not is no document of ours: the defaults, agents off.
    expect(await stored({ version: 2, settings: chosen })).toEqual(DEFAULT_AGENT_SETTINGS);
    // So is a version this release does not know.
    expect(await stored({ version: 4, settings: chosen })).toEqual(DEFAULT_AGENT_SETTINGS);
    await turnOnAgents(admin);
  });

  it("refuse a usual lifetime past the longest", async () => {
    const read = await admin.ok(agentAdminRoutes.settings, {});
    await admin.fails(
      agentAdminRoutes.updateSettings,
      {
        body: {
          revision: read.revision,
          settings: { ...read.settings, tokenDefaultDays: 60, tokenMaxDays: 30 },
        },
      },
      "invalid-request",
    );
  });
});

describe("a person's tokens", () => {
  it("are shown once and kept as a hash", async () => {
    const made = await ann.ok(tokenRoutes.create, {
      body: { name: "Laptop", scopes: ["data:read"], password: "a good password" },
    });
    expect(made.secret).toMatch(personalTokenPattern);
    expect(made.token).toMatchObject({
      name: "Laptop",
      scopes: ["content:read", "data:read"],
      dataSources: null,
      collections: null,
      lastUsedAt: null,
      revokedAt: null,
    });
    const listed = await ann.ok(tokenRoutes.list, {});
    expect(JSON.stringify(listed)).not.toContain(made.secret);
    expect(listed.policy).toMatchObject({ enabled: true, tokenDefaultDays: 30, tokenMaxDays: 90 });
    const [row] = await server.services.db
      .select()
      .from(accessTokens)
      .where(eq(accessTokens.id, made.token.id));
    expect(JSON.stringify(row)).not.toContain(made.secret);
    expect(row?.tokenHash).toMatch(/^[0-9a-f]{64}$/);
  });

  it("refuse a scope without what it needs, and a lifetime past the longest", async () => {
    await ann.fails(
      tokenRoutes.create,
      { body: { name: "Publisher", scopes: ["content:publish"], password: "a good password" } },
      "invalid-request",
    );
    await ann.fails(
      tokenRoutes.create,
      { body: { name: "Forever", scopes: [], expiresInDays: 91, password: "a good password" } },
      "invalid-request",
    );
  });

  it("are the person's own to revoke", async () => {
    const token = await makeToken(ann, []);
    await bob.fails(tokenRoutes.revoke, { params: { id: token.id } }, "not-found");
    const revoked = await ann.ok(tokenRoutes.revoke, { params: { id: token.id } });
    expect(revoked.revokedAt).not.toBeNull();
    // Revoking again changes nothing.
    const again = await ann.ok(tokenRoutes.revoke, { params: { id: token.id } });
    expect(again.revokedAt).toBe(revoked.revokedAt);
    const bobs = await bob.ok(tokenRoutes.list, {});
    expect(bobs.tokens).toEqual([]);
  });

  it(`are at most ${MAX_TOKENS_PER_PERSON} at once`, async () => {
    const carl = await server.addUser(admin, { email: "carl@example.com", name: "Carl" });
    const make = (index: number) =>
      carl.call(tokenRoutes.create, {
        body: { name: `Token ${index}`, scopes: [], password: "a good password" },
      });
    // Making one asks for the password, checked at most ten at a time for one person: the
    // first are made in turns, and the last ten at once, across the ceiling.
    for (let index = 0; index < MAX_TOKENS_PER_PERSON - 5; index++) {
      expect((await make(index)).status).toBe(200);
    }
    const made = await Promise.all(
      Array.from({ length: 10 }, (_, index) => make(MAX_TOKENS_PER_PERSON - 5 + index)),
    );
    expect(made.filter((result) => result.status === 200)).toHaveLength(5);
    expect(made.filter((result) => result.status === 409)).toHaveLength(5);
  });

  it(`are made at most ${TOKENS_MADE_PER_PERSON.max} a day, however many are revoked`, async () => {
    const dora = await server.addUser(admin, { email: "dora@example.com", name: "Dora" });
    // Made and revoked in a loop: never more than one at once, so the limit at once never refuses.
    for (let index = 0; index < TOKENS_MADE_PER_PERSON.max; index++) {
      const made = await dora.ok(tokenRoutes.create, {
        body: { name: `Loop ${index}`, scopes: [], password: "a good password" },
      });
      await dora.ok(tokenRoutes.revoke, { params: { id: made.token.id } });
    }
    const rows = async () => ({
      tokens: (await server.services.db.select().from(accessTokens)).length,
      events: (await server.services.db.select().from(auditEvents)).length,
    });
    const before = await rows();
    const refused = await dora.call(tokenRoutes.create, {
      body: { name: "One more", scopes: [], password: "a good password" },
    });
    expect(refused.status).toBe(429);
    expect(JSON.stringify(refused.body)).toMatch(/made 100 tokens today/);
    // Refused on a read: nothing is written for it.
    expect(await rows()).toEqual(before);
  });

  it("are recorded when made and revoked, never with their text", async () => {
    const events = await server.services.db
      .select()
      .from(auditEvents)
      .where(eq(auditEvents.entityType, "access-token"));
    const actions = new Set(events.map((event) => event.action));
    expect(actions).toEqual(new Set(["token.create", "token.revoke"]));
    expect(JSON.stringify(events)).not.toMatch(/novi_pat_/);
  });
});

describe("everyone's tokens, for administrators", () => {
  it("list live tokens with their owners, a part at a time", async () => {
    const first = await admin.ok(agentAdminRoutes.tokens, { query: { limit: 20 } });
    expect(first.tokens).toHaveLength(20);
    expect(first.nextCursor).not.toBeNull();
    expect(first.tokens.every((token) => token.owner !== undefined)).toBe(true);
    const seen = new Set(first.tokens.map((token) => token.id));
    let cursor = first.nextCursor;
    while (cursor !== null) {
      const part = await admin.ok(agentAdminRoutes.tokens, { query: { cursor, limit: 20 } });
      for (const token of part.tokens) {
        expect(seen.has(token.id)).toBe(false);
        seen.add(token.id);
      }
      cursor = part.nextCursor;
    }
    // Carl's fifty and Ann's one live token; her revoked one is not listed.
    expect(seen.size).toBe(MAX_TOKENS_PER_PERSON + 1);
    await ann.fails(agentAdminRoutes.tokens, { query: {} }, "forbidden");
  });

  it("revoke anyone's, at once", async () => {
    const token = await makeToken(bob, []);
    const client = await connect(server, token.secret);
    await client.listTools();
    const revoked = await admin.ok(agentAdminRoutes.revoke, { params: { id: token.id } });
    expect(revoked).toMatchObject({ owner: { name: "Bob" }, revokedAt: expect.any(String) });
    await expect(client.listTools()).rejects.toThrow(/invalid_token/);
    await client.close().catch(() => undefined);
  });
});

describe("an agent", () => {
  it("cannot reach the token routes", async () => {
    const token = await makeToken(ann, ["drafts:write", "content:publish"]);
    const response = await server.app.request("http://novi.test/api/v1/me/tokens", {
      method: "POST",
      headers: {
        authorization: `Bearer ${token.secret}`,
        origin: "http://novi.test",
        "x-novi-request": "1",
        "content-type": "application/json",
      },
      body: JSON.stringify({ name: "Spawned", scopes: [] }),
    });
    expect(response.status).toBe(401);
  });
});
