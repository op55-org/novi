import {
  ADMIN_GROUP_ID,
  authRoutes,
  DEFAULT_ADMISSION,
  meRoutes,
  SETTINGS_UNUSABLE,
  signInProviderRoutes,
  signInSettingsRoutes,
  userRoutes,
} from "@novi/core";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { users } from "../src/db/schema.ts";
import { Browser } from "./support/browser.ts";
import { startTestProvider, type TestProvider } from "./support/oidc-provider.ts";
import { type SamlWorld, samlPerson, samlWorld } from "./support/saml.ts";
import { createTestServer, ORIGIN, type TestClient, type TestServer } from "./support/server.ts";
import { CLIENT_ID, CLIENT_SECRET, person } from "./support/sso.ts";

/**
 * A SAML provider that worked, and is still turned on, on a server whose
 * address has become plain http, where no answer can come back to it. It
 * signs no one in there, so nothing may count on it: not the ways to sign
 * in, not who would be shut out were single sign-on required, not the last
 * provider while it is, nor the administrators who can sign in. Beside it
 * stands an OpenID Connect provider, which still works.
 *
 * The same holds of one the operator no longer allows to be where it is,
 * and of settings that would make one that works such a provider.
 */

let saml: SamlWorld;
/** The server at its plain http address, on the same database. */
let moved: TestServer;
let openId: TestProvider;
/** The administrator there, by password, and signed in through OpenID Connect. */
let admin: TestClient;
let through: Browser;
let openIdId = "";
let adaId = "";

/** Signs Ada in through OpenID Connect on the moved server. */
async function signInThere(): Promise<Browser> {
  const browser = new Browser(moved);
  openId.approveAs(person("ada", { email: "admin@example.com", email_verified: true }));
  const { redirectUrl } = await browser.ok(authRoutes.startProvider, {
    params: { id: openIdId },
    body: {},
  });
  await browser.follow(redirectUrl);
  return browser;
}

beforeAll(async () => {
  saml = await samlWorld({
    admission: {
      domains: ["example.com", "other.example"],
      existingAccounts: true,
      vouches: true,
    },
  });
  adaId = (await saml.admin.me()).user.id;
  const add = (name: string) =>
    saml.server.addUser(saml.admin, { email: `${name}@other.example`, name });
  // One whom the provider's rules would let in by their address, and one who has signed in by it.
  await add("joins");
  await add("known");
  for (const [subject, email] of [
    ["ada", "admin@example.com"],
    ["known", "known@other.example"],
  ] as const) {
    expect(await saml.signIn(samlPerson(subject, { email }))).toMatchObject({ signedIn: true });
  }

  moved = await createTestServer({
    database: saml.server.database,
    env: { NOVI_SITE_URL: ORIGIN, NOVI_SIGN_IN_LOOPBACK_HTTP: "true" },
  });
  openId = await startTestProvider({
    clients: [
      {
        clientId: CLIENT_ID,
        clientSecret: CLIENT_SECRET,
        redirectUris: [`${ORIGIN}/auth/oidc/callback`],
      },
    ],
  });
  admin = moved.client();
  await admin.ok(authRoutes.signIn, {
    body: { email: "admin@example.com", password: "correct horse" },
  });
  const added = await admin.ok(signInProviderRoutes.create, {
    body: {
      type: "oidc",
      slug: "oidc",
      name: "Other",
      settings: { issuer: openId.issuer, clientId: CLIENT_ID, clientSecret: CLIENT_SECRET },
      admission: { ...DEFAULT_ADMISSION, domains: ["example.com"], existingAccounts: true },
    },
  });
  openIdId = added.id;
  await admin.ok(signInProviderRoutes.setEnabled, {
    params: { id: openIdId },
    body: { enabled: true },
  });
  through = await signInThere();
});
afterAll(async () => {
  await openId?.close();
  await moved?.close();
  await saml?.stop();
});

