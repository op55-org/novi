import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  AGENT_SCOPES,
  type AgentScope,
  AUTO_VISUALIZATION,
  agentAdminRoutes,
  authRoutes,
  collectionRoutes,
  connectRoutes,
  dashboardRoutes,
  datasourceRoutes,
  MAX_CONNECT_QUERY,
  MAX_TOKENS_PER_PERSON,
  meRoutes,
  newId,
  type OwnedQuestion,
  type Query,
  SIGN_IN_AGAIN,
  tokenRoutes,
  userRoutes,
} from "@novi/core";
import { and, eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { CODE_MS } from "../src/agents/authorization/codes.ts";
import { TICKET_MS } from "../src/agents/authorization/connect.ts";
import {
  accessTokens,
  agentClients,
  agentCodes,
  auditEvents,
  sessions,
  users,
} from "../src/db/schema.ts";
import { APP_TOKEN_MS } from "../src/identity/app-tokens.ts";
import {
  changeAgentSettings,
  connect,
  makeToken,
  structured,
  turnOnAgents,
} from "./support/agents.ts";
import {
  allow,
  allowing,
  askedOf,
  CALLBACK,
  challengeFor,
  codeFor,
  connectApp,
  connectedBy,
  createConnectServer,
  endpointAnswers,
  get,
  madeUpRefreshToken,
  pageRequest,
  post,
  RESOURCE,
  refresh,
  refusal,
  registerApp,
  requestOf,
  SITE,
  trade,
  ways,
} from "./support/app-client.ts";
import { addOwnedQuestion, documentOf } from "./support/dashboards.ts";
import { deleteForGood, trash } from "./support/deletions.ts";
import { buildSampleWorld, type Person, type SampleWorld } from "./support/sample-world.ts";
import {
  changePerson,
  createTestServer,
  type TestClient,
  type TestServer,
} from "./support/server.ts";

/**
 * An app connects by its person signing in: who may ask what, what the
 * person is shown and decides, what the app is given for it, and that what
 * it is given is a token like any other. What an attacker tries is in
 * `agents-connect-attacks.test.ts`; documents, in
 * `agents-connect-documents.test.ts`; several servers, in
 * `agents-connect-cluster.test.ts`.
 */

let server: TestServer;
let admin: TestClient;
let ann: TestClient;
let bob: TestClient;

beforeAll(async () => {
  server = await createConnectServer();
  admin = await server.setupAdmin();
  ann = await server.addUser(admin, { email: "ann@example.com", name: "Ann" });
  bob = await server.addUser(admin, { email: "bob@example.com", name: "Bob" });
  await turnOnAgents(admin, { results: "rows" });
});

afterAll(async () => {
  await server?.stop();
});

const DAY_MS = 24 * 60 * 60_000;

/** The one row a token's text belongs to, by its app. */
async function tokenRow(clientId: string) {
  const rows = await server.services.db
    .select()
    .from(accessTokens)
    .where(eq(accessTokens.clientId, clientId));
  if (rows.length !== 1 || !rows[0]) throw new Error(`${rows.length} tokens of the app.`);
  return rows[0];
}

/** The events that ended the connection of an app. */
async function endingsOf(clientId: string) {
  const { id } = await tokenRow(clientId);
  return server.services.db
    .select()
    .from(auditEvents)
    .where(and(eq(auditEvents.entityId, id), eq(auditEvents.action, "token.revoke")));
}

/** The live connections `person` has with the app called `name`, and those it lists that ended. */
async function listedAs(person: TestClient, name: string) {
  const tokens = (await person.ok(tokenRoutes.list, {})).tokens.filter(
    (token) => token.name === name,
  );
  return {
    live: tokens.filter((token) => token.revokedAt === null),
    ended: tokens.filter((token) => token.revokedAt !== null),
  };
}

/** `text` with one character of it changed. */
const changed = (text: string) =>
  `${text.slice(0, 40)}${text[40] === "A" ? "B" : "A"}${text.slice(41)}`;

const codeCount = async () =>
  (await server.services.db.select({ id: agentCodes.id }).from(agentCodes)).length;

describe("the authorization server", () => {
  const paths: [string, string][] = [
    ["GET", "/.well-known/oauth-authorization-server"],
    ["GET", "/oauth/authorize?client_id=x"],
    ["GET", "/connect"],
    ["POST", "/oauth/token"],
    ["POST", "/oauth/register"],
    ["POST", "/oauth/revoke"],
  ];
  let dist: string;

  beforeAll(async () => {
    dist = await mkdtemp(join(tmpdir(), "novi-connect-"));
    await writeFile(join(dist, "index.html"), "<!doctype html><div id=app></div>");
  });
  afterAll(() => rm(dist, { recursive: true, force: true }));

  /** What each of its paths answers at `site`, with agents on or off. */
  async function statuses(site: string, on: boolean) {
    const other = await createTestServer({ env: { NOVI_SITE_URL: site }, webDist: dist });
    try {
      const boss = await other.setupAdmin();
      if (on) await turnOnAgents(boss);
      const answers: number[] = [];
      for (const [method, path] of paths) {
        const response =
          method === "GET" ? await get(other, path) : await post(other, path, { client_id: "x" });
        answers.push(response.status);
        if (response.status === 404) expect(await response.text()).toBe("Not found");
      }
      const metadata = await get(other, "/.well-known/oauth-protected-resource/mcp");
      return {
        answers,
        named: metadata.status === 200 ? ((await metadata.json()) as object) : null,
        settings: await boss.ok(agentAdminRoutes.settings, {}),
        policy: (await boss.ok(tokenRoutes.list, {})).policy,
      };
    } finally {
      await other.stop();
    }
  }

  it("is, with its page, a path that does not exist while agents are off", async () => {
    const off = await statuses(SITE, false);
    expect(off.answers).toEqual(paths.map(() => 404));
    expect(off.named).toBeNull();
  });

  it("is there once they are on, and the endpoint's metadata names it", async () => {
    const on = await statuses(SITE, true);
    expect(on.answers).toEqual([200, 303, 200, 401, 400, 401]);
    expect(on.named).toMatchObject({ resource: RESOURCE, authorization_servers: [SITE] });
    expect(on.settings.signingIn).toBe(true);
    expect(on.policy.signingIn).toBe(true);
  });

  it.each([
    ["http://novi.test", false],
    ["http://10.0.0.5:3000", false],
    ["http://localhost:3000", true],
    ["http://127.0.0.1:3000", true],
  ])("at %s, over plain http, is there: %s", async (site, there) => {
    const found = await statuses(site, true);
    expect(found.answers.every((status) => status === 404)).toBe(!there);
    // Nothing is named that is not there.
    expect("authorization_servers" in (found.named ?? {})).toBe(there);
    expect(found.settings.signingIn).toBe(there);
    expect(found.policy.signingIn).toBe(there);
  });

  it("says what is built, and nothing else", async () => {
    const read = async () =>
      (await get(server, "/.well-known/oauth-authorization-server")).json() as Promise<object>;
    const all = {
      issuer: SITE,
      authorization_endpoint: `${SITE}/oauth/authorize`,
      token_endpoint: `${SITE}/oauth/token`,
      revocation_endpoint: `${SITE}/oauth/revoke`,
      registration_endpoint: `${SITE}/oauth/register`,
      client_id_metadata_document_supported: true,
      scopes_supported: [...AGENT_SCOPES],
      response_types_supported: ["code"],
      response_modes_supported: ["query"],
      grant_types_supported: ["authorization_code", "refresh_token"],
      code_challenge_methods_supported: ["S256"],
      token_endpoint_auth_methods_supported: ["none", "client_secret_basic", "client_secret_post"],
      revocation_endpoint_auth_methods_supported: [
        "none",
        "client_secret_basic",
        "client_secret_post",
      ],
      authorization_response_iss_parameter_supported: true,
    };
    expect(await read()).toEqual(all);
    // A way that is off is not named.
    await changeAgentSettings(admin, ways(false, false));
    const { registration_endpoint: _r, client_id_metadata_document_supported: _d, ...rest } = all;
    expect(await read()).toEqual(rest);
    expect((await post(server, "/oauth/register", "{}")).status).toBe(404);
    await changeAgentSettings(admin, ways(true, true));
  });

  it("is where a request without a token is pointed, to ask for reading alone at first", async () => {
    const metadata = `${SITE}/.well-known/oauth-protected-resource/mcp`;
    const without = await server.app.request(RESOURCE, { method: "POST" });
    expect(without.status).toBe(401);
    expect(without.headers.get("www-authenticate")).toBe(
      `Bearer resource_metadata="${metadata}", scope="content:read"`,
    );
    const ended = await server.app.request(RESOURCE, {
      method: "POST",
      headers: { authorization: "Bearer novi_oat_ended" },
    });
    expect(ended.status).toBe(401);
    const challenge = ended.headers.get("www-authenticate") ?? "";
    expect(challenge).toContain('error="invalid_token"');
    expect(challenge).toContain('scope="content:read"');
    // An app that reads no challenge reads the same here; the whole list is the server's above.
    expect(await (await get(server, new URL(metadata).pathname)).json()).toMatchObject({
      scopes_supported: ["content:read"],
      authorization_servers: [SITE],
    });
  });
});

describe("the way to the page", () => {
  it("carries the request as it came, and tells its sender nothing, whoever they are", async () => {
    // With a blank and a letter written as a parser would not write them again.
    const query = `${requestOf(await registerApp(server), { state: "a b+c/d=&é" }).query}&x=%20%7e`;
    const without = await get(server, `/oauth/authorize?${query}`);
    const signedIn = await get(server, `/oauth/authorize?${query}`, { cookie: ann.cookie ?? "" });
    expect(without.status).toBe(303);
    const [path, request] = (without.headers.get("location") ?? "").split("?request=r.");
    expect(path).toBe("/connect");
    expect(Buffer.from(request ?? "", "base64url").toString("utf8")).toBe(query);
    expect(without.headers.get("location")).toBe(signedIn.headers.get("location"));
    expect(without.headers.get("cache-control")).toBe("no-store");
    expect(without.headers.get("set-cookie")).toBeNull();
    // An app nobody knows is sent to the same place.
    const unknown = await get(server, "/oauth/authorize?client_id=nobody");
    expect(unknown.status).toBe(303);
    expect(unknown.headers.get("location")).toMatch(/^\/connect\?request=r\./);
    // The app's own value comes back exactly.
    const { ticket } = await askedOf(server, ann, query);
    expect((await allow(ann, ticket)).searchParams.get("state")).toBe("a b+c/d=&é");
  });

  it("carries nothing longer than is read", async () => {
    for (const query of ["", `state=${"a".repeat(MAX_CONNECT_QUERY)}`]) {
      const response = await get(server, `/oauth/authorize?${query}`);
      expect(response.headers.get("location")).toBe("/connect");
    }
  });

  it("needs a person: nothing of the request is read without a session", async () => {
    const { query } = requestOf(await registerApp(server));
    const request = await pageRequest(server, query);
    await server.client().fails(connectRoutes.read, { body: { request } }, "unauthenticated");
    const { ticket } = await askedOf(server, ann, query);
    await server
      .client()
      .fails(connectRoutes.answer, { body: { ticket, allow: null } }, "unauthenticated");
  });
});

describe("the question", () => {
  it("names the app and where the answer goes, and offers a token's choices", async () => {
    const clientId = await registerApp(server, { client_name: "  Claude‮ \n Desktop  " });
    const question = await askedOf(server, admin, requestOf(clientId).query);
    expect(question).toMatchObject({
      app: { name: "Claude Desktop", kind: "dynamic", address: null },
      sendTo: { host: "app.example", address: CALLBACK, thisComputer: false },
      scopes: [...AGENT_SCOPES],
      policy: { enabled: true, results: "rows", tokenDefaultDays: 30, tokenMaxDays: 90 },
    });
  });

  it("offers what the app asked for, with what that needs, and no more", async () => {
    const clientId = await registerApp(server);
    const offered = async (scope: string | undefined) =>
      (await askedOf(server, admin, requestOf(clientId, { scope }).query)).scopes;
    expect(await offered(undefined)).toEqual([...AGENT_SCOPES]);
    expect(await offered("content:read")).toEqual(["content:read"]);
    expect(await offered("data:sql")).toEqual(["content:read", "data:read", "data:sql"]);
    expect(await offered("drafts:write offline_access admin")).toEqual([
      "content:read",
      "drafts:write",
    ]);
  });

  it("offers no rows where results may hold none", async () => {
    await changeAgentSettings(admin, { results: "metadata" });
    const { scopes } = await askedOf(
      server,
      admin,
      requestOf(await registerApp(server), { scope: "data:sql drafts:write" }).query,
    );
    expect(scopes).toEqual(["content:read", "drafts:write"]);
    await changeAgentSettings(admin, { results: "rows" });
  });

  it("is refused to the app, once it is known, for a request that cannot be answered", async () => {
    const clientId = await registerApp(server);
    const before = await codeCount();
    const cases: [Record<string, string | undefined>, string][] = [
      [{ response_type: undefined }, "invalid_request"],
      [{ response_type: "token" }, "unsupported_response_type"],
      [{ response_mode: "fragment" }, "invalid_request"],
      [{ code_challenge: undefined }, "invalid_request"],
      [{ code_challenge_method: undefined }, "invalid_request"],
      [{ code_challenge_method: "plain" }, "invalid_request"],
      [{ code_challenge: "short" }, "invalid_request"],
      [{ resource: undefined }, "invalid_target"],
      [{ resource: `${SITE}/other` }, "invalid_target"],
      [{ resource: SITE }, "invalid_target"],
      [{ scope: "admin everything" }, "invalid_scope"],
    ];
    for (const [change, error] of cases) {
      const { query, state } = requestOf(clientId, change);
      const read = await ann.ok(connectRoutes.read, {
        body: { request: await pageRequest(server, query) },
      });
      const said = JSON.stringify(change);
      if (read.state !== "refused") throw new Error(`${said} was asked of the person.`);
      const location = new URL(read.location);
      expect(`${location.origin}${location.pathname}`, said).toBe(CALLBACK);
      expect(Object.fromEntries(location.searchParams), said).toEqual({
        error,
        error_description: expect.any(String),
        state,
        iss: SITE,
      });
      expect(read.sendTo.host, said).toBe("app.example");
    }
    expect(await codeCount()).toBe(before);
  });

  it("takes this endpoint however its host is written, and parameters it does not know", async () => {
    const clientId = await registerApp(server);
    const { query } = requestOf(clientId, {
      resource: "HTTPS://Novi.Test:443/mcp",
      prompt: "consent",
      nonce: "x",
    });
    expect((await askedOf(server, ann, query)).state).toBe("ask");
  });

  it("goes to the one address an app has when it names none", async () => {
    const one = await registerApp(server);
    const { query } = requestOf(one, { redirect_uri: undefined });
    expect((await askedOf(server, ann, query)).sendTo.address).toBe(CALLBACK);
    const two = await registerApp(server, { redirect_uris: [CALLBACK, `${CALLBACK}/2`] });
    const request = await pageRequest(server, requestOf(two, { redirect_uri: undefined }).query);
    await ann.fails(connectRoutes.read, { body: { request } }, "invalid-request");
  });
});

describe("the person's answer", () => {
  it("to decline tells the app and leaves nothing behind", async () => {
    const clientId = await registerApp(server);
    const { query, state } = requestOf(clientId);
    const { ticket } = await askedOf(server, ann, query);
    const before = {
      codes: await codeCount(),
      tokens: (await ann.ok(tokenRoutes.list, {})).tokens.length,
      events: (await server.services.db.select().from(auditEvents)).length,
    };
    const { location } = await ann.ok(connectRoutes.answer, { body: { ticket, allow: null } });
    expect(Object.fromEntries(new URL(location).searchParams)).toEqual({
      error: "access_denied",
      error_description: "The person declined.",
      state,
      iss: SITE,
    });
    expect({
      codes: await codeCount(),
      tokens: (await ann.ok(tokenRoutes.list, {})).tokens.length,
      events: (await server.services.db.select().from(auditEvents)).length,
    }).toEqual(before);
  });

  it("to allow needs them to show it is them, as making a token does", async () => {
    const { ticket } = await askedOf(server, bob, requestOf(await registerApp(server)).query);
    const answer = (change: { password?: string | undefined }) => ({
      body: { ticket, allow: { ...allowing(bob), ...change } },
    });
    const before = await codeCount();
    await bob.fails(connectRoutes.answer, answer({ password: undefined }), "invalid-request");
    await bob.fails(connectRoutes.answer, answer({ password: "not it at all" }), "forbidden");

    // Without a password of theirs, a sign-in in the last ten minutes.
    const { db } = server.services;
    const me = await bob.me();
    const [row] = await db.select().from(users).where(eq(users.id, me.user.id));
    await db.update(users).set({ passwordHash: null }).where(eq(users.id, me.user.id));
    await db
      .update(sessions)
      .set({ createdAt: sql`now() - interval '11 minutes'` })
      .where(eq(sessions.userId, me.user.id));
    const refused = await bob.fails(
      connectRoutes.answer,
      answer({ password: undefined }),
      "forbidden",
    );
    expect(refused.details).toEqual({ reason: SIGN_IN_AGAIN });
    expect(await codeCount()).toBe(before);
    await db.update(sessions).set({ createdAt: sql`now()` }).where(eq(sessions.userId, me.user.id));
    await bob.ok(connectRoutes.answer, answer({ password: undefined }));
    expect(await codeCount()).toBe(before + 1);
    await db
      .update(users)
      .set({ passwordHash: row?.passwordHash ?? null })
      .where(eq(users.id, me.user.id));
  });

  it("allows only what was offered, whole, and no longer than an administrator says", async () => {
    const { query } = requestOf(await registerApp(server), { scope: "drafts:write" });
    const { ticket } = await askedOf(server, ann, query);
    const cases: [string, Parameters<typeof allowing>[1]][] = [
      ["what the app did not ask for", { scopes: ["data:read"] }],
      ["what another choice needs", { scopes: ["content:publish"] }],
      ["longer than the longest", { scopes: [], expiresInDays: 91 }],
    ];
    for (const [what, choices] of cases) {
      const error = await ann.fails(
        connectRoutes.answer,
        { body: { ticket, allow: allowing(ann, choices) } },
        "invalid-request",
      );
      expect(JSON.stringify(error.details), what).toContain("body.allow.");
    }
    const back = await allow(ann, ticket, { scopes: ["drafts:write"], expiresInDays: 90 });
    expect(back.searchParams.has("code")).toBe(true);
  });

  it("is good once, for its person, in their session, for half an hour", async () => {
    const clientId = await registerApp(server);
    const { ticket } = await askedOf(server, ann, requestOf(clientId).query);
    const other = server.client();
    await other.ok(authRoutes.signIn, {
      body: { email: "ann@example.com", password: "a good password" },
    });
    const body = { ticket, allow: allowing(ann) };
    await bob.fails(connectRoutes.answer, { body: { ...body, allow: allowing(bob) } }, "conflict");
    await other.fails(connectRoutes.answer, { body }, "conflict");
    await ann.fails(
      connectRoutes.answer,
      { body: { ...body, ticket: changed(ticket) } },
      "conflict",
    );
    await ann.fails(connectRoutes.answer, { body: { ...body, ticket: "made-up" } }, "conflict");
    await ann.ok(connectRoutes.answer, { body });
    const again = await ann.fails(connectRoutes.answer, { body }, "conflict");
    expect(again.message).toMatch(/answered this already/);

    const late = await askedOf(server, ann, requestOf(clientId).query);
    server.clock.advance(TICKET_MS);
    await ann.fails(
      connectRoutes.answer,
      { body: { ticket: late.ticket, allow: allowing(ann) } },
      "conflict",
    );
    await ann.fails(
      connectRoutes.answer,
      { body: { ticket: late.ticket, allow: null } },
      "conflict",
    );
  });

  it("is to what the page showed: not to an app renamed, turned off, or gone since", async () => {
    const { db } = server.services;
    const clientId = await registerApp(server);
    const ask = async () => (await askedOf(server, ann, requestOf(clientId).query)).ticket;
    const answer = (ticket: string) => ({ body: { ticket, allow: allowing(ann) } });

    let ticket = await ask();
    await db.update(agentClients).set({ name: "Other" }).where(eq(agentClients.id, clientId));
    await ann.fails(connectRoutes.answer, answer(ticket), "conflict");

    ticket = await ask();
    await changeAgentSettings(admin, ways(true, false));
    await ann.fails(connectRoutes.answer, answer(ticket), "not-found");
    await changeAgentSettings(admin, ways(true, true));

    ticket = await ask();
    await changeAgentSettings(admin, { enabled: false });
    await ann.fails(connectRoutes.answer, answer(ticket), "not-found");
    await changeAgentSettings(admin, { enabled: true });

    ticket = await ask();
    await db.delete(agentClients).where(eq(agentClients.id, clientId));
    await ann.fails(connectRoutes.answer, answer(ticket), "not-found");
  });
});

describe("an answer to a page whose offer changed", () => {
  it("is refused, whether apps may be given more since or less, until the page is read again", async () => {
    const clientId = await registerApp(server);
    const { query } = requestOf(clientId);
    for (const [shown, since] of [
      ["metadata", "rows"],
      ["rows", "metadata"],
    ] as const) {
      await changeAgentSettings(admin, { results: shown });
      const { ticket } = await askedOf(server, admin, query);
      await changeAgentSettings(admin, { results: since });
      for (const allowed of [
        // Offered on one of the two pages alone; on both; and nothing.
        allowing(admin, { scopes: ["data:read"] }),
        allowing(admin, { scopes: ["drafts:write"] }),
        null,
      ]) {
        const body = { ticket, allow: allowed };
        const error = await admin.fails(connectRoutes.answer, { body }, "conflict");
        expect(error.message).toMatch(/Reload it/);
      }
    }
    const codes = eq(agentCodes.clientId, clientId);
    expect(await server.services.db.$count(agentCodes, codes)).toBe(0);
    const { ticket, scopes } = await askedOf(server, admin, query);
    expect(scopes).not.toContain("data:read");
    const back = await allow(admin, ticket, { scopes: ["drafts:write"] });
    expect(back.searchParams.has("code")).toBe(true);
    await changeAgentSettings(admin, { results: "rows" });
  });
});

describe("an app connected already, asking again", () => {
  const ALL = "content:read drafts:write content:publish";

  it.each<[string, AgentScope[], string, AgentScope[]]>([
    ["for more", ["drafts:write"], ALL, ["drafts:write", "content:publish"]],
    ["for more, and allowed no more", ["drafts:write"], ALL, ["drafts:write"]],
    ["for less", ["drafts:write", "content:publish"], "content:read", []],
    ["for the same", ["drafts:write"], "content:read drafts:write", ["drafts:write"]],
  ])(
    "%s, is shown with what it has, which what is allowed now takes the place of",
    async (what, had, scope, allowed) => {
      const name = `Again ${what}`;
      const clientId = await registerApp(server, { client_name: name });
      const first = await connectApp(server, ann, { clientId, choices: { scopes: had } });
      const { query, verifier } = requestOf(clientId, { scope });
      const question = await askedOf(server, ann, query);
      const [before] = (await listedAs(ann, name)).live;
      expect(question.scopes).toEqual(scope.split(" "));
      // As the account page lists it, whole: what it has, and since when.
      expect(question.connected).toEqual(before);
      expect(question.connected?.scopes).toEqual(["content:read", ...had]);
      // Being asked ends nothing.
      expect(await endpointAnswers(server, first.access)).toBe(200);

      const code = (await allow(ann, question.ticket, { scopes: allowed })).searchParams.get(
        "code",
      );
      // Ended by the answer, not by the trade: from here the app has nothing until it trades.
      expect(await endpointAnswers(server, first.access)).toBe(401);
      expect(await refusal(await refresh(server, first))).toBe("400 invalid_grant");
      expect((await listedAs(ann, name)).live).toEqual([]);

      const next = await connectedBy(
        clientId,
        await trade(server, { clientId, code: code ?? "", verifier }),
      );
      expect(next.scope).toBe(["content:read", ...allowed].join(" "));
      expect(await endpointAnswers(server, next.access)).toBe(200);
      const { live, ended } = await listedAs(ann, name);
      expect(live).toHaveLength(1);
      expect(live[0]?.scopes).toEqual(["content:read", ...allowed]);
      expect(live[0]?.id).not.toBe(before?.id);
      // What it had before is Activity's to tell, by whom and why.
      expect(ended).toEqual([]);
      const events = await server.services.db
        .select()
        .from(auditEvents)
        .where(
          and(eq(auditEvents.entityId, before?.id ?? ""), eq(auditEvents.action, "token.revoke")),
        );
      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({
        actorType: "user",
        actorId: (await ann.me()).user.id,
        details: { ended: "replaced", sentTo: "app.example" },
      });
      const [row] = await server.services.db
        .select()
        .from(accessTokens)
        .where(eq(accessTokens.id, before?.id ?? ""));
      expect(row?.revokedBy).toBe(row?.userId);
    },
  );

  it("is listed by the connection it has, though another server's clock ran ahead", async () => {
    const name = "Ahead";
    const clientId = await registerApp(server, { client_name: name });
    await connectApp(server, ann, { clientId });
    const [first] = (await listedAs(ann, name)).live;
    await connectApp(server, ann, { clientId });
    const ahead = new Date(server.clock.now().getTime() + 60_000);
    const { db } = server.services;
    await db
      .update(accessTokens)
      .set({ createdAt: ahead })
      .where(eq(accessTokens.id, first?.id ?? ""));
    const { live, ended } = await listedAs(ann, name);
    expect(live).toHaveLength(1);
    expect(ended).toEqual([]);
    // Disconnected, one of the two is left to say so.
    await ann.ok(tokenRoutes.revoke, { params: { id: live[0]?.id ?? "" } });
    const after = await listedAs(ann, name);
    expect([after.live.length, after.ended.length]).toEqual([0, 1]);
  });

  it("is not said to be connected to anyone else, nor once it is not", async () => {
    const held = await connectApp(server, ann);
    const { query } = requestOf(held.clientId);
    expect((await askedOf(server, bob, query)).connected).toBeNull();
    await post(server, "/oauth/revoke", { client_id: held.clientId, token: held.access });
    expect((await askedOf(server, ann, query)).connected).toBeNull();
  });

  it("allowed by one person, ends nothing of another's", async () => {
    const anns = await connectApp(server, ann);
    const bobs = await connectApp(server, bob, { clientId: anns.clientId });
    // Bob again, and Ann before his app traded its code.
    const coded = await codeFor(server, bob, anns.clientId);
    expect(await endpointAnswers(server, bobs.access)).toBe(401);
    expect(await endpointAnswers(server, anns.access)).toBe(200);
    await codeFor(server, ann, anns.clientId);
    expect((await trade(server, coded)).status).toBe(200);
  });

  it("declined, or refused, keeps the connection it has", async () => {
    const held = await connectApp(server, ann, { choices: { scopes: ["drafts:write"] } });
    const { ticket, connected } = await askedOf(server, ann, requestOf(held.clientId).query);
    await ann.ok(connectRoutes.answer, { body: { ticket, allow: null } });
    const refused = (choices: Parameters<typeof allowing>[1]) => ({
      body: { ticket, allow: allowing(ann, choices) },
    });
    await ann.fails(connectRoutes.answer, refused({ password: "not it at all" }), "forbidden");
    await ann.fails(
      connectRoutes.answer,
      refused({ scopes: ["content:publish"] }),
      "invalid-request",
    );
    expect(await endpointAnswers(server, held.access)).toBe(200);
    expect((await tokenRow(held.clientId)).id).toBe(connected?.id);
    expect((await refresh(server, held)).status).toBe(200);
  });

  it("in two tabs allowed one after the other, has what the second allowed", async () => {
    const held = await connectApp(server, ann);
    const { clientId } = held;
    const tab = async () => {
      const { query, verifier } = requestOf(clientId);
      const { ticket } = await askedOf(server, ann, query);
      return async (scopes: AgentScope[]) => {
        const code = (await allow(ann, ticket, { scopes })).searchParams.get("code") ?? "";
        return { clientId, code, verifier };
      };
    };
    const [one, two] = [await tab(), await tab()];
    const first = await one(["drafts:write"]);
    const second = await two([]);
    // The first tab's code would make a second connection: it ended with the second answer.
    expect(await refusal(await trade(server, first))).toBe("400 invalid_grant");
    const next = await connectedBy(clientId, await trade(server, second));
    expect(next.scope).toBe("content:read");
    // Nor does the first's coming back end what the second gave.
    expect(await refusal(await trade(server, first))).toBe("400 invalid_grant");
    expect(await endpointAnswers(server, next.access)).toBe(200);
  });

  it("is refused to a page that does not show the connection there is, until it is read again", async () => {
    const clientId = await registerApp(server);
    const { query } = requestOf(clientId);
    // Looked at before it was connected, and while an earlier connection stood.
    const never = await askedOf(server, ann, query);
    const first = await connectApp(server, ann, { clientId });
    const earlier = await askedOf(server, ann, query);
    expect(earlier.connected).not.toBeNull();
    const second = await connectApp(server, ann, { clientId });
    expect(await endpointAnswers(server, first.access)).toBe(401);
    for (const { ticket } of [never, earlier]) {
      const body = { ticket, allow: allowing(ann) };
      const error = await ann.fails(connectRoutes.answer, { body }, "conflict");
      expect(error.message).toMatch(/Reload it/);
    }
    expect(await endpointAnswers(server, second.access)).toBe(200);
    const again = await askedOf(server, ann, query);
    expect((await allow(ann, again.ticket)).searchParams.has("code")).toBe(true);
    expect(await endpointAnswers(server, second.access)).toBe(401);
  });

  it("is allowed by a page whose connection has ended meanwhile", async () => {
    const held = await connectApp(server, ann);
    const { ticket, connected } = await askedOf(server, ann, requestOf(held.clientId).query);
    await ann.ok(tokenRoutes.revoke, { params: { id: connected?.id ?? "" } });
    expect((await allow(ann, ticket)).searchParams.has("code")).toBe(true);
    // Disconnected by its person, which is all there is to say of it.
    expect((await endingsOf(held.clientId)).map((event) => event.details)).toEqual([
      expect.not.objectContaining({ ended: "replaced" }),
    ]);
  });

  it("answered twice from one page, keeps the code of the first answer", async () => {
    const held = await connectApp(server, ann);
    const { clientId } = held;
    const { query, verifier } = requestOf(clientId);
    const { ticket } = await askedOf(server, ann, query);
    const code = (await allow(ann, ticket)).searchParams.get("code") ?? "";
    const again = await ann.fails(
      connectRoutes.answer,
      { body: { ticket, allow: allowing(ann) } },
      "conflict",
    );
    expect(again.message).toMatch(/answered this already/);
    expect((await trade(server, { clientId, code, verifier })).status).toBe(200);
  });
});

describe("a code", () => {
  it("is traded for a token that is kept as hashes, with what the person chose", async () => {
    const clientId = await registerApp(server, { client_name: "Claude" });
    const coded = await codeFor(server, ann, clientId, {
      scopes: ["drafts:write"],
      expiresInDays: 7,
    });
    const response = await trade(server, coded);
    expect(response.headers.get("cache-control")).toBe("no-store");
    const body = (await response.json()) as Record<string, unknown>;
    expect(body).toEqual({
      access_token: expect.stringMatching(/^novi_oat_[0-9A-Za-z]{49}$/),
      token_type: "Bearer",
      expires_in: APP_TOKEN_MS / 1000,
      scope: "content:read drafts:write",
      refresh_token: expect.stringMatching(/^novi_ort_[0-9A-Za-z]{92}$/),
    });
    const row = await tokenRow(clientId);
    expect(row).toMatchObject({
      name: "Claude",
      scopes: ["content:read", "drafts:write"],
      datasourceIds: null,
      collectionIds: null,
      resource: RESOURCE,
      sentTo: "app.example",
    });
    expect(row.expiresAt.getTime() - row.createdAt.getTime()).toBe(7 * DAY_MS);
    const [codeRow] = await server.services.db
      .select()
      .from(agentCodes)
      .where(eq(agentCodes.clientId, clientId));
    expect((codeRow?.expiresAt.getTime() ?? 0) - (codeRow?.createdAt.getTime() ?? 0)).toBe(CODE_MS);
    expect(CODE_MS).toBeLessThanOrEqual(60_000);
    const kept = JSON.stringify([
      row,
      codeRow,
      await server.services.db.select().from(auditEvents),
    ]);
    const refreshText = String(body.refresh_token).slice("novi_ort_".length);
    for (const secret of [
      coded.code,
      coded.verifier,
      String(body.access_token),
      refreshText,
      // Neither half of it either.
      refreshText.slice(0, 43),
      refreshText.slice(43, 86),
    ]) {
      expect(kept).not.toContain(secret);
    }
    expect(await endpointAnswers(server, String(body.access_token))).toBe(200);
  });

  it("is refused to anything but its own app's right request, which still works after", async () => {
    const clientId = await registerApp(server);
    const other = await registerApp(server);
    const coded = await codeFor(server, ann, clientId);
    const cases: [string, Record<string, string | undefined>, string][] = [
      ["another app", { client_id: other }, "400 invalid_grant"],
      ["an app nobody knows", { client_id: "nobody" }, "401 invalid_client"],
      ["no app", { client_id: undefined }, "400 invalid_request"],
      ["another verifier", { code_verifier: "a".repeat(43) }, "400 invalid_grant"],
      [
        "the challenge as its verifier",
        { code_verifier: challengeFor(coded.verifier) },
        "400 invalid_grant",
      ],
      ["a verifier no app may send", { code_verifier: "short" }, "400 invalid_grant"],
      ["no verifier", { code_verifier: undefined }, "400 invalid_request"],
      ["another address", { redirect_uri: `${CALLBACK}/x` }, "400 invalid_grant"],
      ["another resource", { resource: `${SITE}/other` }, "400 invalid_target"],
      ["another code", { code: `${coded.code.slice(0, -1)}_` }, "400 invalid_grant"],
      ["no code", { code: undefined }, "400 invalid_request"],
      ["no grant", { grant_type: undefined }, "400 invalid_request"],
      ["a grant there is not", { grant_type: "password" }, "400 unsupported_grant_type"],
      [
        "the code as a refresh token",
        { grant_type: "refresh_token", refresh_token: coded.code },
        "400 invalid_grant",
      ],
    ];
    for (const [what, change, expected] of cases) {
      const response = await trade(server, coded, change);
      expect(response.headers.get("cache-control"), what).toBe("no-store");
      expect(await refusal(response), what).toBe(expected);
    }
    // None of them used it up. What the app leaves out is what the person answered.
    const right = await trade(server, coded, { redirect_uri: undefined, resource: undefined });
    expect(right.status).toBe(200);
  });

  it("is good for a minute, on the database's clock", async () => {
    const coded = await codeFor(server, ann, await registerApp(server));
    await server.services.db
      .update(agentCodes)
      .set({ expiresAt: sql`now()` })
      .where(eq(agentCodes.clientId, coded.clientId));
    expect(await refusal(await trade(server, coded))).toBe("400 invalid_grant");
    // A server whose own clock runs ahead takes one made just now.
    const other = await codeFor(server, ann, coded.clientId);
    server.clock.advance(CODE_MS * 2);
    expect((await trade(server, other)).status).toBe(200);
  });

  it("used a second time by its app ends what the first use gave", async () => {
    const coded = await codeFor(server, ann, await registerApp(server));
    const held = await connectedBy(coded.clientId, await trade(server, coded));
    expect(await endpointAnswers(server, held.access)).toBe(200);
    // Without the verifier it is only someone who saw the code go by: nothing ends.
    const seen = await trade(server, coded, { code_verifier: "a".repeat(43) });
    expect(await refusal(seen)).toBe("400 invalid_grant");
    expect(await endpointAnswers(server, held.access)).toBe(200);

    expect(await refusal(await trade(server, coded))).toBe("400 invalid_grant");
    expect(await endpointAnswers(server, held.access)).toBe(401);
    expect(await refusal(await refresh(server, held))).toBe("400 invalid_grant");
    const events = await endingsOf(coded.clientId);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      actorType: "system",
      details: { reused: "code", sentTo: "app.example" },
    });
  });

  it("dies with what its person does to end their agents", async () => {
    const cai = await server.addUser(admin, { email: "cai@example.com", name: "Cai" });
    const coded = await codeFor(server, cai, await registerApp(server));
    await cai.ok(authRoutes.signOutEverywhere, { body: {} });
    // Back again, so nothing but the code itself is in the way.
    await cai.ok(authRoutes.signIn, {
      body: { email: "cai@example.com", password: "a good password" },
    });
    expect(await refusal(await trade(server, coded))).toBe("400 invalid_grant");
  });

  it("is not traded for a person who may not act through an agent now", async () => {
    const eve = await server.addUser(admin, { email: "eve@example.com", name: "Eve" });
    const coded = await codeFor(server, eve, await registerApp(server));
    const [{ userId } = { userId: "" }] = await server.services.db
      .select({ userId: agentCodes.userId })
      .from(agentCodes)
      .where(eq(agentCodes.clientId, coded.clientId));
    // An administrator ends their sessions: nothing acts for them until they sign in again.
    await admin.ok(userRoutes.signOutEverywhere, { params: { id: userId } });
    expect(await refusal(await trade(server, coded))).toBe("400 invalid_grant");
    const made = eq(accessTokens.clientId, coded.clientId);
    expect(await server.services.db.$count(accessTokens, made)).toBe(0);
  });

  it("makes no more tokens than a person may hold", async () => {
    const dee = await server.addUser(admin, { email: "dee@example.com", name: "Dee" });
    for (let held = 0; held < MAX_TOKENS_PER_PERSON - 1; held++) await makeToken(dee, []);
    const first = await codeFor(server, dee, await registerApp(server));
    const second = await codeFor(server, dee, await registerApp(server));
    const held = await connectedBy(first.clientId, await trade(server, first));
    expect(await refusal(await trade(server, second))).toBe("400 invalid_grant");
    const { ticket } = await askedOf(server, dee, requestOf(second.clientId).query);
    const full = await dee.fails(
      connectRoutes.answer,
      { body: { ticket, allow: allowing(dee) } },
      "conflict",
    );
    expect(full.message).toContain(String(MAX_TOKENS_PER_PERSON));
    // One in place of another is no more than there were.
    const next = await connectApp(server, dee, { clientId: held.clientId });
    expect(await endpointAnswers(server, next.access)).toBe(200);
  });
});

