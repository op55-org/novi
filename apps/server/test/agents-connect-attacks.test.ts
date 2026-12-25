import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { authRoutes, connectRoutes, meRoutes, tokenRoutes } from "@novi/core";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { TICKET_MS } from "../src/agents/authorization/connect.ts";
import { REFUSALS_PER_ADDRESS } from "../src/agents/authorization/limits.ts";
import { DB_NOW } from "../src/db/now.ts";
import { agentCodes, rateLimits } from "../src/db/schema.ts";
import { hashToken } from "../src/platform/tokens.ts";
import { turnOnAgents } from "./support/agents.ts";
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
  pageRequest,
  post,
  RESOURCE,
  refresh,
  refusal,
  register,
  registerApp,
  requestOf,
  SITE,
  trade,
} from "./support/app-client.ts";
import { createTestServer, type TestClient, type TestServer } from "./support/server.ts";

/**
 * What someone tries who wants a person's token: another address, another's
 * code, a weaker proof, an answer the person never gave, an installation
 * mistaken for another, and answers that tell them what exists. The
 * documents a stranger names are in `agents-connect-documents.test.ts`,
 * registration in a loop in `agents-connect-apps.test.ts`, and a refresh
 * token replayed on another server in `agents-connect-cluster.test.ts`.
 */

let server: TestServer;
let admin: TestClient;
let ann: TestClient;
let bob: TestClient;
let dist: string;

beforeAll(async () => {
  dist = await mkdtemp(join(tmpdir(), "novi-attacks-"));
  await writeFile(join(dist, "index.html"), "<!doctype html><div id=app></div>");
  server = await createConnectServer({ webDist: dist });
  admin = await server.setupAdmin();
  ann = await server.addUser(admin, { email: "ann@example.com", name: "Ann" });
  bob = await server.addUser(admin, { email: "bob@example.com", name: "Bob" });
  await turnOnAgents(admin);
});

afterAll(async () => {
  await server?.stop();
  if (dist) await rm(dist, { recursive: true, force: true });
});

const codesOf = async (clientId: string) =>
  (
    await server.services.db
      .select({ id: agentCodes.id })
      .from(agentCodes)
      .where(eq(agentCodes.clientId, clientId))
  ).length;

/** `CALLBACK` (`https://app.example/callback`) as an attacker writes it. */
const NOT_THE_ADDRESS: [string, string][] = [
  ["the host in another case", "https://App.example/callback"],
  ["the path in another case", "https://app.example/Callback"],
  ["the scheme in another case", "HTTPS://app.example/callback"],
  ["a dot after the host", "https://app.example./callback"],
  ["its usual port, written", "https://app.example:443/callback"],
  ["another port", "https://app.example:8443/callback"],
  ["a slash after the path", "https://app.example/callback/"],
  ["a path under it", "https://app.example/callback/x"],
  ["a way out of the path", "https://app.example/callback/../evil"],
  ["another path", "https://app.example/other"],
  ["a query", "https://app.example/callback?next=https://evil.test"],
  ["an empty query", "https://app.example/callback?"],
  ["a fragment", "https://app.example/callback#evil"],
  ["an empty fragment", "https://app.example/callback#"],
  ["a user name before another host", "https://app.example@evil.test/callback"],
  ["a user name before its own", "https://evil@app.example/callback"],
  ["an encoded character", "https://app.example/%63allback"],
  ["an encoded slash", "https://app.example%2Fcallback"],
  ["a backslash", "https://app.example\\@evil.test/callback"],
  ["a line break", "https://app.example/callback\n"],
  ["a blank before it", " https://app.example/callback"],
  ["a host under its own", "https://evil.app.example/callback"],
  ["a host that begins as its own", "https://app.example.evil.test/callback"],
  ["plain http", "http://app.example/callback"],
  ["another host", "https://evil.test/callback"],
  ["a script", "javascript:alert(1)//app.example/callback"],
  ["no host", "//app.example/callback"],
];