describe("a provider that is on where its answers cannot come back", () => {
  it("is not among the ways to sign in, and starts nothing", async () => {
    const { methods } = await moved.client().ok(authRoutes.status, {});
    expect(methods.map((method) => method.name)).toEqual(["Email and password", "Other"]);
    const start = await moved
      .client()
      .call(authRoutes.startProvider, { params: { id: saml.provider.id }, body: {} });
    expect(start).toMatchObject({ status: 404, body: { error: { code: "not-found" } } });
  });

  it("lets no one in, by address or by having come before, in what requiring it would do", async () => {
    const { stranded, cannotRequire } = await through.ok(signInSettingsRoutes.get, {});
    expect(cannotRequire).toBeNull();
    expect(stranded.people.map((one) => one.name).sort()).toEqual(["joins", "known"]);
    expect(stranded.total).toBe(2);
  });

  it("is not what an administrator can require single sign-on by", async () => {
    // A session that began through it while it worked, brought along by hand: browsers do not.
    const before = await saml.signIn(samlPerson("ada", { email: "admin@example.com" }));
    const token = before.browser.jar.get("__Host-novi_session")?.value ?? "";
    const client = moved.client();
    client.cookie = `novi_session=${token}`;
    const { cannotRequire, revision } = await client.ok(signInSettingsRoutes.get, {});
    expect(cannotRequire).toBe("not-through-provider");
    const required = await client.call(signInSettingsRoutes.update, {
      body: { revision, required: true },
    });
    expect(required.status).toBeGreaterThanOrEqual(400);
  });

  it("does not stand in for the last provider that works while single sign-on is required", async () => {
    const { revision } = await through.ok(signInSettingsRoutes.get, {});
    await through.ok(signInSettingsRoutes.update, { body: { revision, required: true } });
    const params = { id: openIdId };
    try {
      const { methods } = await moved.client().ok(authRoutes.status, {});
      expect(methods.map((method) => method.name)).toEqual(["Other"]);
      const impact = await through.ok(signInProviderRoutes.impact, { params });
      // Ada signs in by no other now.
      expect(impact.loseWayIn).toBe(1);
      expect(impact.refused).toEqual({ turnOff: "required", delete: "required" });
      for (const answer of [
        await through.call(signInProviderRoutes.setEnabled, { params, body: { enabled: false } }),
        await through.call(signInProviderRoutes.delete, { params }),
        // Nor for the last administrator's way in.
        await through.call(userRoutes.disconnect, { params: { id: adaId, providerId: openIdId } }),
      ]) {
        expect(answer).toMatchObject({ status: 409, body: { error: { code: "conflict" } } });
      }
      expect((await through.ok(signInProviderRoutes.get, { params })).enabled).toBe(true);
    } finally {
      const now = await through.ok(signInSettingsRoutes.get, {});
      await through.ok(signInSettingsRoutes.update, {
        body: { revision: now.revision, required: false },
      });
    }
  });

  it("is not offered to sign in again by, and stays what a session began through", async () => {
    const own = async (client: TestClient | Browser) => {
      const { providers, sessionProvider } = (await client.ok(meRoutes.get, {})).signIn;
      return [providers.map((one) => one.name), sessionProvider?.name ?? null];
    };
    expect(await own(through)).toEqual([["Other"], "Other"]);
    const before = await saml.signIn(samlPerson("ada", { email: "admin@example.com" }));
    // Where it works, it is among them.
    const { providers, sessionProvider } = (await before.browser.ok(meRoutes.get, {})).signIn;
    expect(providers.map((one) => one.name)).toContain("Acme");
    expect(sessionProvider?.name).toBe("Acme");
    const token = before.browser.jar.get("__Host-novi_session")?.value ?? "";
    const client = moved.client();
    client.cookie = `novi_session=${token}`;
    expect(await own(client)).toEqual([["Other"], "Acme"]);
  });

  it("can itself be turned off, which no one is told loses them anything", async () => {
    const params = { id: saml.provider.id };
    const impact = await through.ok(signInProviderRoutes.impact, { params });
    expect(impact.refused).toEqual({ turnOff: null, delete: null });
  });
});

/** Requires single sign-on, or stops requiring it, as `who`. */
async function require(who: TestClient | Browser, required: boolean) {
  const { revision } = await who.ok(signInSettingsRoutes.get, {});
  return who.call(signInSettingsRoutes.update, { body: { revision, required } });
}