describe("a refresh token", () => {
  it("is traded for a new one, and the access token before it ends", async () => {
    const held = await connectApp(server, ann);
    const id = (await tokenRow(held.clientId)).id;
    const next = await connectedBy(held.clientId, await refresh(server, held));
    expect(next.access).not.toBe(held.access);
    expect(next.refresh).not.toBe(held.refresh);
    expect(next).toMatchObject({ scope: held.scope, expiresIn: APP_TOKEN_MS / 1000 });
    expect(await endpointAnswers(server, held.access)).toBe(401);
    expect(await endpointAnswers(server, next.access)).toBe(200);
    // The same row: its budgets, drafts, and events go on naming it.
    expect((await tokenRow(held.clientId)).id).toBe(id);
  });

  it("used a second time ends the connection, whoever brings it", async () => {
    const held = await connectApp(server, ann);
    const next = await connectedBy(held.clientId, await refresh(server, held));
    const last = await connectedBy(held.clientId, await refresh(server, next));
    // The first of three: known as spent however long ago it was used.
    expect(await refusal(await refresh(server, held, {}, { ip: "192.0.2.77" }))).toBe(
      "400 invalid_grant",
    );
    expect(await endpointAnswers(server, last.access)).toBe(401);
    expect(await refusal(await refresh(server, last))).toBe("400 invalid_grant");
    const events = await endingsOf(held.clientId);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      actorType: "system",
      details: { reused: "refresh-token", sentTo: "app.example" },
    });
  });

  it("is refused to anything but its own app's right request, which still works after", async () => {
    const held = await connectApp(server, ann, { choices: { scopes: ["drafts:write"] } });
    const other = await registerApp(server);
    const cases: [string, Record<string, string | undefined>, string][] = [
      ["another app", { client_id: other }, "400 invalid_grant"],
      ["another resource", { resource: "https://other.test/mcp" }, "400 invalid_target"],
      ["more than was allowed", { scope: "content:read data:read" }, "400 invalid_scope"],
      ["one made up", { refresh_token: madeUpRefreshToken() }, "400 invalid_grant"],
      ["the access token", { refresh_token: held.access }, "400 invalid_grant"],
      ["none", { refresh_token: undefined }, "400 invalid_request"],
    ];
    for (const [what, change, expected] of cases) {
      expect(await refusal(await refresh(server, held, change)), what).toBe(expected);
    }
    // Asked for less, it is given all it was allowed, and says so.
    const next = await connectedBy(
      held.clientId,
      await refresh(server, held, { scope: "content:read" }),
    );
    expect(next.scope).toBe("content:read drafts:write");
  });

  it("outlives the hour of its access token, and not the days its person chose", async () => {
    const held = await connectApp(server, ann, { choices: { expiresInDays: 1 } });
    server.clock.advance(APP_TOKEN_MS);
    expect(await endpointAnswers(server, held.access)).toBe(401);
    let next = await connectedBy(held.clientId, await refresh(server, held));
    expect(await endpointAnswers(server, next.access)).toBe(200);
    // Near the end, the access token ends with the connection.
    server.clock.advance(DAY_MS - APP_TOKEN_MS - 60_000);
    next = await connectedBy(held.clientId, await refresh(server, next));
    expect(next.expiresIn).toBe(60);
    server.clock.advance(60_000);
    expect(await endpointAnswers(server, next.access)).toBe(401);
    expect(await refusal(await refresh(server, next))).toBe("400 invalid_grant");
  });

  it("is not given to an app that did not ask, whose access token lasts as long as it is connected", async () => {
    const clientId = await registerApp(server, { grant_types: ["authorization_code"] });
    const held = await connectApp(server, ann, { clientId, choices: { expiresInDays: 7 } });
    expect(held.refresh).toBe("");
    expect(held.expiresIn).toBe((7 * DAY_MS) / 1000);
  });

  it("is not used up by a refusal for what its person may not do now", async () => {
    const eli = await server.addUser(admin, { email: "eli@example.com", name: "Eli" });
    const held = await connectApp(server, eli);
    const { user } = await eli.me();
    await admin.ok(userRoutes.signOutEverywhere, { params: { id: user.id } });
    expect(await refusal(await refresh(server, held))).toBe("400 invalid_grant");
    await eli.ok(authRoutes.signIn, {
      body: { email: "eli@example.com", password: "a good password" },
    });
    expect((await refresh(server, held)).status).toBe(200);
  });

  it("counts against the requests a minute, and waits without being used up", async () => {
    const usual = (await admin.ok(agentAdminRoutes.settings, {})).settings.requestsPerMinute;
    const held = await connectApp(server, ann);
    await changeAgentSettings(admin, { requestsPerMinute: { token: 1, person: 1_000 } });
    expect(await endpointAnswers(server, held.access)).toBe(200);
    const waits = await refresh(server, held);
    expect(waits.headers.get("retry-after")).toMatch(/^\d+$/);
    expect(await refusal(waits)).toBe("429 too_many_requests");
    await changeAgentSettings(admin, { requestsPerMinute: usual });
    expect((await refresh(server, held)).status).toBe(200);
  });
});