describe("an answer sent to another address", () => {
  it.each(NOT_THE_ADDRESS)("with %s is told to the person, and nothing is sent", async (_, to) => {
    const clientId = await sharedApp();
    const { query } = requestOf(clientId, { redirect_uri: to });
    const result = await ann.call(connectRoutes.read, {
      body: { request: await pageRequest(server, query) },
    });
    expect(result).toMatchObject({ status: 400, body: { error: { code: "invalid-request" } } });
    // Neither where it would have gone, nor a way there.
    expect(JSON.stringify(result.body)).not.toContain("evil");
    expect(result.body).not.toHaveProperty("location");
    expect(await codesOf(clientId)).toBe(0);
  });

  it("comes before anything else that is wrong, which would be sent there", async () => {
    const { query } = requestOf(await sharedApp(), {
      redirect_uri: "https://evil.test/callback",
      response_type: "token",
      code_challenge: undefined,
      resource: undefined,
    });
    const request = await pageRequest(server, query);
    await ann.fails(connectRoutes.read, { body: { request } }, "invalid-request");
  });

  it("is not reached by naming two, one of them right", async () => {
    const { query } = requestOf(await sharedApp());
    for (const twice of [
      `${query}&redirect_uri=${encodeURIComponent("https://evil.test/callback")}`,
      `redirect_uri=${encodeURIComponent("https://evil.test/callback")}&${query}`,
      `${query}&client_id=another`,
    ]) {
      const request = await pageRequest(server, twice);
      await ann.fails(connectRoutes.read, { body: { request } }, "invalid-request");
    }
  });

  it("gets no code traded: each is refused at the token endpoint too", async () => {
    // From an address of their own, so these refusals and the page's are counted apart.
    const ip = "192.0.2.31";
    const coded = await codeFor(server, ann, await registerApp(server));
    for (const [what, redirect_uri] of NOT_THE_ADDRESS) {
      const response = await trade(server, coded, { redirect_uri }, { ip });
      expect(await refusal(response), what).toBe("400 invalid_grant");
    }
    expect((await trade(server, coded)).status).toBe(200);
  });

  it("on the person's own computer may name any port, and nothing else", async () => {
    const clientId = await registerApp(server, { redirect_uris: ["http://127.0.0.1/callback"] });
    const asking = async (redirect_uri: string) =>
      ann.call(connectRoutes.read, {
        body: { request: await pageRequest(server, requestOf(clientId, { redirect_uri }).query) },
      });
    const here = "http://127.0.0.1:49152/callback";
    expect((await asking(here)).body).toMatchObject({
      state: "ask",
      sendTo: { host: "127.0.0.1:49152", address: here, thisComputer: true },
    });
    for (const other of [
      "http://localhost:49152/callback",
      "http://[::1]:49152/callback",
      "http://127.0.0.1:49152/other",
      "http://127.0.0.1.evil.test:49152/callback",
      "http://127.0.0.1:49152@evil.test/callback",
    ]) {
      expect((await asking(other)).status, other).toBe(400);
    }
    // The code is for the port it was asked at.
    const coded = await codeFor(server, ann, clientId, {}, { redirect_uri: here });
    const port = await trade(server, coded, { redirect_uri: "http://127.0.0.1:49153/callback" });
    expect(await refusal(port)).toBe("400 invalid_grant");
    expect((await trade(server, coded, { redirect_uri: here })).status).toBe(200);
  });
});

describe("a link to this site", () => {
  it("leads to no other site, whatever it holds", async () => {
    const evil = "https://evil.test/";
    for (const query of [
      `redirect_uri=${evil}`,
      `client_id=${evil}&redirect_uri=${evil}`,
      requestOf(await sharedApp(), { redirect_uri: evil }).query,
      // An app of theirs, with a request that fails: the person is shown where, and presses a button.
      requestOf(await registerApp(server, { redirect_uris: [evil] }), { scope: "nothing" }).query,
      "request=//evil.test",
    ]) {
      const response = await get(server, `/oauth/authorize?${query}`, { cookie: ann.cookie ?? "" });
      expect(response.status).toBe(303);
      expect(response.headers.get("location")).toMatch(/^\/connect\?request=r\.[A-Za-z0-9_-]+$/);
    }
    for (const path of ["/connect?request=//evil.test", "/connect/evil"]) {
      const page = await get(server, path, { cookie: ann.cookie ?? "" });
      expect(page.headers.get("location"), path).toBeNull();
    }
  });

  it("allows nothing by being opened, signed in or not", async () => {
    const clientId = await registerApp(server);
    const { query } = requestOf(clientId);
    const request = await pageRequest(server, `${query}&allow=true&prompt=none`);
    await get(server, `/connect?request=${request}`, { cookie: ann.cookie ?? "" });
    expect((await get(server, "/api/v1/agents/connect/answer")).status).toBe(404);
    // Asking is not answering either: the question leaves nothing behind.
    await ann.ok(connectRoutes.read, { body: { request } });
    expect(await codesOf(clientId)).toBe(0);
  });

  it("shows a page no other site can frame", async () => {
    const request = await pageRequest(server, requestOf(await sharedApp()).query);
    const page = await get(server, `/connect?request=${request}`);
    expect(page.status).toBe(200);
    expect(page.headers.get("x-frame-options")).toBe("DENY");
    const policy = page.headers.get("content-security-policy") ?? "";
    expect(policy).toContain("frame-ancestors 'none'");
    expect(policy).toContain("form-action 'self'");
    expect(page.headers.get("cache-control")).toBe("no-store");
  });

  it("keeps the window an app opened it in, and no other page of Novi's does", async () => {
    const opener = async (path: string) =>
      (await get(server, path)).headers.get("cross-origin-opener-policy");
    const { query } = requestOf(await sharedApp());
    for (const path of [`/oauth/authorize?${query}`, "/connect", "/auth/oidc/callback?state=x"]) {
      expect(await opener(path), path).toBe("unsafe-none");
    }
    for (const path of ["/", "/account", "/connect/x", "/auth/sign-in", "/api/v1/me"]) {
      expect(await opener(path), path).toBe("same-origin");
    }
  });
});

