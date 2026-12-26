import {
  agentAppAdminRoutes,
  connectRoutes,
  draftRoutes,
  MAX_REDIRECT_ADDRESSES,
  MAX_REGISTERED_APPS,
  newId,
  tokenRoutes,
} from "@novi/core";
import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  MAX_UNUSED_REGISTRATIONS,
  REGISTRATIONS_PER_ADDRESS,
  UNUSED_APP_MS,
} from "../src/agents/authorization/apps.ts";
import { CODE_KEPT_MS } from "../src/agents/authorization/codes.ts";
import { agentClients, agentCodes, auditEvents } from "../src/db/schema.ts";
import { changeAgentSettings, turnOnAgents } from "./support/agents.ts";
import {
  askedOf,
  CALLBACK,
  codeFor,
  connectApp,
  connectedBy,
  createConnectServer,
  endpointAnswers,
  pageRequest,
  post,
  refresh,
  refusal,
  register,
  registerApp,
  requestOf,
  trade,
  ways,
} from "./support/app-client.ts";
import type { TestClient, TestServer } from "./support/server.ts";

/**
 * How an app becomes known here: by registering itself, within bounds a
 * stranger cannot push, and by an administrator's hand, with or without a
 * secret to prove itself by. The third way, a document, is in
 * `agents-connect-documents.test.ts`.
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
  await turnOnAgents(admin);
});

afterAll(async () => {
  await server?.stop();
});

const clientRow = async (id: string) =>
  (await server.services.db.select().from(agentClients).where(eq(agentClients.id, id)))[0];

describe("an app that registers itself", () => {
  it("is told what was kept, which is what Novi does and not what it claims", async () => {
    const response = await register(server, {
      client_name: "Claude",
      redirect_uris: [CALLBACK, "http://localhost:3118/callback", CALLBACK],
      grant_types: ["authorization_code", "refresh_token", "client_credentials"],
      token_endpoint_auth_method: "client_secret_basic",
      logo_uri: "https://app.example/logo.png",
      client_uri: "https://app.example",
      scope: "everything",
      software_id: "x",
    });
    expect(response.status).toBe(201);
    expect(response.headers.get("cache-control")).toBe("no-store");
    const body = (await response.json()) as { client_id: string };
    expect(body).toEqual({
      client_id: expect.stringMatching(/^[0-9a-f-]{36}$/),
      client_id_issued_at: Math.floor(server.clock.now().getTime() / 1000),
      client_name: "Claude",
      redirect_uris: [CALLBACK, "http://localhost:3118/callback"],
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      // No stranger is given a secret, whatever it asks for.
      token_endpoint_auth_method: "none",
    });
    const row = await clientRow(body.client_id);
    expect(row).toMatchObject({ kind: "dynamic", secretHash: null, address: null });
    // Nothing else it said is kept.
    expect(JSON.stringify(row)).not.toMatch(/logo|everything|software/);
  });

  it("without a name is said to have none", async () => {
    const id = await registerApp(server, { client_name: "​ \n" });
    expect((await clientRow(id))?.name).toBe("An app without a name");
  });

  it.each<[string, Record<string, unknown> | string, string]>([
    ["no address", { redirect_uris: undefined }, "400 invalid_redirect_uri"],
    ["an empty list of them", { redirect_uris: [] }, "400 invalid_redirect_uri"],
    ["plain http", { redirect_uris: ["http://app.example/x"] }, "400 invalid_redirect_uri"],
    ["one good and one bad", { redirect_uris: [CALLBACK, "app:/x"] }, "400 invalid_redirect_uri"],
    ["a fragment", { redirect_uris: [`${CALLBACK}#x`] }, "400 invalid_redirect_uri"],
    ["a user name", { redirect_uris: ["https://a@app.example/"] }, "400 invalid_redirect_uri"],
    [
      "too many addresses",
      {
        redirect_uris: Array.from(
          { length: MAX_REDIRECT_ADDRESSES + 1 },
          (_, at) => `${CALLBACK}/${at}`,
        ),
      },
      "400 invalid_redirect_uri",
    ],
    ["addresses that are no text", { redirect_uris: [1] }, "400 invalid_client_metadata"],
    ["another grant alone", { grant_types: ["client_credentials"] }, "400 invalid_client_metadata"],
    ["another response type", { response_types: ["token"] }, "400 invalid_client_metadata"],
    ["a name that is no text", { client_name: 1 }, "400 invalid_client_metadata"],
    ["a name holding NUL", { client_name: "Cla\0ude" }, "400 invalid_client_metadata"],
    [
      "a name with half a character",
      { client_name: "Claude \ud83d" },
      "400 invalid_client_metadata",
    ],
    ["a list", "[]", "400 invalid_client_metadata"],
    ["what is no JSON", "{", "400 invalid_client_metadata"],
    ["more than is read", `{"x":"${"a".repeat(20_000)}"}`, "413 invalid_request"],
  ])("with %s is refused", async (_, claim, expected) => {
    // From an address of its own: these are refusals, not registrations.
    expect(await refusal(await register(server, claim, "192.0.2.60"))).toBe(expected);
  });

  it("is not read at all where its bytes are not UTF-8, nor is a form", async () => {
    const latin1 = (path: string, type: string, text: string) =>
      server.app.request(
        path,
        { method: "POST", headers: { "content-type": type }, body: Buffer.from(text, "latin1") },
        { incoming: { socket: { remoteAddress: "192.0.2.61" } } },
      );
    const claim = JSON.stringify({ client_name: "caf\xe9", redirect_uris: [CALLBACK] });
    const json = await latin1("/oauth/register", "application/json", claim);
    expect(await refusal(json)).toBe("400 invalid_request");
    const form = "application/x-www-form-urlencoded";
    for (const path of ["/oauth/token", "/oauth/revoke"]) {
      const sent = await latin1(path, form, "client_id=caf\xe9&token=x");
      expect(await refusal(sent), path).toBe("400 invalid_request");
    }
  });

  it("over and over is stopped at its address, and stops nobody else", async () => {
    const ip = "192.0.2.61";
    for (let made = 0; made < REGISTRATIONS_PER_ADDRESS.max; made++) {
      expect((await register(server, {}, ip)).status).toBe(201);
    }
    const stopped = await register(server, {}, ip);
    expect(await refusal(stopped)).toBe("429 too_many_requests");
    expect(Number(stopped.headers.get("retry-after"))).toBeGreaterThan(0);
    // An IPv6 network is one address, however many it holds.
    const ip6 = (at: number) => `2001:db8:1:2::${at.toString(16)}`;
    for (let made = 0; made < REGISTRATIONS_PER_ADDRESS.max; made++) {
      expect((await register(server, {}, ip6(made + 1))).status).toBe(201);
    }
    expect((await register(server, {}, ip6(0xffff))).status).toBe(429);
    expect((await register(server, {}, "2001:db8:1:3::1")).status).toBe(201);
  });
});

describe("apps nobody connects", () => {
  let own: TestServer;
  let boss: TestClient;
  beforeAll(async () => {
    own = await createConnectServer();
    boss = await own.setupAdmin();
    await turnOnAgents(boss);
  });
  afterAll(() => own?.stop());

  const dynamic = () => own.services.db.$count(agentClients, eq(agentClients.kind, "dynamic"));
  /** What the job that runs each hour does. */
  const pruned = async () => {
    const { db, jobs } = own.services;
    await jobs.enqueue(db, { kind: "agents-prune" });
    expect(await jobs.runDue()).toBeGreaterThan(0);
  };

  it("are kept to a number, a day, and no longer, and those once connected are not among them", async () => {
    const { db } = own.services;
    const held = await connectApp(own, boss);
    // Connected once, and disconnected: remembered, for whoever may allow it again.
    const ended = await connectApp(own, boss);
    await post(own, "/oauth/revoke", { client_id: ended.clientId, token: ended.access });
    // Its code is long gone, so nothing but having been connected keeps it.
    await db.delete(agentCodes).where(eq(agentCodes.clientId, ended.clientId));
    // Allowed today, and its code not traded: someone is connecting it.
    const allowed = await codeFor(own, boss, await registerApp(own));
    // As many strangers as there is room for but one, from as many addresses as it takes.
    const now = own.clock.now();
    await db.insert(agentClients).values(
      Array.from({ length: MAX_UNUSED_REGISTRATIONS - 1 }, () => ({
        id: newId(now.getTime()),
        kind: "dynamic" as const,
        name: "Stranger",
        redirectUris: [CALLBACK],
        refreshes: false,
        createdAt: now,
      })),
    );
    await registerApp(own);
    const full = await register(own);
    expect(await refusal(full)).toBe("503 temporarily_unavailable");
    expect(full.headers.get("retry-after")).toBe("3600");
    // Those that are used go on, and an administrator's hand is not held.
    expect((await refresh(own, held)).status).toBe(200);
    await boss.ok(agentAppAdminRoutes.create, {
      body: { name: "By hand", addresses: [CALLBACK], secret: false },
    });

    // Nothing goes before its day is over.
    own.clock.advance(UNUSED_APP_MS - 1);
    await pruned();
    expect(await dynamic()).toBe(MAX_UNUSED_REGISTRATIONS + 3);
    own.clock.advance(2);
    await pruned();
    const left = await db
      .select({ id: agentClients.id })
      .from(agentClients)
      .where(eq(agentClients.kind, "dynamic"));
    expect(left.map((row) => row.id).sort()).toEqual(
      [held.clientId, ended.clientId, allowed.clientId].sort(),
    );
    expect((await register(own)).status).toBe(201);
    expect(await db.$count(agentClients, eq(agentClients.kind, "registered"))).toBe(1);
  });

  it("go once the code someone allowed is a day old and was never traded", async () => {
    const { db } = own.services;
    const coded = await codeFor(own, boss, await registerApp(own));
    const known = () => db.$count(agentClients, eq(agentClients.id, coded.clientId));
    own.clock.advance(UNUSED_APP_MS + 1);
    await pruned();
    expect(await known()).toBe(1);
    await db
      .update(agentCodes)
      .set({ createdAt: new Date(Date.now() - CODE_KEPT_MS - 60_000) })
      .where(eq(agentCodes.clientId, coded.clientId));
    await pruned();
    expect(await db.$count(agentCodes, eq(agentCodes.clientId, coded.clientId))).toBe(0);
    expect(await known()).toBe(0);
  });
});

