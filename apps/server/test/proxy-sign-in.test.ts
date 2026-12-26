import { once } from "node:events";
import { createServer, type OutgoingHttpHeaders, request, type Server } from "node:http";
import { type AddressInfo, createConnection } from "node:net";
import type { ServerType } from "@hono/node-server";
import {
  ADMIN_GROUP_ID,
  type AdmissionInput,
  authRoutes,
  collectionRoutes,
  DEFAULT_ADMISSION,
  type FormValue,
  type GroupMapping,
  meRoutes,
  type SignInProvider,
  signInProviderRoutes,
  signInSettingsRoutes,
  tokenRoutes,
  userRoutes,
} from "@novi/core";
import { and, eq, type SQL, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { rowsOf } from "../src/db/database.ts";
import { auditEvents } from "../src/db/schema.ts";
import { verifyAccessToken } from "../src/identity/access-tokens.ts";
import { administratorsWhoCanSignIn } from "../src/identity/administrators.ts";
import { createHttpServer } from "../src/start.ts";
import { HERE, initializeMessage, makeToken, rawMcp, turnOnAgents } from "./support/agents.ts";
import { Browser } from "./support/browser.ts";
import {
  type CallResult,
  createTestServer,
  makeGroup,
  ORIGIN,
  type TestClient,
  type TestServer,
} from "./support/server.ts";

/**
 * Signing in whoever a proxy in front of Novi names in a header, and the
 * ways that is abused, each refused: a header from anywhere but the listed
 * proxy, sent twice or holding more than one name, a session that outlives
 * the header, a page elsewhere that has the browser change things, and a
 * header offered in place of a token.
 */

/** The proxy the operator listed as one that signs people in, a load balancer, and somewhere else. */
const PROXY = "10.0.0.7";
const BALANCER = "10.0.0.8";
const ELSEWHERE = "203.0.113.77";

const HEADERS = {
  userHeader: "X-Acme-User",
  emailHeader: "X-Acme-Email",
  nameHeader: "X-Acme-Name",
  groupsHeader: "X-Acme-Groups",
};

interface ProxyWorld {
  server: TestServer;
  admin: TestClient;
  provider: SignInProvider;
  /** A browser whose requests the proxy passes on, as `user` with these headers beside. */
  behind(user: string | null, more?: Record<string, string>): Browser;
  stop(): Promise<void>;
}

async function proxyWorld(
  options: {
    settings?: FormValue;
    admission?: Partial<AdmissionInput>;
    env?: Record<string, string>;
    enabled?: boolean;
  } = {},
): Promise<ProxyWorld> {
  const server = await createTestServer({ env: { NOVI_SIGN_IN_PROXIES: PROXY, ...options.env } });
  const admin = await server.setupAdmin();
  let provider = await admin.ok(signInProviderRoutes.create, {
    body: {
      type: "proxy",
      slug: "proxy",
      name: "Front door",
      settings: options.settings ?? HEADERS,
      admission: { ...DEFAULT_ADMISSION, newPeople: "anyone", ...options.admission },
    },
  });
  if (options.enabled !== false) {
    provider = await admin.ok(signInProviderRoutes.setEnabled, {
      params: { id: provider.id },
      body: { enabled: true },
    });
  }
  return {
    server,
    admin,
    provider,
    behind: (user, more = {}) =>
      new Browser(server, {
        ip: PROXY,
        added: {
          ...(user === null ? {} : { "x-acme-user": user, "x-acme-email": `${user}@example.com` }),
          ...more,
        },
      }),
    stop: () => server.stop(),
  };
}

let world: ProxyWorld;
beforeAll(async () => {
  world = await proxyWorld();
});
afterAll(() => world.stop());

const goOn = (browser: Browser, id: string, asked: boolean) =>
  browser.call(authRoutes.continueThrough, { params: { id }, body: { asked } });

/**
 * What a page does as it opens: it asks who is signed in, and where that
 * says a provider names the person, goes on with it by itself. `refused`
 * is why that signed no one in.
 */
async function arrive(browser: Browser) {
  const status = await browser.ok(authRoutes.status, {});
  const method = status.methods.find((each) => each.arriving);
  if (!method) return { ...status, refused: null };
  const answer = await goOn(browser, method.id, false);
  const { error } = answer.body as { error?: { code: string } };
  return { ...status, signedIn: answer.status === 200, refused: error?.code ?? null };
}
const sessions = (browser: Browser) => browser.cookies("novi_session");

/** Everything a sign-in makes, counted. */
async function made(server: TestServer) {
  const count = async (what: SQL) =>
    Number(
      rowsOf(await server.services.db.execute(sql`select count(*)::int as n from ${what}`))[0]?.n,
    );
  return {
    people: await count(sql`users`),
    identities: await count(sql`identities`),
    memberships: await count(sql`memberships`),
    sessions: await count(sql`sessions`),
    events: await count(sql`audit_events`),
  };
}

describe("asking who is signed in", () => {
  it("says who the request is from, and makes nothing: no account, session, membership, or event", async () => {
    const before = await made(world.server);
    const browser = world.behind("nadia", { "x-acme-groups": "staff" });
    const status = await browser.ok(authRoutes.status, {});
    expect(status.signedIn).toBe(false);
    expect(status.methods[0]).toEqual({
      id: world.provider.id,
      name: "Front door",
      shape: "per-request",
      arriving: true,
    });
    expect(browser.jar.size).toBe(0);
    expect(await made(world.server)).toEqual(before);
  });

  it("is followed by a request another site's page cannot make", async () => {
    const before = await made(world.server);
    const browser = world.behind("nadia");
    const path = authRoutes.continueThrough.path.replace(":id", world.provider.id);
    const send = (headers: Record<string, string>) =>
      world.server.app.request(
        path,
        {
          method: "POST",
          headers: { ...browser.added, "content-type": "application/json", ...headers },
          body: JSON.stringify({ asked: false }),
        },
        { incoming: { socket: { remoteAddress: PROXY } } },
      );
    // The app's own header left out, another site's page, and one that does not say where it is.
    expect((await send({ origin: ORIGIN })).status).toBe(403);
    expect(
      (await send({ origin: "https://elsewhere.example", "x-novi-request": "1" })).status,
    ).toBe(403);
    expect((await send({ "x-novi-request": "1" })).status).toBe(403);
    expect(await made(world.server)).toEqual(before);
    expect((await send({ origin: ORIGIN, "x-novi-request": "1" })).status).toBe(200);
    expect(await made(world.server)).toMatchObject({
      people: before.people + 1,
      sessions: before.sessions + 1,
    });
  });
});

describe("a request the proxy passes on", () => {
  it("signs its person in as their page goes on, with an account and a session of Novi's own", async () => {
    const browser = world.behind("ada", { "x-acme-name": "Ada Lovelace" });
    expect(await arrive(browser)).toMatchObject({ signedIn: true });
    expect(sessions(browser)).toHaveLength(1);
    const me = await browser.ok(meRoutes.get, {});
    expect(me.user).toMatchObject({ name: "Ada Lovelace", email: "ada@example.com" });
    expect(me.signIn.sessionProvider).toEqual({
      id: world.provider.id,
      name: "Front door",
      shape: "per-request",
    });
    // The next visit is to the same account; a second question begins no second session.
    const again = world.behind("ada");
    await arrive(again);
    expect((await again.ok(meRoutes.get, {})).user.id).toBe(me.user.id);
    const kept = [...browser.jar.entries()];
    await arrive(browser);
    expect([...browser.jar.entries()]).toEqual(kept);
  });

  it("reads names outside ASCII, and an address in any letter case as one person's", async () => {
    const encoded = Buffer.from("Žofie Nováková, Ing.", "utf8").toString("latin1");
    const first = world.behind(null, {
      "x-acme-user": "Zofie@Example.com",
      "x-acme-email": "zofie@example.com",
      "x-acme-name": encoded,
    });
    await arrive(first);
    const me = await first.ok(meRoutes.get, {});
    expect(me.user.name).toBe("Žofie Nováková, Ing.");
    const second = world.behind(null, { "x-acme-user": "zofie@example.com" });
    await arrive(second);
    expect((await second.ok(meRoutes.get, {})).user.id).toBe(me.user.id);
  });

  it("reads each value exactly, but for the spaces and tabs HTTP allows around it", async () => {
    const sent = (text: string) => Buffer.from(text, "utf8").toString("latin1");
    // The last byte of "à" is one that reads as a blank by itself.
    const browser = world.behind(null, {
      "x-acme-user": ` \t${sent("Adrià")}\t `,
      "x-acme-email": "adria@example.com",
      "x-acme-name": sent("Adrià Voltà"),
      "x-acme-groups": sent("équipe à, \u00a0kept blank\u00a0 ,\tVoltà"),
    });
    const { revision } = await world.admin.ok(signInProviderRoutes.get, {
      params: { id: world.provider.id },
    });
    const [name, value] = (world.admin.cookie ?? "").split("=");
    browser.jar.set(name ?? "", { value: value ?? "", path: "/" });
    const tried = await browser.ok(signInProviderRoutes.tryHere, {
      params: { id: world.provider.id },
      body: { revision },
    });
    expect(tried).toMatchObject({
      status: "signed-in",
      identity: { subject: "Adrià", name: "Adrià Voltà" },
      claims: [
        { name: "email", value: "adria@example.com" },
        { name: "groups", value: ["équipe à", "\u00a0kept blank\u00a0", "Voltà"] },
        { name: "name", value: "Adrià Voltà" },
        { name: "user", value: "Adrià" },
      ],
    });
  });

  it("gives the groups its header lists, by the mappings every provider has", async () => {
    const groupId = await makeGroup(world.admin, "Sales");
    const current = await world.admin.ok(signInProviderRoutes.get, {
      params: { id: world.provider.id },
    });
    const mapping: GroupMapping = { claim: "groups", value: "sales team", groupId };
    await world.admin.ok(signInProviderRoutes.update, {
      params: { id: world.provider.id },
      body: { revision: current.revision, groupMappings: [mapping] },
    });
    const browser = world.behind("gus", { "x-acme-groups": "staff, sales team,,staff" });
    await arrive(browser);
    const names = (await browser.ok(meRoutes.get, {})).groups.map((group) => group.name);
    expect(names.sort()).toEqual(["Everyone", "Sales"]);
  });

  it("is told why it signs no one in, and offered to go on once that is mended", async () => {
    const strict = await proxyWorld({ admission: { newPeople: "none" } });
    try {
      const browser = strict.behind("nobody-here");
      const status = await arrive(browser);
      expect(status).toMatchObject({ signedIn: false, refused: "forbidden" });
      expect(status.methods[0]).toMatchObject({ id: strict.provider.id, shape: "per-request" });
      const refused = await browser.fails(authRoutes.continueThrough, {
        params: { id: strict.provider.id },
        body: { asked: true },
      });
      expect(refused.message).toMatch(
        /^Front door knows you, but that does not give you an account/,
      );
    } finally {
      await strict.stop();
    }
  });
});

describe("a header from anywhere but the listed proxy", () => {
  it("is ignored: no session, no way in, and nothing said of it", async () => {
    const browser = world.behind("ada");
    browser.ip = ELSEWHERE;
    const status = await arrive(browser);
    expect(status).toMatchObject({ signedIn: false, refused: null });
    expect(status.methods.map((method) => method.id)).toEqual(["password"]);
    expect(browser.jar.size).toBe(0);
    expect((await goOn(browser, world.provider.id, true)).status).toBe(404);
  });

  it("is ignored whatever it says of where it came from", async () => {
    const browser = world.behind("ada", {
      "x-forwarded-for": PROXY,
      "x-real-ip": PROXY,
      forwarded: `for=${PROXY}`,
    });
    browser.ip = ELSEWHERE;
    expect((await arrive(browser)).signedIn).toBe(false);
  });

  it("is ignored from a load balancer trusted for people's addresses, which passes on what visitors send", async () => {
    const other = await proxyWorld({ env: { NOVI_TRUSTED_PROXIES: "10.0.0.0/8" } });
    try {
      const browser = other.behind("ada", { "x-forwarded-for": ELSEWHERE });
      browser.ip = BALANCER;
      const status = await arrive(browser);
      expect(status).toMatchObject({ signedIn: false, refused: null });
      expect(browser.jar.size).toBe(0);
      expect((await goOn(browser, other.provider.id, true)).status).toBe(404);
      // Nor does a session begun through the proxy go on through it.
      browser.ip = PROXY;
      expect((await arrive(browser)).signedIn).toBe(true);
      browser.ip = BALANCER;
      expect((await browser.call(meRoutes.get, {})).status).toBe(401);
    } finally {
      await other.stop();
    }
  });

  it("is believed from the listed proxy, whose word for where people are is not", async () => {
    const browser = world.behind("ivy", { "x-forwarded-for": ELSEWHERE });
    expect((await arrive(browser)).signedIn).toBe(true);
    const { user } = await browser.ok(meRoutes.get, {});
    const events = await world.server.services.db
      .select({ ipAddress: auditEvents.ipAddress })
      .from(auditEvents)
      .where(and(eq(auditEvents.entityId, user.id), eq(auditEvents.action, "session.sign-in")));
    expect(events).toEqual([{ ipAddress: PROXY }]);
  });

  it("believes no one where no such proxy is listed, and cannot be turned on there", async () => {
    const other = await proxyWorld({
      env: { NOVI_SIGN_IN_PROXIES: "", NOVI_TRUSTED_PROXIES: PROXY },
      enabled: false,
    });
    try {
      const refused = await other.admin.fails(
        signInProviderRoutes.setEnabled,
        { params: { id: other.provider.id }, body: { enabled: true } },
        "conflict",
      );
      expect(refused.message).toMatch(/no proxy's word.*NOVI_SIGN_IN_PROXIES/);
      const checked = await other.admin.ok(signInProviderRoutes.check, {
        body: { type: "proxy", settings: HEADERS },
      });
      expect(checked).toEqual({ ok: false, problem: refused.message });
      const tried = await other.admin.fails(
        signInProviderRoutes.tryHere,
        { params: { id: other.provider.id }, body: { revision: other.provider.revision } },
        "conflict",
      );
      expect(tried.message).toBe(refused.message);
      // One turned on while a proxy was listed is not believed once none is.
      await other.server.services.db.execute(sql`update sign_in_providers set enabled = true`);
      const browser = other.behind("ada");
      expect((await arrive(browser)).signedIn).toBe(false);
      expect(browser.jar.size).toBe(0);
    } finally {
      await other.stop();
    }
  });
});

describe("one that is on, where the operator no longer lists the proxy", () => {
  let other: ProxyWorld;
  /** An administrator by the proxy's word, with no other way in. */
  let dora: Browser;
  let token: string;
  beforeAll(async () => {
    other = await proxyWorld();
    await other.admin.ok(signInProviderRoutes.update, {
      params: { id: other.provider.id },
      body: {
        revision: other.provider.revision,
        groupMappings: [{ claim: "groups", value: "admins", groupId: ADMIN_GROUP_ID }],
      },
    });
    await turnOnAgents(other.admin);
    dora = other.behind("dora", { "x-acme-groups": "admins" });
    expect((await arrive(dora)).signedIn).toBe(true);
    token = (await dora.ok(tokenRoutes.create, { body: { name: "Dora's", scopes: [] } })).secret;
  });
  afterAll(() => other.stop());

  /** Asks with no proxy listed, as once the operator has taken the setting away. */
  async function unlisted<T>(ask: () => Promise<T>): Promise<T> {
    const { signInProxies } = other.server.services.config;
    const listed = signInProxies.splice(0);
    try {
      return await ask();
    } finally {
      signInProxies.push(...listed);
    }
  }
  const impact = async (id = other.provider.id) =>
    other.admin.ok(signInProviderRoutes.impact, { params: { id } });
  const settings = () => other.admin.ok(signInSettingsRoutes.get, {});
  const adminId = async () => (await other.admin.me()).user.id;

  /** What is asked, and the answer while the proxy is listed and once it is not. */
  const cases: [string, () => Promise<unknown>, unknown, unknown][] = [
    [
      "how many administrators can sign in",
      async () => {
        const { services } = other.server;
        return (await administratorsWhoCanSignIn(services, services.db, null)).length;
      },
      2,
      1,
    ],
    [
      "whether the administrator with a password may be deactivated",
      async () =>
        (await other.admin.ok(userRoutes.get, { params: { id: await adminId() } })).canDeactivate,
      true,
      false,
    ],
    [
      "whom requiring single sign-on would lock out",
      async () => (await settings()).stranded.people.map((each) => each.email).sort(),
      ["admin@example.com"],
      ["admin@example.com", "dora@example.com"],
    ],
    [
      "why single sign-on cannot be required",
      async () => (await settings()).cannotRequire,
      "not-through-provider",
      "no-provider",
    ],
    ["who loses their way in with it", async () => (await impact()).loseWayIn, 1, 0],
    [
      "the ways the sign-in page offers someone the header names",
      async () => (await other.behind("eve").ok(authRoutes.status, {})).methods.map((m) => m.shape),
      ["per-request", "credentials"],
      ["credentials"],
    ],
    [
      "whether a token acts for someone with no other way in",
      async () => (await verifyAccessToken(other.server.services, token, HERE)) !== null,
      true,
      false,
    ],
  ];
  it.each(cases)("is no way in: %s", async (_what, ask, listed, after) => {
    expect(await ask()).toEqual(listed);
    expect(await unlisted(ask)).toEqual(after);
  });

  it("does not let the last administrator who can sign in be deactivated", async () => {
    const id = await adminId();
    const { revision } = await other.admin.ok(userRoutes.get, { params: { id } });
    const refused = await unlisted(() =>
      other.admin.fails(
        userRoutes.update,
        { params: { id }, body: { revision, active: false } },
        "conflict",
      ),
    );
    expect(refused.message).toMatch(/no administrator who can sign in/);
  });

  it("does not stand in for the last provider while single sign-on is required", async () => {
    const directory = await other.admin.ok(signInProviderRoutes.create, {
      body: {
        type: "ldap",
        slug: "ldap",
        name: "Directory",
        settings: {
          host: "directory.example.com",
          bindAs: "anonymous",
          base: "dc=example,dc=com",
          groups: "none",
        },
      },
    });
    await other.admin.ok(signInProviderRoutes.setEnabled, {
      params: { id: directory.id },
      body: { enabled: true },
    });
    const { revision } = await dora.ok(signInSettingsRoutes.get, {});
    await dora.ok(signInSettingsRoutes.update, { body: { revision, required: true } });

    const refusals = async () => ({
      proxy: (await impact()).refused.turnOff,
      directory: (await impact(directory.id)).refused.turnOff,
    });
    // Dora, the only administrator who can sign in, does so through the proxy.
    expect(await refusals()).toEqual({ proxy: "last-administrator", directory: null });
    expect(await unlisted(refusals)).toEqual({ proxy: null, directory: "required" });
    const refused = await unlisted(() =>
      other.admin.fails(
        signInProviderRoutes.setEnabled,
        { params: { id: directory.id }, body: { enabled: false } },
        "conflict",
      ),
    );
    expect(refused.message).toMatch(/^Single sign-on is required and this is the only provider/);
  });
});

describe("a header that does not name one person", () => {
  const values: [string, string][] = [
    ["two names", "ada, bo"],
    ["two names without a blank", "ada,bo"],
    ["two addresses", "ada@example.com;bo@example.com"],
    ["a name and a comment", "ada (admin)"],
    ["an address in brackets", "Ada <ada@example.com>"],
    ["a name with a blank", "ada lovelace"],
    ["a tab", "ada\tbo"],
    ["characters that show nothing", Buffer.from("ada​", "utf8").toString("latin1")],
    ["a direction mark", Buffer.from("‮ada", "utf8").toString("latin1")],
    ["bytes that are not UTF-8", "ada\xff"],
    ["more than a name", "a".repeat(256)],
  ];
  it.each(values)("signs no one in: %s", async (_name, value) => {
    const browser = world.behind(null, { "x-acme-user": value });
    const status = await arrive(browser);
    expect(status).toMatchObject({ signedIn: false, refused: "unavailable" });
    expect(sessions(browser)).toEqual([]);
    const refused = await goOn(browser, world.provider.id, true);
    expect(refused.body).toMatchObject({ error: { code: "unavailable" } });
  });

  it.each([
    ["none", {}],
    ["an empty one", { "x-acme-user": "" }],
    ["one of blanks", { "x-acme-user": "   " }],
  ])("carries %s: no one is named, and nothing is wrong", async (_name, added) => {
    expect(await arrive(world.behind(null, added))).toMatchObject({
      signedIn: false,
      refused: null,
    });
  });
});

/** Over real connections, where a header can be sent twice as a program sends it. */
describe("a header sent twice", () => {
  let served: ProxyWorld;
  let http: ServerType;
  beforeAll(async () => {
    served = await proxyWorld({ env: { NOVI_SIGN_IN_PROXIES: "127.0.0.1" } });
    http = createHttpServer(served.server.app.fetch);
    http.listen(0, "127.0.0.1");
    await once(http, "listening");
  });
  afterAll(async () => {
    await new Promise((resolve) => http.close(resolve));
    await served.stop();
  });

  async function ask(lines: string[]) {
    const { port } = http.address() as AddressInfo;
    const socket = createConnection({ host: "127.0.0.1", port });
    const body = JSON.stringify({ asked: false });
    socket.write(
      [
        `POST ${authRoutes.continueThrough.path.replace(":id", served.provider.id)} HTTP/1.1`,
        `Host: ${new URL(ORIGIN).host}`,
        `Origin: ${ORIGIN}`,
        "X-Novi-Request: 1",
        "Content-Type: application/json",
        `Content-Length: ${body.length}`,
        "Connection: close",
        ...lines,
        "",
        body,
      ].join("\r\n"),
    );
    const chunks: Buffer[] = [];
    socket.on("data", (chunk) => chunks.push(chunk));
    await once(socket, "close");
    const answer = Buffer.concat(chunks).toString("utf8");
    return {
      cookie: /^set-cookie: novi_session=/im.test(answer),
      status: Number(/^HTTP\/1\.1 (\d+)/.exec(answer)?.[1]),
      refused: /"code":"([a-z-]+)"/.exec(answer)?.[1] ?? null,
    };
  }

  it("signs its person in when it is sent once", async () => {
    expect(await ask(["X-Acme-User: ada", "X-Acme-Email: ada@example.com"])).toEqual({
      cookie: true,
      status: 200,
      refused: null,
    });
  });

  it("counts another spelling of it as another header, which says nothing", async () => {
    expect((await ask(["X-Acme-User: ada", "X_Acme_User: mallory"])).status).toBe(200);
    expect(await ask(["X_Acme_User: mallory", "X-Acme_User: mallory"])).toEqual({
      cookie: false,
      status: 404,
      refused: "not-found",
    });
  });

  it.each([
    ["with two names", ["X-Acme-User: mallory", "X-Acme-User: ada"]],
    ["with one name twice", ["X-Acme-User: ada", "x-acme-user: ada"]],
    ["one of them empty", ["X-Acme-User:", "X-Acme-User: ada"]],
    [
      "for the address",
      ["X-Acme-User: ada", "X-Acme-Email: ada@example.com", "X-Acme-Email: bo@example.com"],
    ],
    ["for the groups", ["X-Acme-User: ada", "X-Acme-Groups: staff", "X-Acme-Groups: admins"]],
  ])("signs no one in: %s", async (_name, lines) => {
    expect(await ask(lines)).toEqual({
      cookie: false,
      status: 503,
      refused: "unavailable",
    });
  });
});

/**
 * Over real connections, through a proxy of the kind Novi asks for: it
 * takes away every header Novi reads from what a browser sends, however
 * its name is spelled, and then sets its own.
 */
describe("behind a proxy that takes away what browsers send", () => {
  const SAID = { user: "mallory", email: "admin@example.com", name: "Mallory", groups: "admins" };
  /** What a browser sends in the hope of being believed: each header Novi reads, by every spelling. */
  const FORGED = Object.fromEntries(
    Object.entries(SAID).flatMap(([what, value]) =>
      [`X-Acme-${what}`, `X_Acme_${what}`, `X-Acme_${what}`, `X_Acme-${what}`].map((name) => [
        name,
        value,
      ]),
    ),
  );
  const read = new Set(Object.values(HEADERS).map((name) => name.toLowerCase()));

  let served: ProxyWorld;
  let novi: ServerType;
  /** Who the proxy has signed in; null for no one. */
  let person: typeof SAID | null = null;
  /** The headers of each request that reached Novi, by name as it arrived. */
  const reached: [string, string][][] = [];
  /** The names the proxy took away. */
  const taken = new Set<string>();
  const proxy = createServer((incoming, answer) => {
    const headers: OutgoingHttpHeaders = {};
    for (const [name, value] of Object.entries(incoming.headers)) {
      if (read.has(name.replaceAll("_", "-"))) taken.add(name);
      else if (name !== "connection") headers[name] = value;
    }
    headers.host = new URL(ORIGIN).host;
    for (const [what, value] of Object.entries(person ?? {})) headers[`x-acme-${what}`] = value;
    const { port } = novi.address() as AddressInfo;
    const onward = request(
      {
        host: "127.0.0.1",
        port,
        path: incoming.url,
        method: incoming.method,
        headers,
        agent: false,
      },
      (reply) => {
        answer.writeHead(reply.statusCode ?? 502, reply.headers);
        reply.pipe(answer);
      },
    );
    onward.on("error", () => answer.destroy());
    incoming.pipe(onward);
  });

  beforeAll(async () => {
    served = await proxyWorld({ env: { NOVI_SIGN_IN_PROXIES: "127.0.0.1" } });
    await served.admin.ok(signInProviderRoutes.update, {
      params: { id: served.provider.id },
      body: {
        revision: served.provider.revision,
        groupMappings: [{ claim: "groups", value: "admins", groupId: ADMIN_GROUP_ID }],
      },
    });
    novi = createHttpServer(served.server.app.fetch);
    (novi as Server).on("request", ({ rawHeaders }) => {
      const headers: [string, string][] = [];
      for (let index = 0; index + 1 < rawHeaders.length; index += 2) {
        headers.push([String(rawHeaders[index]).toLowerCase(), String(rawHeaders[index + 1])]);
      }
      reached.push(headers);
    });
    novi.listen(0, "127.0.0.1");
    proxy.listen(0, "127.0.0.1");
    await Promise.all([once(novi, "listening"), once(proxy, "listening")]);
  });
  afterAll(async () => {
    proxy.closeAllConnections();
    await new Promise((resolve) => proxy.close(resolve));
    await new Promise((resolve) => novi.close(resolve));
    await served.stop();
  });

  /** A browser whose every request carries the forged headers, and goes through the proxy. */
  const forging = () => {
    const { port } = proxy.address() as AddressInfo;
    const app = {
      request: (path: string, init: RequestInit) =>
        fetch(new URL(path, `http://127.0.0.1:${port}`), { ...init, redirect: "manual" }),
    };
    return new Browser({ app } as unknown as TestServer, { added: FORGED });
  };
  const named = (user: string) => ({
    user,
    email: `${user}@example.com`,
    name: `${user} of Acme`,
    groups: "staff",
  });

  it("signs in whom the proxy names, by what the proxy says of them and nothing the browser sent", async () => {
    person = named("ada");
    reached.length = 0;
    const browser = forging();
    expect((await arrive(browser)).signedIn).toBe(true);
    const me = await browser.ok(meRoutes.get, {});
    expect(me.user).toMatchObject({ name: "ada of Acme", email: "ada@example.com" });
    expect(me.isAdmin).toBe(false);

    // The browser did send each of them, and the proxy's own are all that arrived.
    expect([...taken].sort()).toEqual(
      Object.keys(FORGED)
        .map((name) => name.toLowerCase())
        .sort(),
    );
    expect(reached).toHaveLength(3);
    for (const headers of reached) {
      const acme = headers.filter(([name]) => /^x[-_]acme/.test(name));
      expect(Object.fromEntries(acme)).toEqual({
        "x-acme-user": "ada",
        "x-acme-email": "ada@example.com",
        "x-acme-name": "ada of Acme",
        "x-acme-groups": "staff",
      });
      expect(acme).toHaveLength(4);
    }
  });

  it("is no one where the proxy has signed no one in", async () => {
    person = null;
    const browser = forging();
    const status = await arrive(browser);
    expect(status).toMatchObject({ signedIn: false, refused: null });
    expect(status.methods.map((method) => method.id)).toEqual(["password"]);
    expect((await goOn(browser, served.provider.id, true)).status).toBe(404);
    expect(sessions(browser)).toEqual([]);
  });

  it("stays signed out after signing out, until they go on", async () => {
    person = named("bo");
    const browser = forging();
    await arrive(browser);
    await browser.ok(authRoutes.signOut, {});
    expect((await browser.call(meRoutes.get, {})).status).toBe(401);
    expect((await arrive(browser)).signedIn).toBe(false);
    expect((await goOn(browser, served.provider.id, true)).status).toBe(200);
    expect((await browser.ok(meRoutes.get, {})).user.email).toBe("bo@example.com");
  });

  it("is the next person's once the proxy names someone else", async () => {
    person = named("cam");
    const browser = forging();
    await arrive(browser);
    person = named("dee");
    expect((await browser.call(meRoutes.get, {})).status).toBe(401);
    expect((await arrive(browser)).signedIn).toBe(true);
    expect((await browser.ok(meRoutes.get, {})).user.email).toBe("dee@example.com");
  });
});

describe("the session", () => {
  const holds = async (browser: Browser) => (await browser.call(meRoutes.get, {})).status;

  const ways: [string, { ip?: string; added?: Record<string, string> }][] = [
    ["names someone else", { added: { "x-acme-user": "bo" } }],
    ["names no one", { added: {} }],
    ["names two", { added: { "x-acme-user": "ada, bo" } }],
    ["did not come through the proxy", { ip: ELSEWHERE }],
  ];
  it.each(ways)("ends for good at the first request that %s", async (_name, change) => {
    const browser = world.behind("ada");
    await arrive(browser);
    expect(await holds(browser)).toBe(200);
    const { ip, added } = browser;
    browser.ip = change.ip ?? ip;
    browser.added = change.added ?? added;
    expect(await holds(browser)).toBe(401);
    // Its cookie opens nothing any more, even beside the header it began with.
    browser.ip = ip;
    browser.added = added;
    expect(await holds(browser)).toBe(401);
  });

  it("is the next person's own when the header changes, never the last one's", async () => {
    const browser = world.behind("ada");
    await arrive(browser);
    const ada = (await browser.ok(meRoutes.get, {})).user.id;
    browser.added = { "x-acme-user": "eve", "x-acme-email": "eve@example.com" };
    expect((await arrive(browser)).signedIn).toBe(true);
    const next = await browser.ok(meRoutes.get, {});
    expect(next.user).toMatchObject({ email: "eve@example.com" });
    expect(next.user.id).not.toBe(ada);
  });

  it("does not begin anywhere but where a page goes on", async () => {
    const browser = world.behind("ada");
    expect(await holds(browser)).toBe(401);
    expect((await browser.call(collectionRoutes.tree, {})).status).toBe(401);
    expect(browser.jar.size).toBe(0);
  });

  it("leaves everyone else's alone: a password's goes on through the proxy, header or not", async () => {
    const browser = world.behind("ada");
    await browser.ok(authRoutes.signIn, {
      body: { email: "admin@example.com", password: "correct horse" },
    });
    expect((await browser.ok(meRoutes.get, {})).user.email).toBe("admin@example.com");
    browser.added = {};
    expect(await holds(browser)).toBe(200);
  });

  it("ends with the provider, when it is turned off", async () => {
    const other = await proxyWorld();
    try {
      const browser = other.behind("ada");
      await arrive(browser);
      await other.admin.ok(signInProviderRoutes.setEnabled, {
        params: { id: other.provider.id },
        body: { enabled: false },
      });
      expect(await holds(browser)).toBe(401);
      expect((await arrive(browser)).signedIn).toBe(false);
    } finally {
      await other.stop();
    }
  });

  it("does not come back by itself after signing out, only when its person goes on", async () => {
    for (const signOut of [
      (browser: Browser) => browser.ok(authRoutes.signOut, {}),
      (browser: Browser) => browser.ok(authRoutes.signOutEverywhere, { body: {} }),
    ]) {
      const browser = world.behind("ada");
      await arrive(browser);
      await signOut(browser);
      const status = await arrive(browser);
      expect(status.signedIn).toBe(false);
      expect(status.methods[0]).toMatchObject({ id: world.provider.id, shape: "per-request" });
      expect(sessions(browser)).toEqual([]);
      expect(status.methods[0]).not.toHaveProperty("arriving");
      // A page that has not heard of it goes on by itself, and is refused.
      expect((await goOn(browser, world.provider.id, false)).status).toBe(409);
      expect(sessions(browser)).toEqual([]);
      const me = await browser.ok(authRoutes.continueThrough, {
        params: { id: world.provider.id },
        body: { asked: true },
      });
      expect(me.user.email).toBe("ada@example.com");
      expect(browser.cookies("novi_signed_out")).toEqual([]);
      expect(await holds(browser)).toBe(200);
    }
  });
});

describe("requests that change things", () => {
  it("are refused from another site's page, whatever the proxy adds to them", async () => {
    const browser = world.behind("ada");
    await arrive(browser);
    const cookie = browser.cookieHeader("/") ?? "";
    const send = (headers: Record<string, string>) =>
      world.server.app.request(
        authRoutes.signOut.path,
        { method: "POST", headers: { ...browser.added, cookie, ...headers } },
        { incoming: { socket: { remoteAddress: PROXY } } },
      );
    expect((await send({ origin: "https://elsewhere.example" })).status).toBe(403);
    expect((await send({ origin: ORIGIN })).status).toBe(403);
    expect((await browser.call(meRoutes.get, {})).status).toBe(200);
    expect((await send({ origin: ORIGIN, "x-novi-request": "1" })).status).toBe(200);
  });
});

describe("tokens for agents", () => {
  it("are asked for as ever: the header stands in for none, and takes nothing from one", async () => {
    const other = await proxyWorld();
    try {
      await turnOnAgents(other.admin);
      const { secret } = await makeToken(other.admin, []);
      const ask = (headers: Record<string, string>) =>
        rawMcp(other.server, {
          body: initializeMessage(),
          headers: { "x-acme-user": "ada", "x-acme-email": "ada@example.com", ...headers },
          ip: PROXY,
        });
      expect((await ask({})).status).toBe(401);
      expect((await ask({ authorization: "Bearer novi_pat_junk" })).status).toBe(401);
      expect((await ask({ authorization: `Bearer ${secret}` })).status).toBe(200);
      // Asking the endpoint made no account of whoever the header names.
      const people = rowsOf(
        await other.server.services.db.execute(sql`select email from users order by email`),
      );
      expect(people).toEqual([{ email: "admin@example.com" }]);
    } finally {
      await other.stop();
    }
  });
});

describe("what an administrator sets", () => {
  const make = (settings: FormValue) =>
    world.admin.call(signInProviderRoutes.create, {
      body: { type: "proxy", slug: "another", name: "Another", settings },
    });

  it("names no header by default, and says in one line what is trusted", async () => {
    const { kinds } = await world.admin.ok(signInProviderRoutes.kinds, {});
    const kind = kinds.find((each) => each.type === "proxy");
    const controls = kind?.form.sections.flatMap((section) => section.controls) ?? [];
    const headers = controls.filter((control) => control.key.endsWith("Header"));
    expect(headers).toHaveLength(4);
    for (const control of headers) {
      expect(control).not.toHaveProperty("default");
      expect(control).not.toHaveProperty("placeholder");
    }
    expect(headers[0]?.help).toMatch(/NOVI_SIGN_IN_PROXIES alone.*anyone can sign in as anyone/);
    expect((await make({})).status).toBe(400);
  });

  it.each([
    "Authorization",
    "Cookie",
    "Host",
    "Forwarded",
    "X-Forwarded-For",
    "X-Real-IP",
    "Sec-Fetch-Site",
    "X-Novi-Request",
    "bad name",
    "a:b",
  ])("takes no header requests carry for other reasons: %s", async (userHeader) => {
    expect((await make({ userHeader })).status).toBe(400);
  });

  it("takes each header once", async () => {
    const answer = await make({ userHeader: "X-Acme-User", emailHeader: "x-acme-user" });
    expect(answer.status).toBe(400);
  });

  it("is tried on the administrator's own request, changing nothing", async () => {
    const [name, value] = (world.admin.cookie ?? "").split("=");
    const tried = async (browser: Browser) => {
      browser.jar.set(name ?? "", { value: value ?? "", path: "/" });
      const { revision } = await world.admin.ok(signInProviderRoutes.get, {
        params: { id: world.provider.id },
      });
      return browser.ok(signInProviderRoutes.tryHere, {
        params: { id: world.provider.id },
        body: { revision },
      });
    };
    expect(await tried(world.behind("fay", { "x-acme-groups": "staff" }))).toMatchObject({
      status: "signed-in",
      identity: { subject: "fay", email: "fay@example.com", emailVerified: null },
      claims: [
        { name: "email", value: "fay@example.com" },
        { name: "groups", value: ["staff"] },
        { name: "user", value: "fay" },
      ],
      decision: { admitted: true, account: { kind: "created" } },
    });
    expect(await tried(world.behind(null))).toMatchObject({
      status: "failed",
      failure: "refused",
      said: expect.stringMatching(/names no one/),
    });
    expect(await tried(world.behind(null, { "x-acme-user": "a, b" }))).toMatchObject({
      status: "failed",
      failure: "invalid-response",
      said: expect.stringMatching(/not one name or address/),
    });
    const people = rowsOf(
      await world.server.services.db.execute(
        sql`select id from users where email = 'fay@example.com'`,
      ),
    );
    expect(people).toEqual([]);
  });
});

describe("who may use it", () => {
  type Call = (client: TestClient, id: string) => Promise<CallResult>;
  const tryIt: Call = async (client, id) => {
    const { revision } = await world.admin.ok(signInProviderRoutes.get, { params: { id } });
    return client.call(signInProviderRoutes.tryHere, { params: { id }, body: { revision } });
  };
  const continues: Call = (client, id) =>
    client.call(authRoutes.continueThrough, { params: { id }, body: { asked: true } });
  const signIn: Call = (client, id) =>
    client.call(authRoutes.signInThrough, { params: { id }, body: { name: "ada", password: "x" } });
  let person: TestClient;
  beforeAll(async () => {
    person = await world.server.addUser(world.admin, { email: "plain@example.com", name: "Plain" });
  });
  const cases: [string, "admin" | "person" | "nobody", Call, string][] = [
    ["try it", "admin", tryIt, "allowed"],
    ["try it", "person", tryIt, "forbidden"],
    ["try it", "nobody", tryIt, "unauthenticated"],
    // None of these comes through the proxy.
    ["go on", "admin", continues, "not-found"],
    ["go on", "nobody", continues, "not-found"],
    ["sign in with a password", "nobody", signIn, "not-found"],
  ];
  it.each(cases)("%s, as %s", async (_what, who, call, expected) => {
    const client = { admin: world.admin, person, nobody: world.server.client() }[who];
    const answer = await call(client, world.provider.id);
    const code = (answer.body as { error?: { code: string } }).error?.code ?? "allowed";
    expect(code).toBe(expected);
  });
});