const methodsOf = async (server: TestServer) =>
  (await server.client().ok(authRoutes.status, {})).methods.map((method) => method.name);

describe("a provider on this machine over plain http, once the operator allows none", () => {
  const PROXY = "10.0.0.7";

  it("is no way in, whatever asks, and the one that works is kept", async () => {
    const world = await samlWorld({
      admission: { domains: ["example.com"], existingAccounts: true, vouches: true },
    });
    const later = await createTestServer({
      database: world.server.database,
      env: {
        NOVI_SITE_URL: world.site,
        NOVI_SIGN_IN_LOOPBACK_HTTP: "false",
        NOVI_SIGN_IN_PROXIES: PROXY,
      },
    });
    try {
      const ada = samlPerson("ada", { email: "admin@example.com" });
      expect((await world.signIn(ada)).signedIn).toBe(true);
      const byPassword = later.client();
      await byPassword.ok(authRoutes.signIn, {
        body: { email: "admin@example.com", password: "correct horse" },
      });

      const saved = { id: world.provider.id };
      const said = expect.stringMatching(/sign-on address is reached over https.*LOOPBACK_HTTP/);
      expect(
        await byPassword.ok(signInProviderRoutes.check, {
          body: { type: "saml", settings: world.provider.settings },
        }),
      ).toEqual({ ok: false, problem: said });
      expect(await methodsOf(later)).toEqual(["Email and password"]);
      const start = { params: saved, body: {} };
      expect((await later.client().call(authRoutes.startProvider, start)).status).toBe(404);
      const settings = await byPassword.ok(signInSettingsRoutes.get, {});
      expect([settings.cannotRequire, settings.stranded.total]).toEqual(["no-provider", 1]);
      expect((await byPassword.me()).signIn.providers).toEqual([]);

      // Beside one that works, and is then the only one.
      const { id } = await byPassword.ok(signInProviderRoutes.create, {
        body: {
          type: "proxy",
          slug: "proxy",
          name: "Front door",
          settings: { userHeader: "X-Acme-User" },
          admission: {
            ...DEFAULT_ADMISSION,
            domains: ["example.com"],
            existingAccounts: true,
            vouches: true,
          },
        },
      });
      const params = { id };
      await byPassword.ok(signInProviderRoutes.setEnabled, { params, body: { enabled: true } });
      const carried = new Browser(later, {
        ip: PROXY,
        origin: world.site,
        added: { "x-acme-user": "admin@example.com" },
      });
      await carried.ok(authRoutes.continueThrough, { params, body: { asked: true } });
      expect((await require(carried, true)).status).toBe(200);
      const impact = await carried.ok(signInProviderRoutes.impact, { params });
      expect(impact.refused).toEqual({ turnOff: "required", delete: "required" });
      const off = { params, body: { enabled: false } };
      expect((await carried.call(signInProviderRoutes.setEnabled, off)).status).toBe(409);
      expect((await carried.call(signInProviderRoutes.delete, { params })).status).toBe(409);
      // The other, which signs no one in, may be turned off.
      const other = { params: saved, body: { enabled: false } };
      expect((await carried.call(signInProviderRoutes.setEnabled, other)).status).toBe(200);
    } finally {
      await later.close();
      await world.stop();
    }
  });
});