describe("what an app holds is a token", () => {
  /** What `end` does to an app's connection: whether it still works after, and after `mend`. */
  const ends: [string, (held: Held) => Promise<unknown>, ((held: Held) => Promise<unknown>)?][] = [
    [
      "its person disconnects it",
      ({ person, id }) => person.ok(tokenRoutes.revoke, { params: { id } }),
    ],
    [
      "an administrator disconnects it",
      ({ id }) => admin.ok(agentAdminRoutes.revoke, { params: { id } }),
    ],
    [
      "its person signs out everywhere",
      ({ person }) => person.ok(authRoutes.signOutEverywhere, { body: {} }),
      ({ person, email }) =>
        person.ok(authRoutes.signIn, { body: { email, password: "a good password" } }),
    ],
    [
      "its person changes their password",
      ({ person }) =>
        person.ok(meRoutes.changePassword, {
          body: { currentPassword: "a good password", newPassword: "another good one" },
        }),
    ],
    [
      "its person is deactivated",
      ({ userId }) => changePerson(admin, userId, { active: false }),
      ({ userId }) => changePerson(admin, userId, { active: true }),
    ],
    [
      "the app gives it up",
      ({ clientId, access }) =>
        post(server, "/oauth/revoke", { client_id: clientId, token: access }),
    ],
    [
      "the app gives up its refresh token",
      ({ clientId, refresh: token }) =>
        post(server, "/oauth/revoke", {
          client_id: clientId,
          token,
          token_type_hint: "refresh_token",
        }),
    ],
  ];
  interface Held {
    person: TestClient;
    email: string;
    userId: string;
    id: string;
    clientId: string;
    access: string;
    refresh: string;
  }
  let made = 0;
  async function holding(): Promise<Held> {
    const email = `person${++made}@example.com`;
    const person = await server.addUser(admin, { email, name: `Person ${made}` });
    const held = await connectApp(server, person);
    const { id, userId } = await tokenRow(held.clientId);
    return { ...held, person, email, userId, id };
  }

  it.each(ends)("that ends for good when %s", async (_, end, mend) => {
    const held = await holding();
    expect(await endpointAnswers(server, held.access)).toBe(200);
    await end(held);
    expect(await endpointAnswers(server, held.access)).toBe(401);
    expect(await refusal(await refresh(server, held))).toBe("400 invalid_grant");
    if (mend) {
      await mend(held);
      expect(await endpointAnswers(server, held.access)).toBe(401);
      expect(await refusal(await refresh(server, held))).toBe("400 invalid_grant");
    }
  });

  it("that waits while its app may not connect, agents are off, or its person's sessions were ended", async () => {
    const held = await holding();
    const works = () => endpointAnswers(server, held.access);
    await changeAgentSettings(admin, ways(true, false));
    expect(await works()).toBe(401);
    // An app of a way turned off is not known, so it is not told its token is bad.
    expect(await refusal(await refresh(server, held))).toBe("401 invalid_client");
    await changeAgentSettings(admin, ways(true, true));
    expect(await works()).toBe(200);
    await changeAgentSettings(admin, { enabled: false });
    expect(await works()).toBe(404);
    expect((await refresh(server, held)).status).toBe(404);
    await changeAgentSettings(admin, { enabled: true });
    expect(await works()).toBe(200);
    await admin.ok(userRoutes.signOutEverywhere, { params: { id: held.userId } });
    expect(await works()).toBe(401);
    await held.person.ok(authRoutes.signIn, {
      body: { email: held.email, password: "a good password" },
    });
    expect(await works()).toBe(200);
  });

  it("kept by a person who says to keep theirs", async () => {
    const held = await holding();
    await held.person.ok(authRoutes.signOutEverywhere, { body: { revokeTokens: false } });
    expect(await endpointAnswers(server, held.access)).toBe(200);
  });

  it("under the same budget as a personal token", async () => {
    const usual = (await admin.ok(agentAdminRoutes.settings, {})).settings.tokenBudget;
    const held = await connectApp(server, ann, { choices: { scopes: ["drafts:write"] } });
    const app = await connect(server, held.access);
    await changeAgentSettings(admin, { tokenBudget: { ...usual, calls: 1 } });
    const call = () => app.callTool({ name: "list_data_sources", arguments: {} });
    expect((await call()).isError).not.toBe(true);
    expect(await call()).toMatchObject({
      isError: true,
      structuredContent: { error: { code: "rate-limited" } },
    });
    // A new access token is the same token: its day's budget is spent still.
    const next = await connectedBy(held.clientId, await refresh(server, held));
    const again = await connect(server, next.access);
    expect(await again.callTool({ name: "list_data_sources", arguments: {} })).toMatchObject({
      isError: true,
    });
    await changeAgentSettings(admin, { tokenBudget: usual });
    await Promise.all([app.close(), again.close()]);
  });

  it("shown the tools its person could still allow it, as a personal one is not", async () => {
    /** The scopes of the tools a token is shown. */
    const shown = async (token: string) => {
      const client = await connect(server, token);
      const tools = (await client.listTools()).tools.map(({ name }) =>
        server.services.tools.get(name),
      );
      await client.close();
      return AGENT_SCOPES.filter((scope) => tools.some((tool) => tool?.scope === scope));
    };
    const reading = (await connectApp(server, admin)).access;
    const all = ["content:read", "data:read", "drafts:write", "content:publish"];
    expect(await shown(reading)).toEqual(all);
    // Ann reaches no data, so there are no rows to ask her for.
    const hers = (await connectApp(server, ann, { choices: { scopes: ["drafts:write"] } })).access;
    expect(await shown(hers)).toEqual(["content:read", "drafts:write", "content:publish"]);
    expect(await shown((await makeToken(admin, [])).secret)).toEqual(["content:read"]);
    // Nor anyone, where results may hold none.
    await changeAgentSettings(admin, { results: "metadata" });
    try {
      expect(await shown(reading)).toEqual(["content:read", "drafts:write", "content:publish"]);
    } finally {
      await changeAgentSettings(admin, { results: "rows" });
    }
  });

  it("that is told which scopes to ask for when it lacks one, and recorded, as a personal one is not", async () => {
    const held = await connectApp(server, ann);
    const { secret } = await makeToken(ann, []);
    const lacks = await callOf(server, held.access, "draft_question");
    expect(lacks.status).toBe(403);
    const challenge = lacks.headers.get("www-authenticate") ?? "";
    expect(challenge).toContain('error="insufficient_scope"');
    expect(challenge).toContain('scope="content:read drafts:write"');
    expect(challenge).toContain("resource_metadata=");
    const [event] = await server.services.db
      .select()
      .from(auditEvents)
      .where(eq(auditEvents.agentTokenId, (await tokenRow(held.clientId)).id));
    expect(event).toMatchObject({ action: "agent.call", details: { outcome: "not-found" } });
    // A tool there is not, one she could not allow it, and a personal token, are answered as ever.
    expect((await callOf(server, held.access, "no_such_tool")).status).toBe(200);
    expect((await callOf(server, held.access, "run_query")).status).toBe(200);
    expect((await callOf(server, secret, "draft_question")).status).toBe(200);
  });

  it("listed with its app to its person and to administrators, and to nobody else", async () => {
    const held = await holding();
    const app = { kind: "dynamic", address: null, sentTo: "app.example" };
    const own = (await held.person.ok(tokenRoutes.list, {})).tokens;
    expect(own).toHaveLength(1);
    expect(own[0]).toMatchObject({ id: held.id, name: "Test app", app, lastUsedAt: null });
    expect((await ann.ok(tokenRoutes.list, {})).tokens.map((token) => token.id)).not.toContain(
      held.id,
    );
    await ann.fails(tokenRoutes.revoke, { params: { id: held.id } }, "not-found");
    const all = (await admin.ok(agentAdminRoutes.tokens, { query: { limit: 100 } })).tokens;
    expect(all.find((token) => token.id === held.id)).toMatchObject({
      app,
      owner: { id: held.userId },
    });
    expect(JSON.stringify([own, all])).not.toContain(held.access);
  });

  it("recorded when it is given, with where its person was sent, and never its text", async () => {
    const held = await holding();
    const events = await server.services.db
      .select()
      .from(auditEvents)
      .where(eq(auditEvents.entityId, held.id));
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      action: "token.create",
      actorId: held.userId,
      details: { sentTo: "app.example", scopes: ["content:read"], days: 30 },
    });
  });
});

