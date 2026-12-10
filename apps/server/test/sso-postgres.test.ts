import { randomBytes } from "node:crypto";
import { ADMIN_GROUP_ID, authRoutes, meRoutes, signInProviderRoutes, userRoutes } from "@novi/core";
import { eq, sql } from "drizzle-orm";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { openPostgresDatabase, rowsOf } from "../src/db/database.ts";
import { identities, sessions, users } from "../src/db/schema.ts";
import { createOidcProvider } from "../src/identity/oidc/provider.ts";
import { createSignInRegistry, passwordProvider } from "../src/identity/providers.ts";
import { Browser } from "./support/browser.ts";
import { POSTGRES_URL } from "./support/cluster.ts";
import { startTestProvider, type TestPerson, type TestProvider } from "./support/oidc-provider.ts";
import { createTestServer, ORIGIN, type TestClient, type TestServer } from "./support/server.ts";
import { clientOf } from "./support/sso.ts";

/**
 * Sign-in races only a PostgreSQL server shows: two Novi servers, each
 * with pools of its own, on one database. Skipped unless
 * `NOVI_TEST_POSTGRES_URL` names a server the tests may create databases
 * on.
 */

const TITLE =
  POSTGRES_URL === null
    ? "sign-in on a PostgreSQL server (skipped: set NOVI_TEST_POSTGRES_URL to run)"
    : "sign-in on a PostgreSQL server";

const CLIENT = { id: "novi-client", secret: "a client secret of the race" };

