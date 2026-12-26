import {
  authRoutes,
  meRoutes,
  newId,
  RECENT_SIGN_IN_MS,
  SIGN_IN_AGAIN,
  signInSettingsRoutes,
  tokenRoutes,
  userRoutes,
} from "@novi/core";
import { and, eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { DB_NOW, interval } from "../src/db/now.ts";
import { accessTokens, auditEvents, sessions } from "../src/db/schema.ts";
import { recoveryLink } from "../src/identity/accounts.ts";
import { MAX_SESSIONS_PER_PERSON } from "../src/identity/sessions.ts";
import { initializeMessage, makeToken, rawMcp, turnOnAgents } from "./support/agents.ts";
import { freshDatabase, hasPostgres, ON_REAL_SESSIONS } from "./support/postgres.ts";
import { createTestServer, type TestClient, type TestServer } from "./support/server.ts";
import { clientOf, person, ssoWorld } from "./support/sso.ts";
import { elapse } from "./support/time.ts";

/**
 * A person's own account against someone holding one of their sessions:
 * making a token, which outlasts the session, asks who is asking; signing
 * out everywhere, changing the password, and setting one from a reset link
 * end the person's tokens too, unless they say not to; and the sessions
 * one person holds are bounded.
 */

/** Whether a token acts at the agents' endpoint now: 200, or 401 when it may not. */
async function acts(server: Pick<TestServer, "app">, secret: string): Promise<boolean> {
  const response = await rawMcp(server, {
    body: initializeMessage(),
    headers: { authorization: `Bearer ${secret}` },
  });
  if (response.status !== 200 && response.status !== 401) {
    throw new Error(`The endpoint answered ${response.status}.`);
  }
  return response.status === 200;
}

let server: TestServer;
let admin: TestClient;

beforeAll(async () => {
  server = await createTestServer();
  admin = await server.setupAdmin();
  await turnOnAgents(admin);
});

afterAll(async () => {
  await server?.stop();
});

let people = 0;
async function someone(): Promise<{ client: TestClient; id: string; email: string }> {
  people += 1;
  const email = `person-${people}@example.com`;
  const client = await server.addUser(admin, { email, name: `Person ${people}` });
  return { client, id: (await client.me()).user.id, email };
}

describe("making a token", () => {
  it("asks someone with a password for it again, and counts a wrong one with changing it", async () => {
    const { client } = await someone();
    const make = (password?: string) =>
      client.call(tokenRoutes.create, {
        body: { name: "Laptop", scopes: [], ...(password === undefined ? {} : { password }) },
      });
    const missing = await make();
    expect(missing.status).toBe(400);
    expect(JSON.stringify(missing.body)).toContain('"path":"body.password"');
    expect((await make("a good password")).status).toBe(200);

    const wrong = await make("a guess");
    expect(wrong.status).toBe(403);
    expect(wrong.body).toMatchObject({ error: { details: { field: "password" } } });
    for (let i = 0; i < 9; i++) expect((await make(`guess ${i}`)).status).toBe(403);
    // One limit for both: a session someone took guesses no more through changing it.
    const change = await client.call(meRoutes.changePassword, {
      body: { currentPassword: "another guess", newPassword: "a newer good password" },
    });
    expect(change.status).toBe(429);
    expect((await make("a good password")).status).toBe(429);
  });

  it("asks someone who signs in only through a provider for a sign-in in the last ten minutes", async () => {
    const world = await ssoWorld({ admission: { newPeople: "anyone" } });
    try {
      await turnOnAgents(world.admin);
      const atAcme = person("cy-1", { email: "cy@example.com", email_verified: true });
      const cy = await world.signIn(atAcme);
      await makeToken(clientOf(world.server, cy.browser), []);
      await elapse(world.server, RECENT_SIGN_IN_MS + 1000);
      const refused = await clientOf(world.server, cy.browser).call(tokenRoutes.create, {
        body: { name: "Later", scopes: [] },
      });
      expect(refused.status).toBe(403);
      expect(refused.body).toMatchObject({ error: { details: { reason: SIGN_IN_AGAIN } } });
      // A password is not what it asks of someone who has none.
      const guessed = await clientOf(world.server, cy.browser).call(tokenRoutes.create, {
        body: { name: "Later", scopes: [], password: "anything" },
      });
      expect(guessed.status).toBe(403);
      expect((await world.signIn(atAcme, { browser: cy.browser })).failed).toBeNull();
      await makeToken(clientOf(world.server, cy.browser), []);
    } finally {
      await world.stop();
    }
  });

  it("asks for a recent sign-in, not the password, while single sign-on is required", async () => {
    const world = await ssoWorld({
      admission: { newPeople: "none", domains: ["example.com"], existingAccounts: true },
    });
    try {
      await turnOnAgents(world.admin);
      const ada = await world.signIn(
        person("ada-1", { email: "admin@example.com", email_verified: true }),
      );
      expect(ada.failed).toBeNull();
      const settings = await ada.browser.ok(signInSettingsRoutes.get, {});
      await ada.browser.ok(signInSettingsRoutes.update, {
        body: { revision: settings.revision, required: true },
      });
      const through = clientOf(world.server, ada.browser);
      await through.ok(tokenRoutes.create, { body: { name: "Now", scopes: [] } });
      await elapse(world.server, RECENT_SIGN_IN_MS + 1000);
      const refused = await through.call(tokenRoutes.create, {
        body: { name: "Later", scopes: [], password: "correct horse" },
      });
      expect(refused.status).toBe(403);
      expect(refused.body).toMatchObject({ error: { details: { reason: SIGN_IN_AGAIN } } });
    } finally {
      await world.stop();
    }
  });
});

describe("a person's own answer to a session someone took", () => {
  it("signing out everywhere revokes their tokens, unless they say not to", async () => {
    const { client, id, email } = await someone();
    const first = await makeToken(client, []);
    const second = await makeToken(client, ["data:read"]);
    // Sent as it always was, with no body: their tokens go too.
    await client.ok(authRoutes.signOutEverywhere, {});
    expect([await acts(server, first.secret), await acts(server, second.secret)]).toEqual([
      false,
      false,
    ]);
    const rows = await server.services.db
      .select({ revokedBy: accessTokens.revokedBy })
      .from(accessTokens)
      .where(eq(accessTokens.userId, id));
    expect(rows).toEqual([{ revokedBy: id }, { revokedBy: id }]);

    await client.ok(authRoutes.signIn, { body: { email, password: "a good password" } });
    const kept = await makeToken(client, []);
    await client.ok(authRoutes.signOutEverywhere, { body: { revokeTokens: false } });
    expect(await acts(server, kept.secret)).toBe(true);
  });

  it("changing their password revokes their tokens, unless they say not to", async () => {
    const { client } = await someone();
    const gone = await makeToken(client, []);
    await client.ok(meRoutes.changePassword, {
      body: { currentPassword: "a good password", newPassword: "a second good password" },
    });
    expect(await acts(server, gone.secret)).toBe(false);
    const kept = await makeToken(client, []);
    await client.ok(meRoutes.changePassword, {
      body: {
        currentPassword: "a second good password",
        newPassword: "a third good password",
        revokeTokens: false,
      },
    });
    expect(await acts(server, kept.secret)).toBe(true);
  });
});

describe("a new password from a reset link", () => {
  /** The links a reset comes by: an administrator's, and the recovery command's. */
  const links: [string, (who: { id: string; email: string }) => Promise<string>][] = [
    [
      "an administrator's link",
      async (who) => (await admin.ok(userRoutes.passwordReset, { params: { id: who.id } })).url,
    ],
    [
      "the recovery command's link",
      async (who) => (await recoveryLink(server.services, who.email)).url,
    ],
  ];

  it.each(links)(
    "by %s revokes the person's tokens, unless they say not to, and records how many",
    async (_, link) => {
      const who = await someone();
      const first = await makeToken(who.client, []);
      const second = await makeToken(who.client, ["data:read"]);
      const tokenOf = (url: string) => url.split("#token=")[1] ?? "";
      const resets = async () =>
        (
          await server.services.db
            .select({ action: auditEvents.action, details: auditEvents.details })
            .from(auditEvents)
            .where(eq(auditEvents.entityId, who.id))
        ).filter(
          (event) => event.action === "user.reset-password" || event.action === "user.recover",
        );

      let token = tokenOf(await link(who));
      // The page offers it, saying how many: the link is the account, so its holder may know.
      expect(
        (await server.client().ok(authRoutes.inspectLink, { body: { token } })).liveTokens,
      ).toBe(2);
      // Sent as it always was, without the choice: they go.
      await server
        .client()
        .ok(authRoutes.completeLink, { body: { token, password: "a reset password" } });
      expect([await acts(server, first.secret), await acts(server, second.secret)]).toEqual([
        false,
        false,
      ]);
      expect((await resets()).map((event) => event.details)).toEqual([
        { tokensRevoked: 2, tokensLeft: 0 },
      ]);

      const signedIn = server.client();
      await signedIn.ok(authRoutes.signIn, {
        body: { email: who.email, password: "a reset password" },
      });
      const kept = await makeToken(signedIn, []);
      token = tokenOf(await link(who));
      expect(
        (await server.client().ok(authRoutes.inspectLink, { body: { token } })).liveTokens,
      ).toBe(1);
      await server.client().ok(authRoutes.completeLink, {
        body: { token, password: "another reset password", revokeTokens: false },
      });
      expect(await acts(server, kept.secret)).toBe(true);
      expect((await resets()).map((event) => event.details)).toEqual([
        { tokensRevoked: 2, tokensLeft: 0 },
        { tokensRevoked: 0, tokensLeft: 1 },
      ]);
    },
  );
});

describe("what the audit trail records of a person's tokens", () => {
  type Who = Awaited<ReturnType<typeof someone>>;
  const tokenOf = (url: string) => url.split("#token=")[1] ?? "";
  /** Each answer to a session someone took, the event it records, and how to give it. */
  const answers: [string, string, (who: Who, revokeTokens: boolean) => Promise<unknown>][] = [
    [
      "signing out everywhere",
      "user.sign-out-everywhere",
      (who, revokeTokens) =>
        who.client.ok(authRoutes.signOutEverywhere, { body: { revokeTokens } }),
    ],
    [
      "changing their password",
      "user.change-password",
      (who, revokeTokens) =>
        who.client.ok(meRoutes.changePassword, {
          body: {
            currentPassword: "a good password",
            newPassword: "a second good password",
            revokeTokens,
          },
        }),
    ],
    [
      "a new password from a reset link",
      "user.reset-password",
      async (who, revokeTokens) => {
        const { url } = await admin.ok(userRoutes.passwordReset, { params: { id: who.id } });
        return server.client().ok(authRoutes.completeLink, {
          body: { token: tokenOf(url), password: "a reset password", revokeTokens },
        });
      },
    ],
  ];
  // Tokens: none, or two that let an agent in and one expired, which neither count takes.
  const cases: [string, boolean, boolean, { tokensRevoked: number; tokensLeft: number }][] = [
    ["no tokens, revoking", false, true, { tokensRevoked: 0, tokensLeft: 0 }],
    ["no tokens, keeping", false, false, { tokensRevoked: 0, tokensLeft: 0 }],
    ["two tokens, revoking", true, true, { tokensRevoked: 2, tokensLeft: 0 }],
    ["two tokens, keeping", true, false, { tokensRevoked: 0, tokensLeft: 2 }],
  ];
  for (const [answer, action, give] of answers) {
    it.each(cases)(
      `${answer}, with %s: how many were revoked and how many were left`,
      async (_, tokens, revoke, expected) => {
        const who = await someone();
        if (tokens) {
          await makeToken(who.client, []);
          await makeToken(who.client, ["data:read"]);
          const expired = await makeToken(who.client, []);
          await server.services.db
            .update(accessTokens)
            .set({ expiresAt: new Date(server.services.clock.now().getTime() - 1000) })
            .where(eq(accessTokens.id, expired.id));
        }
        await give(who, revoke);
        const events = await server.services.db
          .select({ details: auditEvents.details })
          .from(auditEvents)
          .where(and(eq(auditEvents.action, action), eq(auditEvents.entityId, who.id)));
        expect(events.map((event) => event.details)).toEqual([expected]);
      },
    );
  }
});

/** Sessions a person already holds, begun one after another in the last minutes. */
async function begun(on: Pick<TestServer, "services">, userId: string, count: number) {
  await on.services.db.insert(sessions).values(
    Array.from({ length: count }, (_, at) => ({
      id: newId(),
      tokenHash: `begun-${at}`,
      userId,
      method: "password",
      createdAt: sql`${DB_NOW} - ${interval((count - at) * 1000)}`,
      lastSeenAt: DB_NOW,
      expiresAt: sql`${DB_NOW} + ${interval(60 * 60_000)}`,
    })),
  );
}

describe("the sessions one person holds", () => {
  it(`are at most ${MAX_SESSIONS_PER_PERSON}: a sign-in past them ends the oldest`, async () => {
    const { client: oldest, id, email } = await someone();
    const other = await someone();
    // Theirs from longer ago than the ones begun since.
    await elapse(server, 10 * 60_000);
    await begun(server, id, MAX_SESSIONS_PER_PERSON - 3);
    const signedIn: TestClient[] = [];
    for (let i = 0; i < 3; i++) {
      await elapse(server, 1000);
      const client = server.client();
      await client.ok(authRoutes.signIn, { body: { email, password: "a good password" } });
      signedIn.push(client);
    }
    expect((await oldest.call(meRoutes.get, {})).status).toBe(401);
    for (const client of [signedIn[0], signedIn.at(-1)]) await client?.ok(meRoutes.get, {});
    const held = await server.services.db
      .select({ id: sessions.id })
      .from(sessions)
      .where(eq(sessions.userId, id));
    expect(held).toHaveLength(MAX_SESSIONS_PER_PERSON);
    const said = await server.services.db
      .select({ details: auditEvents.details })
      .from(auditEvents)
      .where(and(eq(auditEvents.action, "session.oldest-ended"), eq(auditEvents.entityId, id)));
    expect(said).toEqual([{ details: { ended: 1 } }]);
    // Another person's are their own.
    await other.client.ok(meRoutes.get, {});
  });
});

describe.skipIf(!hasPostgres)(ON_REAL_SESSIONS, () => {
  it(`hold one person to ${MAX_SESSIONS_PER_PERSON} sessions when they sign in on two servers at once`, async () => {
    const database = await freshDatabase();
    try {
      const a = await createTestServer({ database: await database.open({ poolSize: 6 }) });
      const b = await createTestServer({ database: await database.open({ poolSize: 6 }) });
      try {
        const first = await a.setupAdmin();
        const { user } = await first.me();
        await begun(a, user.id, MAX_SESSIONS_PER_PERSON - 5);
        // Five on each server: the server hashes only so many passwords at once.
        await Promise.all(
          Array.from({ length: 10 }, (_, i) =>
            (i % 2 === 0 ? a : b).client().ok(authRoutes.signIn, {
              body: { email: "admin@example.com", password: "correct horse" },
            }),
          ),
        );
        const held = await a.services.db
          .select({ id: sessions.id })
          .from(sessions)
          .where(eq(sessions.userId, user.id));
        expect(held).toHaveLength(MAX_SESSIONS_PER_PERSON);
      } finally {
        await a.stop();
        await b.stop();
      }
    } finally {
      await database.drop();
    }
  });
});