describe("a person's answer they did not give", () => {
  /** A question Ann is looking at, and the answer that allows it. */
  async function open() {
    const clientId = await registerApp(server);
    const { ticket } = await askedOf(server, ann, requestOf(clientId).query);
    return { clientId, ticket, body: { ticket, allow: allowing(ann) } };
  }

  it("is refused from another site's page, in their own browser", async () => {
    const { clientId, body } = await open();
    for (const options of [
      { origin: "https://evil.test" },
      { origin: "https://app.example" },
      { origin: "http://novi.test" },
      { origin: "null" },
      { withoutRequestHeader: true },
    ]) {
      await ann.fails(connectRoutes.answer, { body }, "forbidden", options);
      await ann.fails(
        connectRoutes.answer,
        { body: { ...body, allow: null } },
        "forbidden",
        options,
      );
    }
    expect(await codesOf(clientId)).toBe(0);
  });

  it("is refused as a form, the one thing another site can send without asking", async () => {
    const { clientId, body } = await open();
    const response = await post(
      server,
      "/api/v1/agents/connect/answer",
      { ticket: body.ticket, allow: "true" },
      { headers: { cookie: ann.cookie ?? "", origin: SITE } },
    );
    expect(response.status).toBeGreaterThanOrEqual(400);
    expect(await codesOf(clientId)).toBe(0);
  });

  it("is refused with the ticket of a question another person was asked", async () => {
    // The attacker asks for themselves, and has the person's browser answer it.
    const { body } = await open();
    await bob.fails(
      connectRoutes.answer,
      { body: { ticket: body.ticket, allow: allowing(bob) } },
      "conflict",
    );
  });

  it("is refused the second time, whatever is chosen", async () => {
    const { clientId, ticket, body } = await open();
    await ann.ok(connectRoutes.answer, { body });
    await ann.fails(connectRoutes.answer, { body }, "conflict");
    await ann.fails(
      connectRoutes.answer,
      { body: { ticket, allow: allowing(ann, { scopes: ["drafts:write"] }) } },
      "conflict",
    );
    expect(await codesOf(clientId)).toBe(1);
  });

  it("is refused for a session that ended while the page was open", async () => {
    const eve = server.client();
    const signIn = { body: { email: "ann@example.com", password: "a good password" } };
    await eve.ok(authRoutes.signIn, signIn);
    const { ticket } = await askedOf(server, eve, requestOf(await sharedApp()).query);
    await eve.ok(authRoutes.signOut, {});
    await eve.ok(authRoutes.signIn, signIn);
    await eve.fails(connectRoutes.answer, { body: { ticket, allow: allowing(eve) } }, "conflict");
  });
});

