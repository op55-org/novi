import { authRoutes, meRoutes, userRoutes } from "@novi/core";
import { and, eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { auditEvents, rateLimits, users } from "../src/db/schema.ts";
import { ensureSetupLink } from "../src/identity/accounts.ts";
import { PASSWORD_CHANGE_PER_ACCOUNT } from "../src/identity/rate-limit.ts";
import { countSessions } from "../src/identity/sessions.ts";
import { createPasswordHasher, type PasswordHasher } from "../src/platform/passwords.ts";
import { hashToken } from "../src/platform/tokens.ts";
import { createTestServer, type TestClient, type TestServer } from "./support/server.ts";

/**
 * Sign-in and passwords under concurrency: a check of a password is acted on
 * only if that password is still the person's, under their row's lock;
 * attempts are counted before hashing; setting a password ends every other
 * link; setup checks its link before hashing.
 */

type Step = "verify" | "hash";

/** A hasher whose steps can be held at the point of a race, and counted. */
function controllableHasher(base: PasswordHasher) {
  const calls = { hash: 0, verify: 0, burn: 0 };
  const waiting: { step: Step; reached: () => void; released: Promise<void> }[] = [];
  const pass = async (step: Step) => {
    const index = waiting.findIndex((entry) => entry.step === step);
    if (index < 0) return;
    const [entry] = waiting.splice(index, 1);
    entry?.reached();
    await entry?.released;
  };
  const hasher: PasswordHasher = {
    async hash(password) {
      calls.hash++;
      await pass("hash");
      return base.hash(password);
    },
    async verify(password, stored) {
      calls.verify++;
      const result = await base.verify(password, stored);
      // Held after checking, before the caller acts on it: the point of the race.
      await pass("verify");
      return result;
    },
    async burn(password) {
      calls.burn++;
      return base.burn(password);
    },
  };
  return {
    hasher,
    calls,
    /** Holds the next call of `step` until released. */
    hold(step: Step) {
      let release!: () => void;
      let reached!: () => void;
      const released = new Promise<void>((resolve) => {
        release = resolve;
      });
      const reachedPromise = new Promise<void>((resolve) => {
        reached = resolve;
      });
      waiting.push({ step, reached, released });
      return { reached: reachedPromise, release };
    },
  };
}

const CHEAP = { ln: 4, r: 8, p: 1 };
const control = controllableHasher(createPasswordHasher({ cost: CHEAP }));
let server: TestServer;
let admin: TestClient;
let people = 0;

beforeAll(async () => {
  server = await createTestServer({ passwords: control.hasher });
  admin = await server.setupAdmin();
});
afterAll(() => server.stop());

/** A new person with the password "a good password", and their id. */
async function person(): Promise<{ email: string; id: string; client: TestClient }> {
  const email = `person-${++people}@example.com`;
  const client = await server.addUser(admin, { email, name: `Person ${people}` });
  return { email, id: (await client.me()).user.id, client };
}

const tokenOf = (url: string) => url.split("#token=")[1] ?? "";

async function resetLink(id: string): Promise<string> {
  return tokenOf((await admin.ok(userRoutes.passwordReset, { params: { id } })).url);
}

const signIn = (email: string, password: string, ip?: string) =>
  server.client(ip ? { ip } : {}).call(authRoutes.signIn, { body: { email, password } });

describe("a password reset in the middle of", () => {
  it("a sign-in: the sign-in that checked the old password starts no session", async () => {
    const { email, id } = await person();
    const token = await resetLink(id);
    const held = control.hold("verify");
    const signing = signIn(email, "a good password");
    await held.reached;
    await server
      .client()
      .ok(authRoutes.completeLink, { body: { token, password: "a newer password" } });
    held.release();
    expect((await signing).status).toBe(401);
    // Only the session the reset started.
    expect(await countSessions(server.services.db, id)).toBe(1);
    expect((await signIn(email, "a good password")).status).toBe(401);
    expect((await signIn(email, "a newer password")).status).toBe(200);
  });

  it("a rehash: the old password is not written back", async () => {
    const { email, id } = await person();
    // A hash made with other parameters, which signing in replaces.
    const older = await createPasswordHasher({ cost: { ...CHEAP, ln: 5 } }).hash("an old password");
    await server.services.db.update(users).set({ passwordHash: older }).where(eq(users.id, id));
    const token = await resetLink(id);
    const held = control.hold("hash");
    const signing = signIn(email, "an old password");
    await held.reached;
    await server
      .client()
      .ok(authRoutes.completeLink, { body: { token, password: "a newer password" } });
    held.release();
    expect((await signing).status).toBe(401);
    expect((await signIn(email, "an old password")).status).toBe(401);
    expect((await signIn(email, "a newer password")).status).toBe(200);
  });

  it("a password change: the change that checked the old password is refused", async () => {
    const { email, id, client } = await person();
    const token = await resetLink(id);
    const held = control.hold("verify");
    const changing = client.call(meRoutes.changePassword, {
      body: { currentPassword: "a good password", newPassword: "a changed password" },
    });
    await held.reached;
    await server
      .client()
      .ok(authRoutes.completeLink, { body: { token, password: "a reset password" } });
    held.release();
    const answer = await changing;
    expect(answer).toMatchObject({ status: 409, body: { error: { code: "conflict" } } });
    expect((await signIn(email, "a changed password")).status).toBe(401);
    expect((await signIn(email, "a reset password")).status).toBe(200);
  });
});

describe("sign-in limits", () => {
  // An account from one address: 10 failures. An account from anywhere: 100. An address: 50.

  it("count attempts at one account from one address made at once, before any password is hashed", async () => {
    const { email } = await person();
    const before = control.calls.verify;
    const answers = await Promise.all(
      Array.from({ length: 25 }, () => signIn(email, "wrong password", "198.51.100.1")),
    );
    expect(control.calls.verify - before).toBeLessThanOrEqual(10);
    expect(answers.filter((answer) => answer.status === 401)).toHaveLength(10);
    expect(answers.filter((answer) => answer.status === 429)).toHaveLength(15);
  });

  it("let ten guesses from elsewhere never keep the owner out", async () => {
    const { email } = await person();
    for (let i = 0; i < 10; i++) {
      expect((await signIn(email, `guess-${i}`, "192.0.2.66")).status).toBe(401);
    }
    // Refused attempts are not counted, so they do not keep the limit full.
    for (let i = 0; i < 20; i++) {
      expect((await signIn(email, `more-${i}`, "192.0.2.66")).status).toBe(429);
    }
    expect((await signIn(email, "a good password", "203.0.113.200")).status).toBe(200);
  });

  it("end their windows on the database's clock, whatever a server's own clock says", async () => {
    const { email } = await person();
    for (let i = 0; i < 10; i++) {
      expect((await signIn(email, `guess-${i}`, "192.0.2.67")).status).toBe(401);
    }
    // This server's clock jumps past the window; the database's has not moved.
    server.clock.advance(16 * 60_000);
    const refused = await signIn(email, "a good password", "192.0.2.67");
    expect(refused.status).toBe(429);
    // And when it ends is the database's: the window began moments ago there.
    const left = (refused.body as { error: { details: { retryAfterSeconds: number } } }).error
      .details.retryAfterSeconds;
    expect(left).toBeGreaterThan(14 * 60);
    await server.services.db.execute(
      sql`update rate_limits set window_start = window_start - interval '15 minutes'`,
    );
    expect((await signIn(email, "a good password", "192.0.2.67")).status).toBe(200);
  });

  it("hold an account to a ceiling of 100 failures from anywhere, counted at once, and audit its tripping once", async () => {
    const { email, id } = await person();
    // Ten at a time, from 130 addresses: the server hashes only so many passwords at once.
    const answers: { status: number }[] = [];
    for (let batch = 0; batch < 13; batch++) {
      answers.push(
        ...(await Promise.all(
          Array.from({ length: 10 }, (_, i) => signIn(email, "wrong", `198.51.${batch}.${i}`)),
        )),
      );
    }
    expect(answers.filter((answer) => answer.status === 401)).toHaveLength(100);
    expect(answers.filter((answer) => answer.status === 429)).toHaveLength(30);
    // The owner waits too: the ceiling is what makes guessing from many addresses hopeless.
    expect((await signIn(email, "a good password", "203.0.113.201")).status).toBe(429);
    const events = await server.services.db
      .select()
      .from(auditEvents)
      .where(and(eq(auditEvents.action, "user.sign-in-limited"), eq(auditEvents.entityId, id)));
    expect(events).toHaveLength(1);
    expect(events[0]?.ipAddress).toMatch(/^198\.51\./);
    expect(events[0]?.details).toMatchObject({ address: events[0]?.ipAddress });
  }, 120_000);

  it("let a success give back its own attempt, never the failures of others", async () => {
    const { email } = await person();
    const ip = "192.0.2.40";
    for (let i = 0; i < 9; i++) expect((await signIn(email, "wrong", ip)).status).toBe(401);
    expect((await signIn(email, "a good password", ip)).status).toBe(200);
    expect((await signIn(email, "wrong", ip)).status).toBe(401);
    // Ten failures from this address in the window: the right password waits here too.
    expect((await signIn(email, "a good password", ip)).status).toBe(429);
    expect((await signIn(email, "a good password", "192.0.2.41")).status).toBe(200);
  });

  it("count an IPv6 address as its /64", async () => {
    const { email } = await person();
    for (let i = 0; i < 10; i++) {
      expect((await signIn(email, "wrong", `2001:db8:7:7:${i}::1`)).status).toBe(401);
    }
    expect((await signIn(email, "a good password", "2001:db8:7:7:ffff::9")).status).toBe(429);
    expect((await signIn(email, "a good password", "2001:db8:7:8::1")).status).toBe(200);
  });

  it("hold changing a password to ten wrong current passwords, and count none refused", async () => {
    const { client } = await person();
    const statuses: number[] = [];
    for (let i = 0; i < 15; i++) {
      const answer = await client.call(meRoutes.changePassword, {
        body: { currentPassword: `guess-${i}`, newPassword: "another good password" },
      });
      statuses.push(answer.status);
    }
    expect(statuses.slice(0, 10).every((status) => status === 403)).toBe(true);
    expect(statuses.slice(10).every((status) => status === 429)).toBe(true);
    // The five refused are counted nowhere: the count is the ten that were checked.
    const { id } = (await client.me()).user;
    const [counted] = await server.services.db
      .select({ count: rateLimits.count })
      .from(rateLimits)
      .where(eq(rateLimits.key, `${PASSWORD_CHANGE_PER_ACCOUNT.name}:${hashToken(id)}`));
    expect(counted?.count).toBe(10);
  });
});

describe("setting a password", () => {
  it("ends every other invitation and reset link of that person", async () => {
    // Accepting an invitation ends a reset link made meanwhile.
    const invited = await admin.ok(userRoutes.create, {
      body: { email: "iris@example.com", name: "Iris" },
    });
    const reset = await resetLink(invited.user.id);
    const iris = server.client();
    await iris.ok(authRoutes.completeLink, {
      body: { token: tokenOf(invited.invitation?.url ?? ""), password: "irises bloom" },
    });
    await iris.fails(authRoutes.inspectLink, { body: { token: reset } }, "not-found");

    // Changing a password ends a reset link.
    const another = await resetLink(invited.user.id);
    await iris.ok(meRoutes.changePassword, {
      body: { currentPassword: "irises bloom", newPassword: "irises fade" },
    });
    await iris.fails(authRoutes.inspectLink, { body: { token: another } }, "not-found");

    // Using a reset link ends the invitation.
    const jo = await admin.ok(userRoutes.create, { body: { email: "jo@example.com", name: "Jo" } });
    const joReset = await resetLink(jo.user.id);
    await server.client().ok(authRoutes.completeLink, {
      body: { token: joReset, password: "jo's own password" },
    });
    await server
      .client()
      .fails(
        authRoutes.inspectLink,
        { body: { token: tokenOf(jo.invitation?.url ?? "") } },
        "not-found",
      );
  });
});

describe("setup", () => {
  it("checks its link before hashing a password, and limits attempts by address", async () => {
    const control = controllableHasher(createPasswordHasher({ cost: CHEAP }));
    const fresh = await createTestServer({ passwords: control.hasher });
    try {
      const link = await ensureSetupLink(fresh.services);
      const token = tokenOf(link ?? "");
      const stranger = fresh.client({ ip: "203.0.113.66" });
      const body = { email: "who@example.com", name: "Who", password: "a long password" };
      for (let i = 0; i < 20; i++) {
        await stranger.fails(
          authRoutes.setup,
          { body: { ...body, token: `wrong-token-${String(i).padStart(10, "0")}` } },
          "not-found",
        );
      }
      expect(control.calls.hash).toBe(0);
      await stranger.fails(authRoutes.setup, { body: { ...body, token } }, "rate-limited");
      expect(control.calls.hash).toBe(0);
      await fresh.client().ok(authRoutes.setup, { body: { ...body, token } });
      expect(control.calls.hash).toBe(1);
    } finally {
      await fresh.stop();
    }
  });
});
