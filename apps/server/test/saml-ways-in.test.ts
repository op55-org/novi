import {
  authRoutes,
  DEFAULT_ADMISSION,
  signInProviderRoutes,
  meRoutes,
  SETTINGS_UNUSABLE,
  signInSettingsRoutes,
  userRoutes,
} from "@novi/core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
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

  it("can itself be turned off, which no one is told loses them anything", async () => {
    const params = { id: saml.provider.id };
    const impact = await through.ok(signInProviderRoutes.impact, { params });
    expect(impact.refused).toEqual({ turnOff: null, delete: null });
  });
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