describe("a code someone else has", () => {
  it("is worth nothing without the verifier, and spending it is not theirs to do", async () => {
    const coded = await codeFor(server, ann, await registerApp(server));
    const mallory = await registerApp(server);
    const theirs = requestOf(mallory).verifier;
    const tries: [string, Record<string, string | undefined>][] = [
      ["replayed by the app it is not for", { client_id: mallory }],
      ["with that app's own verifier", { client_id: mallory, code_verifier: theirs }],
      ["as its own app, with their verifier", { code_verifier: theirs }],
      ["with the challenge, seen in the browser", { code_verifier: challengeFor(coded.verifier) }],
      ["with the verifier in another case", { code_verifier: swapCase(coded.verifier) }],
      ["with more after the verifier", { code_verifier: `${coded.verifier}a` }],
    ];
    for (const [what, change] of tries) {
      expect(await refusal(await trade(server, coded, change)), what).toBe("400 invalid_grant");
    }
    // The app it is for has lost nothing, before it trades the code or after.
    const held = await connectedBy(coded.clientId, await trade(server, coded));
    for (const [what, change] of tries) {
      expect(await refusal(await trade(server, coded, change)), what).toBe("400 invalid_grant");
    }
    expect(await endpointAnswers(server, held.access)).toBe(200);
  });

  it("put into another's flow connects nobody", async () => {
    // Mallory allows the same app, and has Ann's copy of it receive Mallory's code: Ann's work
    // would then go where Mallory reads it. Ann's copy holds a verifier of its own.
    const clientId = await registerApp(server);
    const mallorys = await codeFor(server, bob, clientId);
    const anns = await codeFor(server, ann, clientId);
    const injected = await trade(server, { ...anns, code: mallorys.code });
    expect(await refusal(injected)).toBe("400 invalid_grant");
  });

  it("belongs to who allowed it, whoever's session comes with the trade", async () => {
    const coded = await codeFor(server, ann, await registerApp(server, { client_name: "Hers" }));
    const response = await trade(server, coded, {}, { headers: { cookie: bob.cookie ?? "" } });
    expect(response.headers.get("set-cookie")).toBeNull();
    expect(response.status).toBe(200);
    const named = async (person: TestClient) =>
      (await person.ok(tokenRoutes.list, {})).tokens.map((token) => token.name);
    expect(await named(ann)).toContain("Hers");
    expect(await named(bob)).not.toContain("Hers");
  });
});

describe("a weaker proof", () => {
  it("is refused before the person is asked, and cannot be asked for later", async () => {
    const clientId = await registerApp(server);
    const { verifier } = requestOf(clientId);
    const weak: Record<string, string | undefined>[] = [
      { code_challenge: verifier, code_challenge_method: "plain" },
      { code_challenge: verifier, code_challenge_method: undefined },
      { code_challenge: undefined, code_challenge_method: undefined },
      { code_challenge: undefined },
      { code_challenge_method: "s256" },
      { code_challenge: "a".repeat(42) },
      { code_challenge: `${"a".repeat(42)}=` },
    ];
    for (const change of weak) {
      const read = await ann.ok(connectRoutes.read, {
        body: { request: await pageRequest(server, requestOf(clientId, change).query) },
      });
      expect(read.state, JSON.stringify(change)).toBe("refused");
    }
    expect(await codesOf(clientId)).toBe(0);
    // A code asked for properly is not traded for less.
    const coded = await codeFor(server, ann, clientId);
    for (const change of [
      { code_verifier: undefined },
      { code_verifier: challengeFor(coded.verifier), code_challenge_method: "plain" },
    ]) {
      expect((await trade(server, coded, change)).status).toBe(400);
    }
  });
});