describe.skipIf(POSTGRES_URL === null)(TITLE, () => {
  let a: TestServer;
  let b: TestServer;
  let admin: TestClient;
  let idp: TestProvider;
  let providerId = "";
  let name = "";

  async function serverOn(url: string, label: string): Promise<TestServer> {
    const registry = createSignInRegistry();
    registry.register(passwordProvider);
    registry.register(createOidcProvider({ timeoutMs: 8000, discoveryTtlMs: 0 }));
    const database = await openPostgresDatabase(url, { poolSize: 8, name: label });
    return createTestServer({
      database,
      env: { NOVI_SIGN_IN_LOOPBACK_HTTP: "true" },
      signIn: registry,
    });
  }

  beforeAll(async () => {
    const server = new pg.Client({ connectionString: POSTGRES_URL as string });
    await server.connect();
    name = `novi_test_${randomBytes(6).toString("hex")}`;
    // Made here of letters and digits; quoted as an identifier all the same.
    await server.query(`create database "${name}"`);
    await server.end();
    const url = new URL(POSTGRES_URL as string);
    url.pathname = `/${name}`;
    a = await serverOn(url.toString(), `${name}-a`);
    b = await serverOn(url.toString(), `${name}-b`);
    admin = await a.setupAdmin();
    idp = await startTestProvider({
      clients: [
        {
          clientId: CLIENT.id,
          clientSecret: CLIENT.secret,
          redirectUris: [`${ORIGIN}/auth/oidc/callback`],
        },
      ],
    });
    const created = await admin.ok(signInProviderRoutes.create, {
      body: {
        type: "oidc",
        slug: "oidc",
        name: "Acme",
        settings: { issuer: idp.issuer, clientId: CLIENT.id, clientSecret: CLIENT.secret },
        admission: {
          newPeople: "anyone",
          domains: ["example.com"],
          requiredClaim: null,
          existingAccounts: true,
        },
        groupMappings: [{ claim: "groups", value: "admins", groupId: ADMIN_GROUP_ID }],
        attributeMappings: [],
      },
    });
    providerId = created.id;
    await admin.ok(signInProviderRoutes.setEnabled, {
      params: { id: providerId },
      body: { enabled: true },
    });
  }, 120_000);

  afterAll(async () => {
    await idp?.close();
    await a?.stop();
    await b?.stop();
    if (name !== "") {
      const server = new pg.Client({ connectionString: POSTGRES_URL as string });
      await server.connect();
      await server.query(`drop database if exists "${name}" with (force)`);
      await server.end();
    }
  });

  /** Begins a sign-in on `server` as `who`, to the door of the callback. */
  async function toCallback(server: TestServer, who: TestPerson, ip: string) {
    idp.approveAs(who);
    const browser = new Browser(server, { ip });
    const { redirectUrl } = await browser.ok(authRoutes.startProvider, {
      params: { id: providerId },
      body: {},
    });
    const at = await browser.visit(redirectUrl);
    return { browser, callback: at.location ?? "" };
  }

  it("lands both of two first sign-ins of one person at once signed in, to one account", async () => {
    for (let round = 0; round < 6; round++) {
      const who: TestPerson = {
        sub: `first-${round}`,
        claims: { email: `first-${round}@example.com`, email_verified: true },
      };
      const one = await toCallback(a, who, "203.0.113.31");
      const two = await toCallback(b, who, "203.0.113.32");
      const answers = await Promise.all([
        one.browser.visit(one.callback),
        two.browser.visit(two.callback),
      ]);
      // Never an error's JSON at the callback: a redirect, here to where they were going.
      expect(answers.map((answer) => [answer.status, answer.location])).toEqual([
        [303, "/"],
        [303, "/"],
      ]);
      const [x, y] = await Promise.all([
        one.browser.ok(meRoutes.get, {}),
        two.browser.ok(meRoutes.get, {}),
      ]);
      expect(x.user.id).toBe(y.user.id);
      const accounts = await a.services.db
        .select({ id: users.id })
        .from(users)
        .where(eq(users.email, `first-${round}@example.com`));
      const held = await a.services.db
        .select({ id: identities.id })
        .from(identities)
        .where(eq(identities.subject, who.sub));
      expect([accounts.length, held.length]).toEqual([1, 1]);
    }
  });

  it("says what happened to someone whose sign-in returns after a newer release upgraded the database", async () => {
    const { browser, callback } = await toCallback(
      a,
      { sub: "mid-upgrade", claims: { email: "mid@example.com", email_verified: true } },
      "203.0.113.41",
    );
    const [record] = rowsOf(
      await a.services.db.execute(sql`select value from settings where key = 'schema-release'`),
    );
    // A newer release migrates the database; server a has not looked since.
    await a.services.db.execute(
      sql`insert into drizzle.__drizzle_migrations (hash, created_at)
          select 'future', max(created_at) + 1000 from drizzle.__drizzle_migrations`,
    );
    await a.services.db.execute(
      sql`update settings set value = '{"release":"9.9.9","migration":"0099_future"}'::jsonb
          where key = 'schema-release'`,
    );
    try {
      expect(a.services.schema.needs()).toBeNull();
      const answer = await browser.visit(callback);
      expect({ status: answer.status, text: answer.body }).toEqual({
        status: 503,
        text: "This Novi server is older than its database, which Novi 9.9.9 has upgraded, so it does not serve it. Tell whoever runs Novi to replace this server with Novi 9.9.9 or later.",
      });
      const started = await a.services.db
        .select({ id: users.id })
        .from(users)
        .where(eq(users.email, "mid@example.com"));
      expect(started).toEqual([]);
    } finally {
      await a.services.db.execute(
        sql`delete from drizzle.__drizzle_migrations where hash = 'future'`,
      );
      await a.services.db.execute(
        sql`update settings set value = ${JSON.stringify(record?.value)}::jsonb where key = 'schema-release'`,
      );
      await a.services.schema.refresh();
      await b.services.schema.refresh();
    }
    expect(a.services.schema.needs()).toBeNull();
  });

  it("lets one of two disconnections at once take an administrator's only way in, never both", async () => {
    const only = (sub: string): TestPerson => ({
      sub,
      claims: { email: `${sub}@example.com`, email_verified: true, groups: ["admins"] },
    });
    const enter = async (server: TestServer, who: TestPerson, ip: string) => {
      const at = await toCallback(server, who, ip);
      await at.browser.visit(at.callback);
      return at.browser;
    };
    const xOnA = await enter(a, only("x-admin"), "203.0.113.41");
    await enter(b, only("y-admin"), "203.0.113.42");
    // The administrator who set Novi up leaves Administrators: X and Y are administrators only
    // through the provider.
    const ada = await admin.me();
    const read = await xOnA.ok(userRoutes.get, { params: { id: ada.user.id } });
    await xOnA.ok(userRoutes.update, {
      params: { id: ada.user.id },
      body: { revision: read.revision, groupIds: [] },
    });
    for (let round = 0; round < 6; round++) {
      const x = await enter(a, only("x-admin"), "203.0.113.43");
      const y = await enter(b, only("y-admin"), "203.0.113.44");
      const xId = (await x.ok(meRoutes.get, {})).user.id;
      const yId = (await y.ok(meRoutes.get, {})).user.id;
      const answers = await Promise.all([
        clientOf(a, x).call(userRoutes.disconnect, { params: { id: yId, providerId } }),
        clientOf(b, y).call(userRoutes.disconnect, { params: { id: xId, providerId } }),
      ]);
      expect(answers.map((answer) => answer.status).sort()).toEqual([200, 409]);
      const connected = await a.services.db
        .select({ userId: identities.userId })
        .from(identities)
        .where(eq(identities.providerId, providerId));
      expect(connected.filter((row) => row.userId === xId || row.userId === yId)).toHaveLength(1);
    }
  });

  it("counts sign-in limits across servers: 10 of 40 for an account from one address, 50 of 80 from an address", async () => {
    const tally = (answers: { status: number }[], status: number) =>
      answers.filter((answer) => answer.status === status).length;
    const pair = await Promise.all(
      Array.from({ length: 40 }, (_, i) =>
        (i % 2 === 0 ? a : b).client({ ip: "198.51.100.150" }).call(authRoutes.signIn, {
          body: { email: "limited@example.com", password: `guess ${i}` },
        }),
      ),
    );
    expect(tally(pair, 401)).toBe(10);
    const address = await Promise.all(
      Array.from({ length: 80 }, (_, i) =>
        (i % 2 === 0 ? a : b).client({ ip: "198.51.100.200" }).call(authRoutes.signIn, {
          body: { email: `nobody-${i}@example.com`, password: "a guess" },
        }),
      ),
    );
    expect(tally(address, 401)).toBe(50);
    void sessions;
  });
});