describe("giving a token up", () => {
  const giveUp = (form: Record<string, string>) => post(server, "/oauth/revoke", form);

  it("ends only the app's own, and tells of another's nothing but that it is not its", async () => {
    const held = await connectApp(server, ann);
    const other = await registerApp(server);
    for (const token of [held.access, held.refresh]) {
      expect(await refusal(await giveUp({ client_id: other, token }))).toBe("400 invalid_grant");
    }
    expect(await endpointAnswers(server, held.access)).toBe(200);
  });

  it("is done already for text that is no token of anyone's", async () => {
    const clientId = await registerApp(server);
    const { secret } = await makeToken(ann, []);
    for (const token of ["anything", madeUpRefreshToken(), secret]) {
      expect((await giveUp({ client_id: clientId, token })).status, token.slice(0, 9)).toBe(200);
    }
    // A personal token is no app's to end.
    expect(await endpointAnswers(server, secret)).toBe(200);
    expect(await refusal(await giveUp({ client_id: clientId }))).toBe("400 invalid_request");
  });
});

describe("an app kept to a collection", () => {
  const collection = async (name: string) =>
    (
      await ann.ok(collectionRoutes.create, {
        body: { name, parentId: (await ann.me()).user.personalCollectionId },
      })
    ).id;
  const deleted = async (id: string) => {
    await trash(server, ann, "collection", id);
    return deleteForGood(ann, "collection", id);
  };
  const INVALID = "400 invalid_grant";

  it("is allowed none that was deleted, never was, or that its person may not see", async () => {
    const gone = await collection("Gone");
    await deleted(gone);
    const unseen = (await bob.me()).user.personalCollectionId;
    const stays = await collection("Here");
    const clientId = await registerApp(server);
    for (const each of [gone, newId(), unseen]) {
      const { ticket } = await askedOf(server, ann, requestOf(clientId).query);
      const body = { ticket, allow: allowing(ann, { collectionIds: [stays, each] }) };
      const answer = await ann.call(connectRoutes.answer, { body });
      expect(answer.status).toBe(400);
      expect(answer.body).toMatchObject({
        error: {
          message: expect.stringContaining("was deleted, or you do not have access to it"),
          details: { issues: [{ path: "body.allow.collectionIds" }] },
        },
      });
    }
  });

  it("gets nothing for its code once that is deleted, though another is left", async () => {
    const [going, stays] = [await collection("Going"), await collection("Staying")];
    const clientId = await registerApp(server);
    const coded = await codeFor(server, ann, clientId, { collectionIds: [going, stays] });
    await deleted(going);
    expect(await refusal(await trade(server, coded))).toBe(INVALID);
  });

  it("gets nothing for a code whose collection is not there, however it went", async () => {
    const clientId = await registerApp(server);
    const stays = await collection("Staying on");
    const coded = await codeFor(server, ann, clientId, { collectionIds: [stays] });
    // As a deletion that ended between the code's being read and its token's being made leaves it.
    await server.services.db
      .update(agentCodes)
      .set({ collectionIds: [stays, newId()] })
      .where(eq(agentCodes.clientId, clientId));
    expect(await refusal(await trade(server, coded))).toBe(INVALID);
  });

  it("is disconnected with the last it was kept to, for its refresh token too", async () => {
    const only = await collection("The only one");
    const held = await connectApp(server, ann, { choices: { collectionIds: [only] } });
    expect((await deleted(only)).tokens).toBe(1);
    expect((await callOf(server, held.access, "find_content", {})).status).toBe(401);
    expect(await refusal(await refresh(server, held))).toBe(INVALID);
  });
});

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