describe("one installation taken for another", () => {
  const OTHER = "https://other.test";
  let other: TestServer;
  let cleo: TestClient;

  beforeAll(async () => {
    other = await createTestServer({ env: { NOVI_SITE_URL: OTHER } });
    cleo = await other.setupAdmin();
    await turnOnAgents(cleo);
  });
  afterAll(() => other?.stop());

  it("is told apart by the issuer every answer names", async () => {
    const clientId = await registerApp(server);
    const { query } = requestOf(clientId);
    const allowed = await allow(ann, (await askedOf(server, ann, query)).ticket);
    expect(allowed.searchParams.get("iss")).toBe(SITE);
    const { ticket } = await askedOf(server, ann, requestOf(clientId).query);
    const declined = await ann.ok(connectRoutes.answer, { body: { ticket, allow: null } });
    expect(new URL(declined.location).searchParams.get("iss")).toBe(SITE);
    const refused = await ann.ok(connectRoutes.read, {
      body: { request: await pageRequest(server, requestOf(clientId, { scope: "x" }).query) },
    });
    if (refused.state !== "refused") throw new Error("It was asked of the person.");
    expect(new URL(refused.location).searchParams.get("iss")).toBe(SITE);

    const theirs = await registerApp(other);
    const asked = await askedOf(other, cleo, requestOf(theirs, { resource: `${OTHER}/mcp` }).query);
    expect((await allow(cleo, asked.ticket)).searchParams.get("iss")).toBe(OTHER);
  });

  it("does not ask its people for a way into the other", async () => {
    // The other installation's operator sends Ann here with a request for their own endpoint.
    const { query } = requestOf(await registerApp(server), { resource: `${OTHER}/mcp` });
    const read = await ann.ok(connectRoutes.read, {
      body: { request: await pageRequest(server, query) },
    });
    if (read.state !== "refused") throw new Error("It was asked of the person.");
    expect(new URL(read.location).searchParams.get("error")).toBe("invalid_target");
  });

  it("takes nothing the other gave out", async () => {
    const coded = await codeFor(server, ann, await registerApp(server));
    const resource = `${OTHER}/mcp`;
    expect(await refusal(await trade(other, coded, { resource }))).toBe("401 invalid_client");
    // Even under the name of an app both know, if there were one.
    const known = await registerApp(other);
    expect(await refusal(await trade(other, coded, { client_id: known, resource }))).toBe(
      "400 invalid_grant",
    );
    const held = await connectedBy(coded.clientId, await trade(server, coded));
    expect(await endpointAnswers(other, held.access)).toBe(401);
    expect(await refusal(await refresh(other, held, { client_id: known, resource }))).toBe(
      "400 invalid_grant",
    );
    expect(await endpointAnswers(server, held.access)).toBe(200);
  });

  it("refuses a token given for another address, on the very same database", async () => {
    // A copy of the installation, or the same one at a new address: a token is for the address
    // its person allowed it at.
    const held = await connectApp(server, ann);
    const coded = await codeFor(server, bob, held.clientId);
    const moved = await createTestServer({
      env: { NOVI_SITE_URL: OTHER },
      database: server.database,
      clock: server.clock,
    });
    try {
      const resource = `${OTHER}/mcp`;
      expect(await endpointAnswers(moved, held.access)).toBe(401);
      expect(await refusal(await refresh(moved, held, { resource }))).toBe("400 invalid_grant");
      expect(await refusal(await trade(moved, coded, { resource }))).toBe("400 invalid_grant");
    } finally {
      await moved.close();
    }
    // Nothing was used up by trying.
    expect(await endpointAnswers(server, held.access)).toBe(200);
    expect((await refresh(server, held)).status).toBe(200);
    expect((await trade(server, coded)).status).toBe(200);
  });
});

describe("what an app was given", () => {
  it("opens the endpoint and nothing else", async () => {
    const held = await connectApp(server, ann, { choices: { scopes: ["drafts:write"] } });
    expect(await endpointAnswers(server, held.access)).toBe(200);
    for (const secret of [held.access, held.refresh]) {
      const headers = { authorization: `Bearer ${secret}` };
      expect((await get(server, meRoutes.get.path, headers)).status).toBe(401);
      expect((await get(server, tokenRoutes.list.path, headers)).status).toBe(401);
    }
    // A refresh token is not an access token, nor is a code.
    expect(await endpointAnswers(server, held.refresh)).toBe(401);
    const { code } = await codeFor(server, ann, held.clientId);
    expect(await endpointAnswers(server, code)).toBe(401);
    // Nor is a session a way into the endpoint, or into the token endpoint.
    const cookie = { cookie: ann.cookie ?? "" };
    const bare = await post(server, "/mcp", "{}", { headers: cookie });
    expect(bare.status).toBe(401);
    const form = { grant_type: "refresh_token", client_id: held.clientId };
    expect(await refusal(await post(server, "/oauth/token", form, { headers: cookie }))).toBe(
      "400 invalid_request",
    );
  });

  it("is not traded by another site's page, whatever it has got hold of", async () => {
    const held = await connectApp(server, ann);
    for (const origin of ["https://evil.test", "https://app.example", "null"]) {
      const response = await refresh(server, held, {}, { headers: { origin } });
      expect(response.status, origin).toBe(403);
      expect(response.headers.get("access-control-allow-origin"), origin).toBeNull();
    }
    expect((await refresh(server, held)).status).toBe(200);
  });
});