describe("over plain http on this machine, settings that would take people to another site", () => {
  const admission = { domains: ["example.com"], existingAccounts: true, vouches: true };
  const ada = samlPerson("ada", { email: "admin@example.com" });

  /** Novi and the provider both at 127.0.0.1, and the provider's settings at `localhost`. */
  async function onThisMachine(port: number, more: Parameters<typeof samlWorld>[0] = {}) {
    const world = await samlWorld({ site: `http://127.0.0.1:${port}`, admission, ...more });
    const elsewhere = {
      ...world.provider.settings,
      signOnUrl: world.idp.signOnUrl.replace("127.0.0.1", "localhost"),
    };
    const params = { id: world.provider.id };
    const read = () => world.admin.ok(signInProviderRoutes.get, { params });
    const save = (who: TestClient | Browser, revision: number, changes: object = {}) =>
      who.call(signInProviderRoutes.update, {
        params,
        body: { revision, settings: elsewhere, ...changes },
      });
    return { world, elsewhere, params, read, save };
  }

  it("are saved where others can sign in, once whoever saves them was told", async () => {
    const { world, elsewhere, params, read, save } = await onThisMachine(3247);
    try {
      expect((await world.signIn(ada)).signedIn).toBe(true);
      const why =
        /could not come back from http:\/\/localhost:\d+.*only from http:\/\/127\.0\.0\.1/;
      expect(
        await world.admin.ok(signInProviderRoutes.check, {
          body: { type: "saml", settings: elsewhere },
        }),
      ).toEqual({ ok: false, problem: expect.stringMatching(why) });

      // The same host over https is another site too.
      const overHttps = {
        ...world.provider.settings,
        signOnUrl: world.idp.signOnUrl.replace("http:", "https:"),
      };
      const other = await world.admin.ok(signInProviderRoutes.check, {
        body: { type: "saml", settings: overHttps },
      });
      expect(other.ok).toBe(false);

      const { revision } = await read();
      expect(await save(world.admin, revision)).toMatchObject({
        status: 409,
        body: {
          error: {
            code: "conflict",
            message: expect.stringMatching(why),
            details: { reason: SETTINGS_UNUSABLE },
          },
        },
      });
      expect(await read()).toMatchObject({ revision, settings: world.provider.settings });
      expect((await world.signIn(ada)).signedIn).toBe(true);

      expect((await save(world.admin, revision, { evenIfUnusable: true })).status).toBe(200);
      expect(await methodsOf(world.server)).toEqual(["Email and password"]);
      // It was no way in already: there is nothing more to say, nor to turn it on by.
      expect((await save(world.admin, revision + 1, { name: "Acme 2" })).status).toBe(200);
      const enable = (enabled: boolean) =>
        world.admin.call(signInProviderRoutes.setEnabled, { params, body: { enabled } });
      expect((await enable(false)).status).toBe(200);
      expect((await enable(true)).status).toBe(409);
    } finally {
      await world.stop();
    }
  });

  it("are never saved for the only way in while single sign-on is required", async () => {
    const { world, read, save } = await onThisMachine(3247);
    try {
      const { browser } = await world.signIn(ada);
      expect((await require(browser, true)).status).toBe(200);
      const { revision } = await browser.ok(signInProviderRoutes.get, {
        params: { id: world.provider.id },
      });
      expect(await save(browser, revision, { evenIfUnusable: true })).toMatchObject({
        status: 409,
        body: { error: { message: expect.stringMatching(/^Single sign-on is required and this/) } },
      });
      expect((await require(browser, false)).status).toBe(200);
      expect((await read()).revision).toBe(revision);
      expect((await world.signIn(ada)).signedIn).toBe(true);
    } finally {
      await world.stop();
    }
  });

  it("are never saved where they would leave no administrator, with what else the change takes", async () => {
    // Ada was put in Administrators by hand and comes in by the provider alone; Bo has a
    // password, and is an administrator by the provider's word.
    const { world, read, save } = await onThisMachine(3247, {
      groupMappings: [{ claim: "groups", value: "leads", groupId: ADMIN_GROUP_ID }],
    });
    try {
      await world.server.addUser(world.admin, { email: "bo@example.com", name: "Bo" });
      const bo = samlPerson("bo", { email: "bo@example.com", groups: ["leads"] });
      expect((await world.signIn(bo)).signedIn).toBe(true);
      const { browser } = await world.signIn(ada);
      const adaId = (await browser.ok(meRoutes.get, {})).user.id;
      await world.server.services.db
        .update(users)
        .set({ passwordHash: null })
        .where(eq(users.id, adaId));

      const { revision } = await read();
      const both = { evenIfUnusable: true, groupMappings: [] };
      expect(await save(browser, revision, both)).toMatchObject({
        status: 409,
        body: {
          error: { message: expect.stringMatching(/would leave Novi with no administrator/) },
        },
      });
      expect((await read()).revision).toBe(revision);
      // Bo is left by the settings alone.
      expect((await save(browser, revision, { evenIfUnusable: true })).status).toBe(200);
    } finally {
      await world.stop();
    }
  });
});
