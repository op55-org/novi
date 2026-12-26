import {
  ADMIN_GROUP_ID,
  authRoutes,
  DEFAULT_ADMISSION,
  EVERYONE_GROUP_ID,
  groupRoutes,
  healthRoutes,
  meRoutes,
  newId,
  userRoutes,
} from "@novi/core";
import { desc, eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { memberships, sessions, signInProviders, userTokens } from "../src/db/schema.ts";
import { ensureSetupLink, recoveryLink } from "../src/identity/accounts.ts";
import { countSessions } from "../src/identity/sessions.ts";
import {
  changePerson,
  createTestServer,
  makeGroup,
  type TestClient,
  type TestServer,
} from "./support/server.ts";
import { elapse } from "./support/time.ts";

const DAY = 24 * 60 * 60 * 1000;

/** A sign-in provider's row, as an administrator would configure one. */
function providerRow(name: string) {
  const now = new Date("2026-03-02T09:00:00Z");
  return {
    id: newId(),
    type: "oidc",
    name,
    slug: name.toLowerCase().replace(/[^a-z]+/g, "-"),
    enabled: true,
    settings: {},
    admission: { version: 1 as const, rules: DEFAULT_ADMISSION },
    groupMappings: { version: 1 as const, mappings: [] },
    attributeMappings: { version: 1 as const, mappings: [] },
    createdAt: now,
    updatedAt: now,
  };
}

async function addProvider(name: string): Promise<string> {
  const [row] = await server.services.db
    .insert(signInProviders)
    .values(providerRow(name))
    .returning({ id: signInProviders.id });
  if (!row) throw new Error("No provider.");
  return row.id;
}

let server: TestServer;
let admin: TestClient;

beforeAll(async () => {
  server = await createTestServer();
});
afterAll(() => server.stop());

describe("health", () => {
  it("is live and ready once migrated", async () => {
    const client = server.client();
    expect(await client.ok(healthRoutes.live, {})).toEqual({ status: "live" });
    expect(await client.ok(healthRoutes.ready, {})).toEqual({ status: "ready" });
  });
});

describe("setup", () => {
  it("is required before anyone exists", async () => {
    const status = await server.client().ok(authRoutes.status, {});
    expect(status).toMatchObject({ setupRequired: true, signedIn: false });
    expect(status.methods).toEqual([
      { id: "password", name: "Email and password", shape: "credentials" },
    ]);
  });

  it("refuses a wrong token", async () => {
    await ensureSetupLink(server.services);
    await server.client().fails(
      authRoutes.setup,
      {
        body: {
          token: "x".repeat(43),
          email: "mallory@example.com",
          name: "Mallory",
          password: "long enough",
        },
      },
      "not-found",
    );
  });

  it("lets exactly one of two concurrent attempts create the first administrator", async () => {
    const link = await ensureSetupLink(server.services);
    const token = link!.split("#token=")[1]!;
    const attempt = (email: string) =>
      server.client().call(authRoutes.setup, {
        body: { token, email, name: "First", password: "correct horse" },
      });
    const results = await Promise.all([attempt("one@example.com"), attempt("two@example.com")]);
    expect(results.map((result) => result.status).sort()).toEqual([200, 409]);
  });

  it("is closed afterwards, and makes no new link", async () => {
    expect(await ensureSetupLink(server.services)).toBeNull();
    const status = await server.client().ok(authRoutes.status, {});
    expect(status.setupRequired).toBe(false);
    await server.client().fails(
      authRoutes.setup,
      {
        body: {
          token: "y".repeat(43),
          email: "late@example.com",
          name: "Late",
          password: "long enough",
        },
      },
      "conflict",
    );
  });
});

describe("sign-in and sessions", () => {
  let first: string;

  beforeAll(async () => {
    const users = await server.services.db.query.users.findMany();
    first = users[0]!.email;
    admin = server.client();
    await admin.ok(authRoutes.signIn, { body: { email: first, password: "correct horse" } });
  });

  it("sets an HttpOnly, SameSite=Lax, host-only session cookie", async () => {
    const client = server.client();
    const result = await client.call(authRoutes.signIn, {
      body: { email: first.toUpperCase(), password: "correct horse" },
    });
    expect(result.status).toBe(200);
    const cookie = result.headers.get("set-cookie")!;
    expect(cookie).toMatch(/^novi_session=[A-Za-z0-9_-]{43};/);
    expect(cookie).toMatch(/HttpOnly/);
    expect(cookie).toMatch(/SameSite=Lax/);
    expect(cookie).toMatch(/Path=\//);
    expect(cookie).not.toMatch(/Domain=/i);
    expect(cookie).not.toMatch(/Secure/);
    const me = await client.me();
    expect(me.isAdmin).toBe(true);
    expect(me.groups.map((group) => group.id)).toEqual([EVERYONE_GROUP_ID, ADMIN_GROUP_ID]);
  });

  it("gives a new token at each sign-in", async () => {
    const client = server.client();
    await client.ok(authRoutes.signIn, { body: { email: first, password: "correct horse" } });
    const one = client.cookie;
    await client.ok(authRoutes.signIn, { body: { email: first, password: "correct horse" } });
    expect(client.cookie).not.toBe(one);
  });

  it("refuses a wrong password without saying which part was wrong", async () => {
    const error = await server
      .client()
      .fails(authRoutes.signIn, { body: { email: first, password: "wrong" } }, "unauthenticated");
    expect(error.message).toMatch(/email and password/);
    await server
      .client()
      .fails(
        authRoutes.signIn,
        { body: { email: "nobody@example.com", password: "wrong" } },
        "unauthenticated",
      );
  });

  it("names who is signed in with the sign-in state, and nobody without their session", async () => {
    const client = server.client();
    await client.ok(authRoutes.signIn, { body: { email: first, password: "correct horse" } });
    const status = await client.ok(authRoutes.status, {});
    expect(status).toMatchObject({ setupRequired: false, signedIn: true });
    expect(status.me).toEqual(await client.ok(meRoutes.get, {}));

    const forged = server.client();
    forged.cookie = "novi_session=AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";
    for (const other of [server.client(), forged]) {
      const answer = await other.ok(authRoutes.status, {});
      expect(answer.signedIn).toBe(false);
      expect("me" in answer).toBe(false);
    }
    // Signed out, and with the cookie of the session that ended still sent.
    const ended = client.cookie;
    await client.ok(authRoutes.signOut, {});
    for (const cookie of [null, ended]) {
      client.cookie = cookie;
      const answer = await client.ok(authRoutes.status, {});
      expect(answer.signedIn).toBe(false);
      expect("me" in answer).toBe(false);
    }
  });

  it("needs a session for user routes", async () => {
    await server.client().fails(meRoutes.get, {}, "unauthenticated");
    const forged = server.client();
    forged.cookie = "novi_session=AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";
    await forged.fails(meRoutes.get, {}, "unauthenticated");
  });

  it("ends a session after its idle lifetime", async () => {
    const client = server.client();
    await client.ok(authRoutes.signIn, { body: { email: first, password: "correct horse" } });
    await elapse(server, 6 * DAY);
    await client.ok(meRoutes.get, {});
    await elapse(server, 6 * DAY);
    await client.ok(meRoutes.get, {});
    await elapse(server, 7 * DAY + 1000);
    await client.fails(meRoutes.get, {}, "unauthenticated");
  });

  it("times sessions and links on the database's clock, whatever a server's own clock says", async () => {
    // The tests before let the administrator's session go idle.
    await admin.ok(authRoutes.signIn, { body: { email: first, password: "correct horse" } });
    const client = server.client();
    await client.ok(authRoutes.signIn, { body: { email: first, password: "correct horse" } });
    const invited = await admin.ok(userRoutes.create, {
      body: { email: "skew@example.com", name: "Skew" },
    });
    const token = invited.invitation?.url.split("#token=")[1] ?? "";
    // This server's clock runs a month fast: nothing timed on the database's ends early.
    server.clock.advance(31 * DAY);
    const me = await client.ok(meRoutes.get, {});
    await server.client().ok(authRoutes.inspectLink, { body: { token } });
    // Nor does a session begun now last longer: thirty days from the database's now.
    const later = server.client();
    await later.ok(authRoutes.signIn, { body: { email: first, password: "correct horse" } });
    const [newest] = await server.services.db
      .select({ at: sessions.createdAt })
      .from(sessions)
      .orderBy(desc(sessions.createdAt))
      .limit(1);
    const expires = Date.parse((await later.ok(meRoutes.get, {})).sessionExpiresAt);
    expect(expires - (newest?.at.getTime() ?? 0)).toBe(30 * DAY);
    // Their time comes on the database's clock.
    await elapse(server, 7 * DAY + 1000);
    expect((await client.call(meRoutes.get, {})).status).toBe(401);
    expect((await server.client().call(authRoutes.inspectLink, { body: { token } })).status).toBe(
      404,
    );
    expect(me.user.id).toBeTruthy();
  });

  it("ends a session after its absolute lifetime, however active", async () => {
    const client = server.client();
    await client.ok(authRoutes.signIn, { body: { email: first, password: "correct horse" } });
    for (let day = 0; day < 29; day++) {
      await elapse(server, DAY);
      await client.ok(meRoutes.get, {});
    }
    await elapse(server, DAY + 1000);
    await client.fails(meRoutes.get, {}, "unauthenticated");
    await admin.ok(authRoutes.signIn, { body: { email: first, password: "correct horse" } });
  });

  it("signs out one session, or all of them", async () => {
    const one = server.client();
    const two = server.client();
    await one.ok(authRoutes.signIn, { body: { email: first, password: "correct horse" } });
    await two.ok(authRoutes.signIn, { body: { email: first, password: "correct horse" } });
    await one.ok(authRoutes.signOut, {});
    expect(one.cookie).toBeNull();
    await two.ok(meRoutes.get, {});
    await two.ok(authRoutes.signOutEverywhere, {});
    await admin.fails(meRoutes.get, {}, "unauthenticated");
    await admin.ok(authRoutes.signIn, { body: { email: first, password: "correct horse" } });
  });

  it("limits failed sign-ins per account from an address, even with the right password after", async () => {
    const victim = await server.addUser(admin, { email: "victim@example.com", name: "Victim" });
    expect((await victim.me()).user.email).toBe("victim@example.com");
    for (let i = 0; i < 10; i++) {
      await server
        .client({ ip: "198.51.100.9" })
        .fails(
          authRoutes.signIn,
          { body: { email: "victim@example.com", password: "nope" } },
          "unauthenticated",
        );
    }
    const error = await server
      .client({ ip: "198.51.100.9" })
      .fails(
        authRoutes.signIn,
        { body: { email: "victim@example.com", password: "a good password" } },
        "rate-limited",
      );
    expect(error.details?.retryAfterSeconds).toBeGreaterThan(0);
    // Another address is not held back by them.
    await server.client({ ip: "198.51.100.10" }).ok(authRoutes.signIn, {
      body: { email: "victim@example.com", password: "a good password" },
    });
    // Its windows are on the database's clock: they end there.
    await server.services.db.execute(
      sql`update rate_limits set window_start = window_start - interval '16 minutes'`,
    );
    await server.client({ ip: "198.51.100.9" }).ok(authRoutes.signIn, {
      body: { email: "victim@example.com", password: "a good password" },
    });
  });

  it("limits failed sign-ins per address, and ignores forwarding headers from untrusted peers", async () => {
    const attacker = server.client({ ip: "192.0.2.66" });
    for (let i = 0; i < 50; i++) {
      await attacker.call(
        authRoutes.signIn,
        { body: { email: `guess${i}@example.com`, password: "nope" } },
        { headers: { "x-forwarded-for": `10.9.${i}.1` } },
      );
    }
    await attacker.fails(
      authRoutes.signIn,
      { body: { email: first, password: "correct horse" } },
      "rate-limited",
      { headers: { "x-forwarded-for": "10.200.0.1" } },
    );
    await server.client({ ip: "192.0.2.67" }).ok(authRoutes.signIn, {
      body: { email: first, password: "correct horse" },
    });
  });
});

describe("cross-site requests", () => {
  const signIn = { body: { email: "admin@example.com", password: "x" } };

  it("refuses a missing, null, or foreign Origin, sign-in included", async () => {
    const client = server.client();
    await client.fails(authRoutes.signIn, signIn, "forbidden", { origin: null });
    await client.fails(authRoutes.signIn, signIn, "forbidden", { origin: "null" });
    await client.fails(authRoutes.signIn, signIn, "forbidden", { origin: "https://evil.example" });
    await client.fails(authRoutes.signIn, signIn, "forbidden", { origin: "http://novi.test:8080" });
    await client.fails(authRoutes.signOut, {}, "forbidden", { origin: null });
  });

  it("refuses a request without X-Novi-Request", async () => {
    await admin.fails(groupRoutes.create, { body: { name: "Sneaky" } }, "forbidden", {
      withoutRequestHeader: true,
    });
  });

  it("does not answer CORS preflights", async () => {
    const response = await server.app.request("/api/v1/groups", {
      method: "OPTIONS",
      headers: { origin: "https://evil.example", "access-control-request-method": "POST" },
    });
    expect(response.headers.get("access-control-allow-origin")).toBeNull();
  });
});

describe("security headers", () => {
  it("sends a content security policy without inline scripts or styles", async () => {
    const result = await server.client().call(healthRoutes.live, {});
    const csp = result.headers.get("content-security-policy")!;
    expect(csp).toContain("script-src 'self'");
    expect(csp).toContain("style-src-attr 'none'");
    expect(csp).not.toContain("unsafe-");
    // Images alone may come from a blob: address the page made (a chart's picture); nothing from data:.
    const directives = new Map(
      csp.split("; ").map((part) => {
        const [name = "", ...sources] = part.split(" ");
        return [name, sources.join(" ")] as const;
      }),
    );
    expect(directives.get("img-src")).toBe("'self' blob:");
    for (const [name, sources] of directives) {
      if (name !== "img-src") expect(sources, name).not.toMatch(/blob:/);
    }
    expect(csp).not.toMatch(/data:/);
    expect(result.headers.get("x-content-type-options")).toBe("nosniff");
    expect(result.headers.get("x-request-id")).toMatch(/^[0-9a-f-]{36}$/);
    expect(result.headers.get("cache-control")).toBe("no-store");
  });

  it("answers unknown API routes with a not-found error body", async () => {
    const response = await server.app.request("/api/v1/nothing-here");
    expect(response.status).toBe(404);
    expect(await response.json()).toMatchObject({ error: { code: "not-found" } });
  });
});

describe("people", () => {
  let member: TestClient;
  let memberId: string;

  beforeAll(async () => {
    member = await server.addUser(admin, { email: "mia@example.com", name: "Mia Member" });
    memberId = (await member.me()).user.id;
  });

  it("invites with a one-time link that can be inspected, then used once", async () => {
    const created = await admin.ok(userRoutes.create, {
      body: { email: "Ivy@Example.com", name: "Ivy" },
    });
    expect(created.user).toMatchObject({
      email: "ivy@example.com",
      hasPassword: false,
      active: true,
    });
    expect(created.invitation?.url).toMatch(/^http:\/\/novi\.test\/auth\/invitation#token=/);
    const token = created.invitation?.url.split("#token=")[1] ?? "";
    const info = await server.client().ok(authRoutes.inspectLink, { body: { token } });
    expect(info).toMatchObject({ kind: "invitation", email: "ivy@example.com", name: "Ivy" });
    const ivy = server.client();
    const me = await ivy.ok(authRoutes.completeLink, {
      body: { token, password: "ivy's password" },
    });
    expect(me.user.email).toBe("ivy@example.com");
    await server
      .client()
      .fails(authRoutes.completeLink, { body: { token, password: "another one" } }, "not-found");
  });

  it("refuses a second person with the same email, ignoring case", async () => {
    await admin.fails(
      userRoutes.create,
      { body: { email: "MIA@example.com", name: "Other Mia" } },
      "conflict",
    );
  });

  it("keeps administration to administrators", async () => {
    await member.fails(userRoutes.list, {}, "forbidden");
    await member.fails(
      userRoutes.create,
      { body: { email: "x@example.com", name: "X" } },
      "forbidden",
    );
    await member.fails(groupRoutes.list, {}, "forbidden");
    await member.fails(
      userRoutes.update,
      { params: { id: memberId }, body: { revision: 1, attributes: { region: "EMEA" } } },
      "forbidden",
    );
    await server.client().fails(userRoutes.list, {}, "unauthenticated");
  });

  it("lets administrators set attributes, which people cannot set themselves", async () => {
    const updated = await changePerson(admin, memberId, {
      attributes: { region: "EMEA", accounts: [1, 2] },
    });
    expect(updated.attributes).toEqual({ region: "EMEA", accounts: [1, 2] });
    expect((await member.me()).user.attributes).toEqual({ region: "EMEA", accounts: [1, 2] });
    await member.fails(
      meRoutes.update,
      // @ts-expect-error: the contract has no attributes, and the server refuses unknown keys.
      { body: { name: "Mia", attributes: { region: "ALL" } } },
      "invalid-request",
    );
  });

  it("ends a person's sessions and refuses sign-in when deactivated, and lets them back when reactivated", async () => {
    const user = await server.addUser(admin, { email: "dee@example.com", name: "Dee" });
    const id = (await user.me()).user.id;
    await changePerson(admin, id, { active: false });
    await user.fails(meRoutes.get, {}, "unauthenticated");
    expect(await countSessions(server.services.db, id)).toBe(0);
    await server
      .client()
      .fails(
        authRoutes.signIn,
        { body: { email: "dee@example.com", password: "a good password" } },
        "unauthenticated",
      );
    await changePerson(admin, id, { active: true });
    await server
      .client()
      .ok(authRoutes.signIn, { body: { email: "dee@example.com", password: "a good password" } });
  });

  it("makes a password reset link that ends other sessions", async () => {
    const before = server.client();
    await before.ok(authRoutes.signIn, {
      body: { email: "mia@example.com", password: "a good password" },
    });
    const link = await admin.ok(userRoutes.passwordReset, { params: { id: memberId } });
    expect(link.url).toMatch(/\/auth\/reset-password#token=/);
    const token = link.url.split("#token=")[1]!;
    const after = server.client();
    await after.ok(authRoutes.completeLink, { body: { token, password: "a newer password" } });
    await before.fails(meRoutes.get, {}, "unauthenticated");
    await member.fails(meRoutes.get, {}, "unauthenticated");
    member = after;
  });

  it("changes one's own password, ending every other session", async () => {
    const other = server.client();
    await other.ok(authRoutes.signIn, {
      body: { email: "mia@example.com", password: "a newer password" },
    });
    await member.fails(
      meRoutes.changePassword,
      { body: { currentPassword: "wrong", newPassword: "the newest password" } },
      "forbidden",
    );
    await member.ok(meRoutes.changePassword, {
      body: { currentPassword: "a newer password", newPassword: "the newest password" },
    });
    await member.ok(meRoutes.get, {});
    await other.fails(meRoutes.get, {}, "unauthenticated");
  });

  it("refuses passwords that are too short or too long", async () => {
    await member.fails(
      meRoutes.changePassword,
      { body: { currentPassword: "the newest password", newPassword: "short" } },
      "invalid-request",
    );
    await member.fails(
      meRoutes.changePassword,
      { body: { currentPassword: "the newest password", newPassword: "x".repeat(257) } },
      "invalid-request",
    );
  });

  it("makes a recovery link from the command line", async () => {
    const link = await recoveryLink(server.services, (await admin.me()).user.email);
    expect(link.url).toMatch(/\/auth\/reset-password#token=/);
    // An hour from when the database made it, on its clock.
    const [made] = await server.services.db
      .select({ at: userTokens.createdAt })
      .from(userTokens)
      .where(eq(userTokens.kind, "recovery"));
    expect(link.expiresAt.getTime() - (made?.at.getTime() ?? 0)).toBe(60 * 60 * 1000);
  });
});

describe("groups", () => {
  it("makes, renames, and deletes groups, with names unique ignoring case", async () => {
    const id = await makeGroup(admin, "Sales");
    await admin.fails(groupRoutes.create, { body: { name: "sales" } }, "conflict");
    const renamed = await admin.ok(groupRoutes.update, {
      params: { id },
      body: { revision: 1, name: "Sales EMEA", description: "The sales team in Europe" },
    });
    expect(renamed).toMatchObject({
      name: "Sales EMEA",
      kind: "custom",
      canDelete: true,
      revision: 2,
    });
    await admin.ok(groupRoutes.delete, { params: { id } });
    await admin.fails(groupRoutes.delete, { params: { id } }, "not-found");
  });

  it("keeps the built-in groups", async () => {
    for (const id of [EVERYONE_GROUP_ID, ADMIN_GROUP_ID]) {
      await admin.fails(groupRoutes.delete, { params: { id } }, "forbidden");
      await admin.fails(
        groupRoutes.update,
        { params: { id }, body: { revision: 1, name: "Renamed" } },
        "forbidden",
      );
    }
    const list = await admin.ok(groupRoutes.list, {});
    expect(list.groups.slice(0, 2).map((group) => group.kind)).toEqual([
      "everyone",
      "administrators",
    ]);
  });

  it("refuses a change made from a revision someone else's change has passed", async () => {
    const id = await makeGroup(admin, "Support");
    // Two changes started from revision 1: the first is made.
    await admin.ok(groupRoutes.update, { params: { id }, body: { revision: 1, name: "Help" } });
    const refused = await admin.call(groupRoutes.update, {
      params: { id },
      body: { revision: 1, name: "Service" },
    });
    expect(refused.status).toBe(409);
    expect(refused.body).toMatchObject({
      error: {
        code: "conflict",
        message:
          "Someone changed Help while you were editing. Reload it and make your changes again.",
      },
    });
    const [kept] = (await admin.ok(groupRoutes.list, {})).groups.filter((each) => each.id === id);
    expect(kept).toMatchObject({ name: "Help", revision: 2 });
    // From the revision read again, the change is made.
    await admin.ok(groupRoutes.update, { params: { id }, body: { revision: 2, name: "Service" } });
  });

  it("manages members, but not Everyone's", async () => {
    const id = await makeGroup(admin, "Analysts");
    const user = await server.addUser(admin, { email: "ana@example.com", name: "Ana" });
    const userId = (await user.me()).user.id;
    await admin.ok(groupRoutes.addMember, { params: { id, userId } });
    await admin.ok(groupRoutes.addMember, { params: { id, userId } });
    const members = await admin.ok(groupRoutes.members, { params: { id } });
    expect(members.members).toHaveLength(1);
    expect(members.members[0]).toMatchObject({
      origins: [{ kind: "manual" }],
      addedBy: { name: "First" },
    });
    expect((await user.me()).groups.map((group) => group.name)).toContain("Analysts");
    await admin.ok(groupRoutes.removeMember, { params: { id, userId } });
    await admin.fails(
      groupRoutes.addMember,
      { params: { id: EVERYONE_GROUP_ID, userId } },
      "invalid-request",
    );
    await admin.fails(
      groupRoutes.removeMember,
      { params: { id: EVERYONE_GROUP_ID, userId } },
      "invalid-request",
    );
  });

  it("keeps each origin of a membership apart: removing an administrator's leaves a provider's", async () => {
    const id = await makeGroup(admin, "Finance");
    const user = await server.addUser(admin, { email: "fin@example.com", name: "Fin" });
    const userId = (await user.me()).user.id;
    const providerId = await addProvider("Company sign-in");
    await admin.ok(groupRoutes.addMember, { params: { id, userId } });
    await server.services.db.insert(memberships).values({
      groupId: id,
      userId,
      origin: providerId,
      providerId,
      createdAt: server.clock.now(),
    });

    const both = await admin.ok(userRoutes.get, { params: { id: userId } });
    expect(both.groups.find((group) => group.id === id)?.origins).toEqual([
      { kind: "manual" },
      { kind: "provider", providerId, providerName: "Company sign-in" },
    ]);
    const [member] = (await admin.ok(groupRoutes.members, { params: { id } })).members;
    expect(member).toMatchObject({ canRemove: true, addedBy: { name: "First" } });
    expect(member?.origins).toHaveLength(2);
    const group = (await admin.ok(groupRoutes.list, {})).groups.find((each) => each.id === id);
    expect(group?.memberCount).toBe(1);

    // The administrator's membership goes; the provider's keeps them in the group.
    await admin.ok(groupRoutes.removeMember, { params: { id, userId } });
    expect((await user.me()).groups.map((each) => each.id)).toContain(id);
    const [left] = (await admin.ok(groupRoutes.members, { params: { id } })).members;
    expect(left).toMatchObject({
      origins: [{ kind: "provider", providerId, providerName: "Company sign-in" }],
      addedBy: null,
      canRemove: false,
    });
    const error = await admin.fails(
      groupRoutes.removeMember,
      { params: { id, userId } },
      "conflict",
    );
    expect(error.message).toMatch(/sign-in provider puts this person in the group/);

    // Added again by an administrator: two origins once more.
    await admin.ok(groupRoutes.addMember, { params: { id, userId } });
    expect(
      (await admin.ok(userRoutes.get, { params: { id: userId } })).groups.find(
        (each) => each.id === id,
      )?.origins,
    ).toHaveLength(2);
  });

  it("lets the last administrator's own membership go while a provider keeps them one", async () => {
    const solo = await createTestServer();
    try {
      const owner = await solo.setupAdmin();
      const ownerId = (await owner.me()).user.id;
      const [provider] = await solo.services.db
        .insert(signInProviders)
        .values(providerRow("Company sign-in"))
        .returning({ id: signInProviders.id });
      const providerId = provider?.id ?? "";
      await solo.services.db.insert(memberships).values({
        groupId: ADMIN_GROUP_ID,
        userId: ownerId,
        origin: providerId,
        providerId,
        createdAt: solo.clock.now(),
      });
      await owner.ok(groupRoutes.removeMember, {
        params: { id: ADMIN_GROUP_ID, userId: ownerId },
      });
      expect((await owner.me()).isAdmin).toBe(true);
    } finally {
      await solo.stop();
    }
  });

  it("keeps at least one active administrator", async () => {
    const me = await admin.me();
    const adminId = me.user.id;
    await admin.fails(
      groupRoutes.removeMember,
      { params: { id: ADMIN_GROUP_ID, userId: adminId } },
      "conflict",
    );
    const read = await admin.ok(userRoutes.get, { params: { id: adminId } });
    await admin.fails(
      userRoutes.update,
      { params: { id: adminId }, body: { revision: read.revision, active: false } },
      "conflict",
    );
    const detail = await admin.ok(userRoutes.get, { params: { id: adminId } });
    expect(detail.canDeactivate).toBe(false);

    const second = await server.addUser(admin, { email: "second@example.com", name: "Second" });
    const secondId = (await second.me()).user.id;
    await admin.ok(groupRoutes.addMember, { params: { id: ADMIN_GROUP_ID, userId: secondId } });
    expect((await second.me()).isAdmin).toBe(true);
    await second.ok(groupRoutes.removeMember, { params: { id: ADMIN_GROUP_ID, userId: adminId } });
    expect((await admin.me()).isAdmin).toBe(false);
    await admin.fails(userRoutes.list, {}, "forbidden");
    await second.fails(
      groupRoutes.removeMember,
      { params: { id: ADMIN_GROUP_ID, userId: secondId } },
      "conflict",
    );
    await second.ok(groupRoutes.addMember, { params: { id: ADMIN_GROUP_ID, userId: adminId } });
  });
});

describe("a person's revision", () => {
  it("refuses a change started from an older read, so an attribute someone removed stays removed", async () => {
    const user = await server.addUser(admin, { email: "rev@example.com", name: "Rev" });
    const id = (await user.me()).user.id;
    const set = await changePerson(admin, id, { attributes: { region: "EMEA", team: "North" } });
    // Two administrators read the person; one removes an attribute.
    const removed = await admin.ok(userRoutes.update, {
      params: { id },
      body: { revision: set.revision, attributes: { region: "EMEA" } },
    });
    expect(removed.revision).toBe(set.revision + 1);
    // The other, from the older read, saves its attributes whole: refused, not put back.
    const error = await admin.fails(
      userRoutes.update,
      {
        params: { id },
        body: { revision: set.revision, attributes: { region: "APAC", team: "North" } },
      },
      "conflict",
    );
    expect(error.message).toBe(
      "Someone changed Rev while you were editing. Reload them and make your changes again.",
    );
    expect((await admin.ok(userRoutes.get, { params: { id } })).attributes).toEqual({
      region: "EMEA",
    });
  });

  it("changes only what is sent, groups among it, in one step that cannot half succeed", async () => {
    const support = await makeGroup(admin, "Support desk");
    const finance = await makeGroup(admin, "Finance desk");
    const user = await server.addUser(admin, {
      email: "onestep@example.com",
      name: "One Step",
      groupIds: [support],
    });
    const id = (await user.me()).user.id;
    const providerId = await addProvider("Desk sign-in");
    await server.services.db.insert(memberships).values({
      groupId: support,
      userId: id,
      origin: providerId,
      providerId,
      createdAt: server.clock.now(),
    });
    const read = await admin.ok(userRoutes.get, { params: { id } });

    // A group that does not exist refuses the whole change: the name stays.
    await admin.fails(
      userRoutes.update,
      { params: { id }, body: { revision: read.revision, name: "Two Steps", groupIds: [newId()] } },
      "invalid-request",
    );
    const unchanged = await admin.ok(userRoutes.get, { params: { id } });
    expect(unchanged).toMatchObject({ name: "One Step", revision: read.revision });

    // The administrator's Support goes, the provider's stays; Finance comes; the email is kept.
    const saved = await admin.ok(userRoutes.update, {
      params: { id },
      body: { revision: read.revision, name: "Two Steps", groupIds: [finance] },
    });
    expect(saved).toMatchObject({
      name: "Two Steps",
      email: "onestep@example.com",
      revision: read.revision + 1,
    });
    expect(saved.groups.map((group) => [group.name, group.origins.map((o) => o.kind)])).toEqual([
      ["Finance desk", ["manual"]],
      ["Support desk", ["provider"]],
    ]);
    await admin.fails(
      userRoutes.update,
      { params: { id }, body: { revision: saved.revision, groupIds: [EVERYONE_GROUP_ID] } },
      "invalid-request",
    );
  });

  it("is raised by every other way a person's groups, name, or status change", async () => {
    const group = await makeGroup(admin, "Raised");
    const user = await server.addUser(admin, { email: "raise@example.com", name: "Raise" });
    const id = (await user.me()).user.id;
    const revision = async () => (await admin.ok(userRoutes.get, { params: { id } })).revision;
    const first = await revision();
    await admin.ok(groupRoutes.addMember, { params: { id: group, userId: id } });
    expect(await revision()).toBe(first + 1);
    await admin.ok(groupRoutes.removeMember, { params: { id: group, userId: id } });
    expect(await revision()).toBe(first + 2);
    await user.ok(meRoutes.update, { body: { name: "Raised Up" } });
    expect(await revision()).toBe(first + 3);
    await admin.ok(groupRoutes.addMember, { params: { id: group, userId: id } });
    await admin.ok(groupRoutes.delete, { params: { id: group } });
    expect(await revision()).toBe(first + 5);
  });

  it("keeps the last active administrator in Administrators when their groups are saved", async () => {
    const solo = await createTestServer();
    try {
      const only = await solo.setupAdmin();
      const me = await only.me();
      const read = await only.ok(userRoutes.get, { params: { id: me.user.id } });
      await only.fails(
        userRoutes.update,
        { params: { id: me.user.id }, body: { revision: read.revision, groupIds: [] } },
        "conflict",
      );
      expect((await only.ok(userRoutes.get, { params: { id: me.user.id } })).isAdmin).toBe(true);
    } finally {
      await solo.stop();
    }
  });
});

describe("audit", () => {
  it("records changes with who made them and from where, without secrets", async () => {
    const events = await server.services.db.query.auditEvents.findMany();
    const actions = new Set(events.map((event) => event.action));
    for (const action of [
      "instance.setup",
      "session.sign-in",
      "user.invite",
      "user.accept-invitation",
      "user.deactivate",
      "user.reactivate",
      "group.create",
      "group.add-member",
    ]) {
      expect(actions, action).toContain(action);
    }
    const text = JSON.stringify(events);
    expect(text).not.toContain("correct horse");
    expect(text).not.toContain("#token=");
    expect(events.find((event) => event.action === "session.sign-in")?.ipAddress).toBe(
      "203.0.113.5",
    );
  });

  it("logs no passwords or tokens", () => {
    const text = JSON.stringify(server.logs.lines);
    expect(text).not.toContain("correct horse");
    expect(text).not.toContain("a good password");
    expect(text).not.toMatch(/novi_session=/);
  });
});