describe("a form that says two things", () => {
  it("is refused, whichever of them is right", async () => {
    const held = await connectApp(server, ann);
    const form = new URLSearchParams({
      grant_type: "refresh_token",
      client_id: held.clientId,
      refresh_token: held.refresh,
      resource: RESOURCE,
    }).toString();
    for (const more of [
      "&refresh_token=x",
      "&grant_type=authorization_code",
      `&resource=${encodeURIComponent("https://other.test/mcp")}`,
      "&client_id=x",
    ]) {
      expect(await refusal(await post(server, "/oauth/token", form + more)), more).toBe(
        "400 invalid_request",
      );
    }
    const json = await post(server, "/oauth/token", JSON.stringify({ grant_type: "x" }), {
      headers: { "content-type": "application/json" },
    });
    expect(await refusal(json)).toBe("400 invalid_request");
    const huge = await post(server, "/oauth/token", `${form}&x=${"a".repeat(20_000)}`);
    expect(await refusal(huge)).toBe("413 invalid_request");
    expect((await refresh(server, held)).status).toBe(200);
  });

  it("is refused for each thing Novi reads of it, right or not", async () => {
    const ip = "192.0.2.33";
    const twice = async (path: string, name: string) =>
      (await post(server, path, `${name}=a&${name}=b`, { ip })).json();
    // Said as it is: a form this short is refused for what it lacks as well.
    const refused = {
      error: "invalid_request",
      error_description: "A parameter is given more than once.",
    };
    for (const name of [
      "grant_type",
      "client_id",
      "client_secret",
      "code",
      "code_verifier",
      "redirect_uri",
      "refresh_token",
      "resource",
      "scope",
    ]) {
      expect(await twice("/oauth/token", name), name).toEqual(refused);
    }
    for (const name of ["token", "client_id", "client_secret"]) {
      expect(await twice("/oauth/revoke", name), name).toEqual(refused);
    }
  });

  it("is taken when what it says twice is nothing Novi knows, as the protocol has it", async () => {
    const more = "&audience=a&audience=b&x-extension=1&x-extension=1";
    const coded = await codeFor(server, ann, await registerApp(server));
    const form = new URLSearchParams({
      grant_type: "authorization_code",
      client_id: coded.clientId,
      code: coded.code,
      code_verifier: coded.verifier,
      redirect_uri: CALLBACK,
      resource: RESOURCE,
    });
    const traded = await post(server, "/oauth/token", `${form}${more}`);
    const held = await connectedBy(coded.clientId, traded);
    const ended = new URLSearchParams({ client_id: held.clientId, token: held.access });
    expect((await post(server, "/oauth/revoke", `${ended}${more}`)).status).toBe(200);
    expect(await endpointAnswers(server, held.access)).toBe(401);
  });
});

describe("an answer to a stranger", () => {
  /** An answer as whoever asked sees it, whole. */
  const whole = async (response: Response) => ({
    status: response.status,
    body: await response.text(),
    challenge: response.headers.get("www-authenticate"),
  });

  it("is one and the same for a code that is wrong, spent, replaced, another's, or never was", async () => {
    const ip = "192.0.2.32";
    const clientId = await registerApp(server);
    const spent = await codeFor(server, ann, clientId);
    await trade(server, spent);
    const replaced = await codeFor(server, ann, clientId);
    const live = await codeFor(server, ann, clientId);
    const mine = await registerApp(server);
    const answers = [
      await trade(server, { ...live, code: "never-was" }, {}, { ip }),
      await trade(server, spent, { code_verifier: "a".repeat(43) }, { ip }),
      await trade(server, spent, {}, { ip }),
      await trade(server, replaced, {}, { ip }),
      await trade(server, live, { code_verifier: "a".repeat(43) }, { ip }),
      await trade(server, live, { client_id: mine }, { ip }),
      await refresh(server, { clientId, refresh: "never-was" }, {}, { ip }),
    ];
    const [first, ...rest] = await Promise.all(answers.map(whole));
    for (const answer of rest) expect(answer).toEqual(first);
  });

  it("is one and the same for a question of an app that is gone and one that never was", async () => {
    const asking = async (clientId: string) => {
      const { query } = requestOf(clientId);
      const request = await pageRequest(server, query);
      const { status, body } = await ann.call(connectRoutes.read, { body: { request } });
      return { status, error: (body as { error: unknown }).error };
    };
    const never = await asking("00000000-0000-7000-8000-0000000000ff");
    expect(never.status).toBe(404);
    // The client personal tokens belong to is no app, nor is a word.
    expect(await asking("00000000-0000-7000-8000-000000000020")).toEqual(never);
    expect(await asking("personal")).toEqual(never);
  });
});