describe("an app an administrator registers", () => {
  const input = { name: "Assistant", addresses: [CALLBACK], secret: true };

  it("is registered, listed, and removed by administrators alone", async () => {
    await ann.fails(agentAppAdminRoutes.list, {}, "forbidden");
    await ann.fails(agentAppAdminRoutes.create, { body: input }, "forbidden");
    await ann.fails(agentAppAdminRoutes.remove, { params: { id: newId() } }, "forbidden");
    await server.client().fails(agentAppAdminRoutes.list, {}, "unauthenticated");
    await admin.fails(agentAppAdminRoutes.remove, { params: { id: newId() } }, "not-found");
    // An app that registered itself is not one of them.
    const itself = await registerApp(server);
    await admin.fails(agentAppAdminRoutes.remove, { params: { id: itself } }, "not-found");
    expect((await admin.ok(agentAppAdminRoutes.list, {})).apps).toEqual([]);
  });

  it("has its secret shown once, and its making and end recorded", async () => {
    const { app, secret } = await admin.ok(agentAppAdminRoutes.create, { body: input });
    expect(app).toMatchObject({
      name: "Assistant",
      addresses: [CALLBACK],
      secret: true,
      people: 0,
    });
    expect(secret).toMatch(/^[A-Za-z0-9_-]{43}$/);
    const listed = await admin.ok(agentAppAdminRoutes.list, {});
    expect(listed.apps).toEqual([app]);
    const kept = JSON.stringify([
      listed,
      await clientRow(app.id),
      await server.services.db.select().from(auditEvents),
      server.logs.lines,
    ]);
    expect(kept).not.toContain(secret);
    await admin.ok(agentAppAdminRoutes.remove, { params: { id: app.id } });
    const events = await server.services.db
      .select({ action: auditEvents.action, details: auditEvents.details })
      .from(auditEvents)
      .where(and(eq(auditEvents.entityType, "agent-app"), eq(auditEvents.entityId, app.id)));
    expect(events).toHaveLength(2);
    expect(events).toEqual(
      expect.arrayContaining([
        { action: "agent-app.create", details: { name: "Assistant", secret: true } },
        { action: "agent-app.delete", details: { name: "Assistant" } },
      ]),
    );
  });

  it("names only addresses a person may be sent to", async () => {
    for (const address of ["http://app.example/x", "app:/x", `${CALLBACK}#x`, "https:///x"]) {
      await admin.fails(
        agentAppAdminRoutes.create,
        { body: { ...input, addresses: [address] } },
        "invalid-request",
      );
    }
  });

  it("proves itself with its secret, in one way, and one without a secret brings none", async () => {
    const hand = await admin.ok(agentAppAdminRoutes.create, { body: input });
    const open = await admin.ok(agentAppAdminRoutes.create, {
      body: { ...input, name: "Open", secret: false },
    });
    const secret = hand.secret ?? "";
    expect(open.secret).toBeNull();
    const id = hand.app.id;
    const basic = (user: string, password: string) => ({
      authorization: `Basic ${Buffer.from(`${encodeURIComponent(user)}:${encodeURIComponent(password)}`).toString("base64")}`,
    });
    const coded = await codeFor(server, ann, id);
    const cases: [string, Record<string, string | undefined>, Record<string, string>, string][] = [
      ["no secret", {}, {}, "401 invalid_client"],
      ["another secret", { client_secret: "x".repeat(43) }, {}, "401 invalid_client"],
      ["another secret, in the header", {}, basic(id, "x"), "401 invalid_client"],
      ["an empty secret, in the header", {}, basic(id, ""), "401 invalid_client"],
      ["a header that is no such thing", {}, { authorization: "Basic !" }, "401 invalid_client"],
      ["a bearer token", {}, { authorization: `Bearer ${secret}` }, "401 invalid_client"],
      ["both ways", { client_secret: secret }, basic(id, secret), "400 invalid_request"],
      ["two names", { client_id: open.app.id }, basic(id, secret), "400 invalid_request"],
      [
        "another app's name",
        { client_id: open.app.id, client_secret: secret },
        {},
        "401 invalid_client",
      ],
    ];
    for (const [what, change, headers, expected] of cases) {
      const response = await trade(server, coded, change, { headers });
      expect(response.headers.has("www-authenticate"), what).toBe(
        (headers.authorization ?? "").startsWith("Basic") && expected.startsWith("401"),
      );
      expect(await refusal(response), what).toBe(expected);
    }
    // In the header, without its name in the form too.
    const held = await connectedBy(
      id,
      await trade(server, coded, { client_id: undefined }, { headers: basic(id, secret) }),
    );
    expect(await endpointAnswers(server, held.access)).toBe(200);
    // A refresh token alone is worth nothing to who took it, nor ends anything.
    expect(await refusal(await refresh(server, held))).toBe("401 invalid_client");
    expect(
      await refusal(await post(server, "/oauth/revoke", { client_id: id, token: held.access })),
    ).toBe("401 invalid_client");
    expect(await endpointAnswers(server, held.access)).toBe(200);
    expect((await refresh(server, held, { client_secret: secret })).status).toBe(200);

    const plain = await codeFor(server, ann, open.app.id);
    expect(await refusal(await trade(server, plain, { client_secret: "x" }))).toBe(
      "401 invalid_client",
    );
    expect((await trade(server, plain)).status).toBe(200);
  });

  it("connects with every other way turned off, when no other does", async () => {
    const byHand = await admin.ok(agentAppAdminRoutes.create, {
      body: { ...input, name: "Kept", secret: false },
    });
    const itself = await connectApp(server, ann);
    await changeAgentSettings(admin, ways(false, false));
    const held = await connectApp(server, ann, { clientId: byHand.app.id });
    expect(await endpointAnswers(server, held.access)).toBe(200);
    expect((await refresh(server, held)).status).toBe(200);
    expect(await endpointAnswers(server, itself.access)).toBe(401);
    for (const clientId of [itself.clientId, "https://app.example/client.json"]) {
      const request = await pageRequest(server, requestOf(clientId).query);
      await ann.fails(connectRoutes.read, { body: { request } }, "not-found");
    }
    await changeAgentSettings(admin, ways(true, true));
    expect(await endpointAnswers(server, itself.access)).toBe(200);
  });

  it("removed, is disconnected from everyone at once, and its codes with it", async () => {
    const { app } = await admin.ok(agentAppAdminRoutes.create, {
      body: { ...input, name: "Removed", secret: false },
    });
    const anns = await connectApp(server, ann, {
      clientId: app.id,
      choices: { scopes: ["drafts:write"] },
    });
    const admins = await connectApp(server, admin, { clientId: app.id });
    const coded = await codeFor(server, bob, app.id);
    const { ticket } = await askedOf(server, ann, requestOf(app.id).query);
    const listed = await admin.ok(agentAppAdminRoutes.list, {});
    expect(listed.apps.find((each) => each.id === app.id)?.people).toBe(2);

    await admin.ok(agentAppAdminRoutes.remove, { params: { id: app.id } });
    expect(await endpointAnswers(server, anns.access)).toBe(401);
    expect(await endpointAnswers(server, admins.access)).toBe(401);
    expect(await refusal(await refresh(server, anns))).toBe("401 invalid_client");
    expect(await refusal(await trade(server, coded))).toBe("401 invalid_client");
    const allow = { scopes: [], password: ann.password ?? "" };
    await ann.fails(connectRoutes.answer, { body: { ticket, allow } }, "not-found");
    const names = (await ann.ok(tokenRoutes.list, {})).tokens.map((token) => token.name);
    expect(names).not.toContain("Removed");
    // What the person made with it is theirs still.
    await ann.ok(draftRoutes.list, {});
  });

  it("is one of a number, which a removal makes room in", async () => {
    const { apps } = await admin.ok(agentAppAdminRoutes.list, {});
    const now = server.clock.now();
    const ids = Array.from({ length: MAX_REGISTERED_APPS - apps.length }, () => newId());
    await server.services.db.insert(agentClients).values(
      ids.map((id) => ({
        id,
        kind: "registered" as const,
        name: "One of many",
        redirectUris: [CALLBACK],
        refreshes: true,
        createdAt: now,
      })),
    );
    await admin.fails(agentAppAdminRoutes.create, { body: input }, "conflict");
    await admin.ok(agentAppAdminRoutes.remove, { params: { id: ids[0] ?? "" } });
    await admin.ok(agentAppAdminRoutes.create, { body: input });
  });
});
