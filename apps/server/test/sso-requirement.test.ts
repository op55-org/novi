import {
  type AdmissionInput,
  authRoutes,
  meRoutes,
  signInProviderRoutes,
  signInSettingsRoutes,
} from "@novi/core";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Browser } from "./support/browser.ts";
import { entryOf, ldapWorld } from "./support/ldap.ts";
import { samlPerson, samlWorld } from "./support/saml.ts";
import { createTestServer, type TestClient, type TestServer } from "./support/server.ts";
import { person, ssoWorld } from "./support/sso.ts";

/**
 * Who is said to be shut out were single sign-on required, and who is: the
 * preview and the sign-in go by one rule, for each kind of provider. A
 * member is named exactly when signing in through the provider, with the
 * most it can say of their address, would not open their account.
 */

/** One server with one provider, however its kind is set up. */
interface World {
  server: TestServer;
  admin: TestClient;
  admit(admission: AdmissionInput): Promise<unknown>;
  /** Signs in as the member the provider knows by `email`, and returns whose account it opened. */
  signInAs(email: string): Promise<string | null>;
  stop(): Promise<void>;
}

async function openIdConnect(): Promise<World> {
  const world = await ssoWorld();
  let people = 0;
  return {
    server: world.server,
    admin: world.admin,
    admit: (admission) => world.change({ admission }),
    async signInAs(email) {
      const { browser, failed } = await world.signIn(
        person(`member-${++people}`, { email, email_verified: true }),
      );
      return failed === null ? (await browser.ok(meRoutes.get, {})).user.id : null;
    },
    stop: () => world.stop(),
  };
}

async function saml(): Promise<World> {
  const world = await samlWorld();
  let people = 0;
  return {
    server: world.server,
    admin: world.admin,
    admit: (admission) => world.change({ admission }),
    async signInAs(email) {
      const { browser, signedIn } = await world.signIn(samlPerson(`member-${++people}`, { email }));
      return signedIn ? (await browser.ok(meRoutes.get, {})).user.id : null;
    },
    stop: () => world.stop(),
  };
}

async function directory(): Promise<World> {
  // Someone of each member's address: `both` adds them in this order.
  const world = await ldapWorld({
    entries: Array.from({ length: 10 }, (_, at) => entryOf(`member-${at + 1}`, "their password")),
  });
  return {
    server: world.server,
    admin: world.admin,
    admit: (admission) => world.change({ admission }),
    async signInAs(email) {
      const { browser, status } = await world.signIn(
        email.slice(0, email.indexOf("@")),
        "their password",
      );
      return status === 200 ? (await browser.ok(meRoutes.get, {})).user.id : null;
    },
    stop: () => world.stop(),
  };
}

async function proxyHeader(): Promise<World> {
  const ip = "10.0.0.7";
  const server = await createTestServer({ env: { NOVI_SIGN_IN_PROXIES: ip } });
  const admin = await server.setupAdmin();
  const { id } = await admin.ok(signInProviderRoutes.create, {
    body: {
      type: "proxy",
      slug: "proxy",
      name: "Front door",
      settings: { userHeader: "X-Acme-User" },
    },
  });
  const params = { id };
  await admin.ok(signInProviderRoutes.setEnabled, { params, body: { enabled: true } });
  return {
    server,
    admin,
    async admit(admission) {
      const { revision } = await admin.ok(signInProviderRoutes.get, { params });
      return admin.ok(signInProviderRoutes.update, { params, body: { revision, admission } });
    },
    async signInAs(email) {
      const browser = new Browser(server, { ip, added: { "x-acme-user": email } });
      const { status } = await browser.call(authRoutes.continueThrough, {
        params,
        body: { asked: true },
      });
      return status === 200 ? (await browser.ok(meRoutes.get, {})).user.id : null;
    },
    stop: () => server.stop(),
  };
}

const rules = (changes: Partial<AdmissionInput>): AdmissionInput => ({
  newPeople: "none",
  domains: ["example.com"],
  requiredClaim: null,
  existingAccounts: true,
  vouches: false,
  ...changes,
});

const kinds: [name: string, open: () => Promise<World>, saysVerified: boolean][] = [
  ["OpenID Connect", openIdConnect, true],
  ["SAML", saml, false],
  ["LDAP", directory, false],
  ["Proxy header", proxyHeader, false],
];

describe.each(kinds)("%s", (_kind, open, saysVerified) => {
  let world: World;
  let members = 0;
  beforeAll(async () => {
    world = await open();
  });
  afterAll(() => world.stop());

  /** Adds a member, says whether the preview names them, then has them sign in. */
  async function both(admission: AdmissionInput, change: { emailVerified?: boolean } = {}) {
    await world.admit(admission);
    const email = `member-${++members}@example.com`;
    const member = await world.server.addUser(world.admin, { email, name: `Member ${members}` });
    const { id } = (await member.me()).user;
    if (change.emailVerified === false) {
      await world.server.services.db.execute(
        sql`update users set email_verified = false where id = ${id}`,
      );
    }
    const { stranded } = await world.admin.ok(signInSettingsRoutes.get, {});
    const named = stranded.people.some((one) => one.id === id);
    const opened = (await world.signInAs(email)) === id;
    // Whoever signs in has an identity then, and is not named any more; the rest are taken out.
    await world.server.services.db.execute(sql`update users set active = false where id = ${id}`);
    return { named, opened };
  }

  const cases: [name: string, admission: AdmissionInput, opens: boolean][] = [
    ["where addresses join and the provider's are its own", rules({ vouches: true }), true],
    ["where addresses join as the provider verifies them", rules({}), saysVerified],
    ["where addresses join at another domain", rules({ domains: ["other.example"] }), false],
    ["where no address joins", rules({ existingAccounts: false, vouches: true }), false],
    [
      "where anyone gets an account, which is not theirs",
      rules({ existingAccounts: false, newPeople: "anyone" }),
      false,
    ],
  ];

  it.each(cases)(
    "names who would be shut out, and nobody else, %s",
    async (_name, admission, opens) => {
      expect(await both(admission)).toEqual({ named: !opens, opened: opens });
    },
  );

  it("names a member whose own address nobody verified", async () => {
    expect(await both(rules({ vouches: true }), { emailVerified: false })).toEqual({
      named: true,
      opened: false,
    });
  });
});