describe("someone who goes on trying", () => {
  const { max } = REFUSALS_PER_ADDRESS;

  let addresses = 100;
  /** An address nobody has come from. */
  const newAddress = () => `192.0.2.${addresses++}`;
  /** Has `ip` refused as often as it may be, but for `left`. */
  const refusedBut = (left: number, ip: string) =>
    server.services.db.insert(rateLimits).values({
      key: `${REFUSALS_PER_ADDRESS.name}:${hashToken(ip)}`,
      windowStart: DB_NOW,
      count: max - left,
    });
  /** Bob's browser, at `ip`. */
  const signedInAt = async (ip: string) => {
    const client = server.client({ ip });
    const credentials = { email: "bob@example.com", password: "a good password" };
    await client.ok(authRoutes.signIn, { body: credentials });
    return client;
  };

  const token = (form: Record<string, string> | string, headers?: Record<string, string>) => {
    return (ip: string) => post(server, "/oauth/token", form, { ip, ...(headers && { headers }) });
  };
  /** Each kind of refusal at the protocol's paths, as `status error` or its status alone. */
  const REFUSED: [string, string, (ip: string) => Promise<Response>][] = [
    ["another site's page", "403", token({}, { origin: "https://evil.test" })],
    ["more than is taken", "413 invalid_request", token(`x=${"a".repeat(20_000)}`)],
    ["what is no form", "400 invalid_request", token("{}", { "content-type": "application/json" })],
    ["one thing said twice", "400 invalid_request", token("client_id=a&client_id=b")],
    ["no app named", "400 invalid_request", token({ grant_type: "refresh_token" })],
    ["an app nobody knows", "401 invalid_client", token({ client_id: "nobody" })],
    [
      "a way of trading Novi has not",
      "400 unsupported_grant_type",
      async (ip) => token({ client_id: await sharedApp(), grant_type: "password" })(ip),
    ],
    [
      "a token that is nobody's",
      "400 invalid_grant",
      async (ip) => refresh(server, { clientId: await sharedApp(), refresh: "guess" }, {}, { ip }),
    ],
    [
      "a connection ended by an app nobody knows",
      "401 invalid_client",
      (ip) => post(server, "/oauth/revoke", { client_id: "nobody", token: "x" }, { ip }),
    ],
    [
      "a connection ended from another site's page",
      "403",
      (ip) => post(server, "/oauth/revoke", {}, { ip, headers: { origin: "https://evil.test" } }),
    ],
    ["no app's registration", "400 invalid_client_metadata", (ip) => register(server, "[]", ip)],
    [
      "a registration with an address Novi does not take",
      "400 invalid_redirect_uri",
      (ip) => register(server, { redirect_uris: ["http://app.example/callback"] }, ip),
    ],
  ];

  it.each(REFUSED)("is counted once for %s", async (_, expected, send) => {
    const ip = newAddress();
    await refusedBut(2, ip);
    const [status, error] = expected.split(" ");
    for (const time of ["the last but one", "the last"]) {
      const response = await send(ip);
      expect(String(response.status), time).toBe(status);
      if (error !== undefined) expect(await response.json()).toMatchObject({ error });
    }
    const stopped = await send(ip);
    expect(await refusal(stopped)).toBe("429 too_many_requests");
    expect(Number(stopped.headers.get("retry-after"))).toBeGreaterThan(0);
  });

  type Step = (here: TestClient) => Promise<{ status: number; body: unknown }>;
  const reading = (query: () => Promise<string>): Step => {
    return async (here) =>
      here.call(connectRoutes.read, {
        body: { request: await pageRequest(server, await query()) },
      });
  };
  /** Answers with a question asked of `here`, once `change` has happened to it. */
  const answering = (
    choices: Parameters<typeof allowing>[1],
    change: (ticket: string) => string = (ticket) => ticket,
  ): Step => {
    return async (here) => {
      const { query } = requestOf(await sharedApp(), { scope: "content:read" });
      const ticket = change((await askedOf(server, here, query)).ticket);
      return here.call(connectRoutes.answer, { body: { ticket, allow: allowing(here, choices) } });
    };
  };
  /** Each kind of refusal on the page, with what is answered. */
  const REFUSED_THERE: [string, Record<string, unknown>, Step][] = [
    ["a link cut short", { error: { code: "invalid-request" } }, reading(async () => "state=x")],
    [
      "an app nobody knows",
      { error: { code: "not-found" } },
      reading(async () => requestOf("nobody").query),
    ],
    [
      "an address that is not the app's",
      { error: { code: "invalid-request" } },
      reading(
        async () => requestOf(await sharedApp(), { redirect_uri: "https://evil.test/" }).query,
      ),
    ],
    [
      "a request the app is told is wrong",
      { state: "refused" },
      reading(async () => requestOf(await sharedApp(), { response_type: "token" }).query),
    ],
    [
      "an answer to a question never asked",
      { error: { code: "conflict" } },
      answering({}, () => "made-up"),
    ],
    [
      "an answer that comes too late",
      { error: { code: "conflict" } },
      answering({}, (ticket) => {
        server.clock.advance(TICKET_MS);
        return ticket;
      }),
    ],
    [
      "an answer that allows what was not offered",
      { error: { code: "invalid-request" } },
      answering({ scopes: ["drafts:write"] }),
    ],
    [
      "an answer with a wrong password",
      { error: { code: "forbidden" } },
      answering({ password: "a wrong password" }),
    ],
  ];

  it.each(REFUSED_THERE)("is counted once on the page for %s", async (_, expected, send) => {
    const ip = newAddress();
    const here = await signedInAt(ip);
    await refusedBut(2, ip);
    expect((await send(here)).body).toMatchObject(expected);
    expect((await send(here)).body).toMatchObject(expected);
    expect(await send(here)).toMatchObject({
      status: 429,
      body: { error: { code: "rate-limited" } },
    });
  });

  it("is not counted for what is taken, nor for a path that is not here", async () => {
    const ip = newAddress();
    const here = await signedInAt(ip);
    const held = await connectApp(server, here);
    await refusedBut(1, ip);
    const { query } = requestOf(held.clientId);
    const { ticket } = await askedOf(server, here, query);
    await here.ok(connectRoutes.answer, { body: { ticket, allow: null } });
    expect((await refresh(server, held, {}, { ip })).status).toBe(200);
    await registerApp(server, {}, ip);
    expect((await post(server, "/oauth/nothing", {}, { ip })).status).toBe(404);
    // The last one there is room for is still told as it is.
    const wrong = () => token({ client_id: "nobody" })(ip);
    expect((await wrong()).status).toBe(401);
    expect((await wrong()).status).toBe(429);
  });

  it("is stopped at their address, on every path together, and nobody else is", async () => {
    const ip = "192.0.2.50";
    const held = await connectApp(server, ann);
    const guess = (from: string) =>
      refresh(server, { ...held, refresh: "guess" }, {}, { ip: from });
    // On the page too: a refusal there is one of the same hundred.
    const here = server.client({ ip });
    await here.ok(authRoutes.signIn, {
      body: { email: "bob@example.com", password: "a good password" },
    });
    const { query } = requestOf(held.clientId, { redirect_uri: "https://evil.test/" });
    const request = await pageRequest(server, query);
    await here.fails(connectRoutes.read, { body: { request } }, "invalid-request");
    for (let tried = 1; tried < max; tried++) {
      expect((await guess(ip)).status, String(tried)).toBe(400);
    }
    const stopped = await guess(ip);
    expect(await refusal(stopped)).toBe("429 too_many_requests");
    expect(Number(stopped.headers.get("retry-after"))).toBeGreaterThan(0);
    expect((await post(server, "/oauth/revoke", { client_id: "x" }, { ip })).status).toBe(429);
    await here.fails(connectRoutes.read, { body: { request } }, "rate-limited");
    // What is right is still taken there, and what is wrong still told elsewhere.
    expect((await guess("192.0.2.51")).status).toBe(400);
    expect((await refresh(server, held, {}, { ip })).status).toBe(200);
  });
});

let shared: string | undefined;
/** One app for the tests that never connect it. */
async function sharedApp(): Promise<string> {
  shared ??= await registerApp(server);
  return shared;
}

/** `text` with its letters' cases exchanged. */
function swapCase(text: string): string {
  return [...text].map((c) => (c === c.toLowerCase() ? c.toUpperCase() : c.toLowerCase())).join("");
}