/** A tool called with `token`, as a client that began in 2025 calls it. */
function callOf(
  novi: TestServer,
  token: string,
  name: string,
  args: Record<string, unknown> = {},
): Promise<Response> {
  return Promise.resolve(
    novi.app.request(RESOURCE, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        "mcp-protocol-version": "2025-11-25",
        authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 7,
        method: "tools/call",
        params: { name, arguments: args },
      }),
    }),
  );
}

describe("the logs", () => {
  it("hold no code, token, verifier, challenge, ticket, or state", async () => {
    const clientId = await registerApp(server);
    const { query, verifier, state } = requestOf(clientId);
    const { ticket } = await askedOf(server, ann, query);
    const code = (await allow(ann, ticket)).searchParams.get("code") ?? "";
    const held = await connectedBy(clientId, await trade(server, { clientId, code, verifier }));
    const next = await connectedBy(clientId, await refresh(server, held));
    await refresh(server, held);
    await trade(server, { clientId, code, verifier });
    await trade(server, { clientId, code: "wrong-code-of-an-app", verifier });
    await post(server, "/oauth/revoke", { client_id: clientId, token: next.access });
    const lines = JSON.stringify(server.logs.lines);
    expect(server.logs.lines.length).toBeGreaterThan(0);
    for (const [what, secret] of Object.entries({
      code,
      verifier,
      challenge: challengeFor(verifier),
      state,
      ticket,
      access: held.access,
      refresh: held.refresh,
      next: next.refresh,
      wrong: "wrong-code-of-an-app",
      query,
    })) {
      expect(secret, what).not.toBe("");
      expect(lines.includes(secret), what).toBe(false);
    }
  });
});
