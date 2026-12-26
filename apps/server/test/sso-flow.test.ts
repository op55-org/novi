import {
  authRoutes,
  DEFAULT_ADMISSION,
  meRoutes,
  type SignInFailure,
  signInProviderRoutes,
  userRoutes,
} from "@novi/core";
import { sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { rowsOf } from "../src/db/database.ts";
import type { OidcProblem } from "../src/identity/oidc/problems.ts";
import { Browser } from "./support/browser.ts";
import type { Misbehaviour, TestPerson } from "./support/oidc-provider.ts";
import { createTestServer, ORIGIN } from "./support/server.ts";
import { person, type SsoWorld, ssoWorld } from "./support/sso.ts";
import { elapse } from "./support/time.ts";

/**
 * Signing in through an OpenID Connect provider, against the test
 * provider: the flow, and every way it must refuse, each leaving nothing
 * behind.
 */

let world: SsoWorld;
let people = 0;

beforeAll(async () => {
  world = await ssoWorld({ admission: { newPeople: "anyone" } });
});
afterAll(() => world.stop());
afterEach(() => {
  world.idp.misbehave = {};
});

const someone = (claims: Record<string, unknown> = {}): TestPerson => {
  const n = ++people;
  return person(`subject-${n}`, {
    email: `person-${n}@example.com`,
    email_verified: true,
    name: `Person ${n}`,
    ...claims,
  });
};

/** How many of each thing a sign-in could leave behind. */
async function counts() {
  const result = await world.server.services.db.execute(sql`
    select (select count(*) from users)::int as users,
           (select count(*) from identities)::int as identities,
           (select count(*) from sessions)::int as sessions,
           (select count(*) from sessions where method = 'password')::int as "passwordSessions",
           (select count(*) from memberships)::int as memberships`);
  return rowsOf(result)[0];
}

/** Starts a sign-in and takes it to the provider and back to the door of the callback, without going in. */
async function toCallback(who: TestPerson, browser = new Browser(world.server)) {
  world.idp.approveAs(who);
  const { redirectUrl } = await browser.ok(authRoutes.startProvider, {
    params: { id: world.provider.id },
    body: {},
  });
  const atProvider = await browser.visit(redirectUrl);
  expect(atProvider.status).toBe(302);
  return { browser, callback: atProvider.location ?? "" };
}

/** Where a callback sends the browser, and the failure it names. */
async function enter(browser: Browser, callback: string) {
  const visit = await browser.visit(callback);
  const url = new URL(visit.location ?? "/", ORIGIN);
  return { url, failed: url.searchParams.get("failed") as SignInFailure | null };
}

const sessionCookie = (browser: Browser) => browser.cookies("novi_session").length > 0;

describe("signing in", () => {
  it("gives a new person an account with no password, in Everyone, and returns them where they were going", async () => {
    const who = someone();
    const result = await world.signIn(who, { next: "/collection/abc?tab=2#top" });
    expect(result.failed).toBeNull();
    expect(`${result.url.pathname}${result.url.search}${result.url.hash}`).toBe(
      "/collection/abc?tab=2#top",
    );
    const me = await result.browser.ok(meRoutes.get, {});
    expect(me.user.email).toBe(who.claims.email);
    expect(me.user.name).toBe(who.claims.name);
    expect(me.groups.map((group) => group.name)).toEqual(["Everyone"]);
    expect(me.signIn).toEqual({
      canChangePassword: false,
      password: false,
      providers: [{ id: world.provider.id, name: "Acme", shape: "redirect" }],
      sessionProvider: { id: world.provider.id, name: "Acme", shape: "redirect" },
    });
    // The binding cookie is gone once used.
    expect(result.browser.cookies("novi_sign_in_")).toEqual([]);
  });

  it("signs the same person in to the same account the next time", async () => {
    const who = someone();
    const first = await world.signIn(who);
    const second = await world.signIn(who);
    const [a, b] = await Promise.all([
      first.browser.ok(meRoutes.get, {}),
      second.browser.ok(meRoutes.get, {}),
    ]);
    expect(b.user.id).toBe(a.user.id);
  });

  it("returns only to a path of this site", async () => {
    for (const next of [
      "https://evil.example/",
      "//evil.example/path",
      "/.//evil.example/landing",
      "/x/..//evil.example",
      "/%2e//evil.example",
      "/%2f/evil.example",
      "/\\evil.example",
      "/auth/sign-in",
      "javascript:alert(1)",
      "/ok\nSet-Cookie: x=1",
    ]) {
      const result = await world.signIn(someone(), { next });
      expect(result.failed).toBeNull();
      expect(result.url.origin).toBe(ORIGIN);
      expect(result.url.pathname).toBe("/");
    }
  });

  it("works for a public client, with PKCE alone", async () => {
    const pub = await ssoWorld({ admission: { newPeople: "anyone" }, clientSecret: null });
    try {
      const result = await pub.signIn(
        person("pub-1", { email: "pub@example.com", email_verified: true }),
      );
      expect(result.failed).toBeNull();
      expect(pub.idp.exchanges.ok).toBe(1);
    } finally {
      await pub.stop();
    }
  });

  it("ends only Novi's session at sign-out", async () => {
    const result = await world.signIn(someone());
    await result.browser.ok(authRoutes.signOut, {});
    const after = await result.browser.call(meRoutes.get, {});
    expect(after.status).toBe(401);
    // Nothing was sent to the provider to sign out there.
    expect(world.idp.requests.filter((path) => path.includes("logout"))).toEqual([]);
  });
});

describe("two apps of one process", () => {
  it("each send people to a provider of the same ID as their own client", async () => {
    // One database copied for another app: the provider's ID, revision, and issuer are the same.
    const id = "5f0c7a52-3d53-4b0e-9d5e-0a4f1f3d7c11";
    const apps = await Promise.all(
      ["client-of-one", "client-of-another"].map(async (clientId) => {
        // With the kinds of sign-in every server has, not ones made for this test.
        const server = await createTestServer({ env: { NOVI_SIGN_IN_LOOPBACK_HTTP: "true" } });
        const admin = await server.setupAdmin();
        const made = await admin.ok(signInProviderRoutes.create, {
          body: {
            type: "oidc",
            slug: "oidc",
            name: "Acme",
            settings: { issuer: world.idp.issuer, clientId },
            admission: DEFAULT_ADMISSION,
            groupMappings: [],
            attributeMappings: [],
          },
        });
        await server.services.db.execute(
          sql`update sign_in_providers set id = ${id} where id = ${made.id}`,
        );
        const { revision } = await admin.ok(signInProviderRoutes.setEnabled, {
          params: { id },
          body: { enabled: true },
        });
        return { server, clientId, revision };
      }),
    );
    try {
      expect(new Set(apps.map((app) => app.revision)).size).toBe(1);
      // Twice around, so each is asked again once the other's answer is there to be mistaken for its own.
      for (const { server, clientId } of [...apps, ...apps]) {
        const { redirectUrl } = await new Browser(server).ok(authRoutes.startProvider, {
          params: { id },
          body: {},
        });
        expect(new URL(redirectUrl).searchParams.get("client_id")).toBe(clientId);
      }
    } finally {
      await Promise.all(apps.map((app) => app.server.stop()));
    }
  }, 60_000);
});

describe("refusing", () => {
  type Case = {
    name: string;
    failure: SignInFailure;
    /** What the server's log says was wrong, in Novi's names. */
    problem?: OidcProblem;
    misbehave?: Misbehaviour;
    /** Whether what it does ends the sessions begun through the provider (all but passwords'). */
    endsSessions?: boolean;
    /** Something done between the start and the callback, or to the callback itself. */
    run?: (
      callback: string,
      browser: Browser,
    ) => Promise<{ url: URL; failed: SignInFailure | null }>;
  };
  const cases: Case[] = [
    {
      name: "a nonce that is not the attempt's",
      failure: "invalid-response",
      problem: "nonce",
      misbehave: { nonce: "another nonce" },
    },
    {
      name: "a token for another audience",
      failure: "invalid-response",
      problem: "audience",
      misbehave: { audience: "someone-else" },
    },
    {
      name: "a token from another issuer",
      failure: "invalid-response",
      problem: "issuer",
      misbehave: { tokenIssuer: "http://127.0.0.1:1/other" },
    },
    {
      name: "a response naming another issuer",
      failure: "invalid-response",
      problem: "issuer",
      misbehave: { responseIss: "other" },
    },
    {
      name: "a response without the issuer it declares it sends",
      failure: "invalid-response",
      problem: "issuer",
      misbehave: { responseIss: "none" },
    },
    {
      name: "a token with no signature",
      failure: "invalid-response",
      problem: "unsigned",
      misbehave: { signing: "none" },
    },
    {
      name: "a token signed with the client's secret",
      failure: "invalid-response",
      problem: "unsigned",
      misbehave: { signing: "hs256" },
    },
    // Refused even when the issuer says it signs so: only its published keys prove a token.
    {
      name: "a token with no signature, from an issuer that says it signs none",
      failure: "invalid-response",
      problem: "unsigned",
      misbehave: { signing: "none", signingAlgs: ["none"] },
    },
    {
      name: "a token signed with the client's secret, from an issuer that says it signs so",
      failure: "invalid-response",
      problem: "unsigned",
      misbehave: { signing: "hs256", signingAlgs: ["HS256", "RS256"] },
    },
    {
      name: "a token signed by a key the issuer does not publish",
      failure: "invalid-response",
      problem: "unknown-key",
      misbehave: { signing: "unpublished" },
    },
    {
      name: "an expired token",
      failure: "invalid-response",
      problem: "token-expired",
      misbehave: { expiresIn: -600 },
    },
    {
      name: "no ID token",
      failure: "invalid-response",
      problem: "no-id-token",
      misbehave: { noIdToken: true },
    },
    {
      name: "user information about someone else",
      failure: "invalid-response",
      problem: "subject",
      misbehave: { userinfoSubject: "someone-else" },
    },
    {
      name: "the person declining at the provider",
      failure: "cancelled",
      misbehave: { authorizeError: "access_denied" },
    },
    {
      name: "the provider answering with an error",
      failure: "refused",
      misbehave: { authorizeError: "server_error" },
    },
    {
      name: "the token endpoint refusing",
      failure: "refused",
      problem: "code",
      misbehave: { tokenError: "invalid_grant" },
    },
    {
      name: "a callback without the browser's cookie",
      failure: "other-browser",
      run: (callback) => enter(new Browser(world.server), callback),
    },
    {
      name: "a callback with another browser's cookie",
      failure: "other-browser",
      run: async (callback, browser) => {
        const other = await toCallback(someone());
        // The other browser's binding cookie, renamed to this attempt's.
        const [mine] = browser.cookies("novi_sign_in_");
        const [theirs] = other.browser.cookies("novi_sign_in_");
        const value = other.browser.jar.get(theirs ?? "")?.value ?? "";
        const thief = new Browser(world.server);
        thief.jar.set(mine ?? "", { value, path: "/auth" });
        return enter(thief, callback);
      },
    },
    {
      name: "an attempt that has expired",
      failure: "expired",
      run: async (callback, browser) => {
        await elapse(world.server, 11 * 60_000);
        return enter(browser, callback);
      },
    },
    {
      name: "a state nobody began",
      failure: "expired",
      run: (callback, browser) => {
        const url = new URL(callback);
        url.searchParams.set("state", "x".repeat(43));
        return enter(browser, url.href);
      },
    },
    {
      name: "the provider turned off between the start and the callback",
      failure: "unavailable",
      // Turning it off ends every session begun through it.
      endsSessions: true,
      run: async (callback, browser) => {
        await world.admin.ok(signInProviderRoutes.setEnabled, {
          params: { id: world.provider.id },
          body: { enabled: false },
        });
        try {
          return await enter(browser, callback);
        } finally {
          await world.admin.ok(signInProviderRoutes.setEnabled, {
            params: { id: world.provider.id },
            body: { enabled: true },
          });
        }
      },
    },
    {
      name: "the provider's secret changed between the start and the callback",
      failure: "changed",
      run: async (callback, browser) => {
        const { CLIENT_SECRET } = await import("./support/sso.ts");
        await world.change({
          settings: {
            issuer: world.idp.issuer,
            clientId: "novi-client",
            clientSecret: CLIENT_SECRET,
          },
        });
        return enter(browser, callback);
      },
    },
  ];

  it.each(cases)("refuses $name, leaving nothing behind", async (each) => {
    const before = await counts();
    world.idp.misbehave = each.misbehave ?? {};
    const { browser, callback } = await toCallback(someone());
    const result = each.run ? await each.run(callback, browser) : await enter(browser, callback);
    expect(result.failed).toBe(each.failure);
    expect(result.url.pathname).toBe("/auth/sign-in");
    const logged = world.server.logs.lines.filter(
      (line) => line.msg === "A sign-in through a provider did not sign anyone in.",
    );
    expect(logged.at(-1)).toMatchObject({ failure: each.failure, problem: each.problem ?? null });
    expect(sessionCookie(browser)).toBe(false);
    expect(await counts()).toEqual(
      each.endsSessions ? { ...before, sessions: before?.passwordSessions } : before,
    );
  });

  it("refuses a state used again, even with its cookie", async () => {
    const { browser, callback } = await toCallback(someone());
    // A copy of the browser's binding cookie, kept to replay the callback with.
    const replay = new Browser(world.server);
    for (const [name, cookie] of browser.jar) replay.jar.set(name, { ...cookie });
    expect((await enter(browser, callback)).failed).toBeNull();
    const before = await counts();
    expect((await enter(replay, callback)).failed).toBe("used");
    expect(sessionCookie(replay)).toBe(false);
    expect(await counts()).toEqual(before);
  });

  it("lets only one of two callbacks at once go on, and exchanges the code once", async () => {
    const { browser, callback } = await toCallback(someone());
    const twin = new Browser(world.server);
    for (const [name, cookie] of browser.jar) twin.jar.set(name, { ...cookie });
    const exchanged = world.idp.exchanges.ok + world.idp.exchanges.refused;
    const [one, two] = await Promise.all([enter(browser, callback), enter(twin, callback)]);
    expect([one.failed, two.failed].sort()).toEqual([null, "used"].sort());
    expect(world.idp.exchanges.ok + world.idp.exchanges.refused - exchanged).toBe(1);
  });

  it("refuses a provider deleted between the start and the callback", async () => {
    const other = await ssoWorld({ admission: { newPeople: "anyone" } });
    try {
      other.idp.approveAs(person("gone-1", { email: "gone@example.com", email_verified: true }));
      const browser = new Browser(other.server);
      const { redirectUrl } = await browser.ok(authRoutes.startProvider, {
        params: { id: other.provider.id },
        body: {},
      });
      const atProvider = await browser.visit(redirectUrl);
      await other.admin.ok(signInProviderRoutes.delete, { params: { id: other.provider.id } });
      const visit = await browser.visit(atProvider.location ?? "");
      expect(new URL(visit.location ?? "", ORIGIN).searchParams.get("failed")).toBe("unavailable");
      expect(browser.cookies("novi_session")).toEqual([]);
    } finally {
      await other.stop();
    }
  });

  it("refuses a sign-in begun at a provider that is turned off", async () => {
    await world.admin.ok(signInProviderRoutes.setEnabled, {
      params: { id: world.provider.id },
      body: { enabled: false },
    });
    try {
      const error = await new Browser(world.server).fails(authRoutes.startProvider, {
        params: { id: world.provider.id },
        body: {},
      });
      expect(error.code).toBe("not-found");
    } finally {
      await world.admin.ok(signInProviderRoutes.setEnabled, {
        params: { id: world.provider.id },
        body: { enabled: true },
      });
    }
  });

  it("refuses a deactivated person", async () => {
    const who = someone();
    const first = await world.signIn(who);
    const me = await first.browser.ok(meRoutes.get, {});
    const read = await world.admin.ok(userRoutes.get, { params: { id: me.user.id } });
    await world.admin.ok(userRoutes.update, {
      params: { id: me.user.id },
      body: { revision: read.revision, active: false },
    });
    const before = await counts();
    const again = await world.signIn(who);
    expect(again.failed).toBe("deactivated");
    expect(await counts()).toEqual(before);
  });

  it("never repeats what the provider said", async () => {
    world.idp.misbehave = { authorizeError: "access_denied" };
    const { browser, callback } = await toCallback(someone());
    const visit = await browser.visit(callback);
    expect(visit.location ?? "").not.toMatch(/script|provider text|error_description/);
    expect(JSON.stringify(world.server.logs.lines)).not.toMatch(/provider text|hunter2|<script>/);
  });
});

describe("limits", () => {
  it("never count a callback a page elsewhere can send: one that matches no attempt of this browser", async () => {
    const limited = await ssoWorld({ admission: { newPeople: "anyone" } });
    try {
      const office = "198.51.100.10";
      // What a page elsewhere makes its visitors' browsers do: plain GETs, without cookies.
      const page = new Browser(limited.server, { ip: office });
      for (let i = 0; i < 60; i++) {
        await page.visit(`/auth/nothing-${i}/callback?state=x`);
        await page.visit(`/auth/oidc/callback?state=${"s".repeat(43)}&code=x`);
      }
      // A real sign-in from that address goes in.
      const victim = new Browser(limited.server, { ip: office });
      const result = await limited.signIn(
        person("victim-1", { email: "victim@example.com", email_verified: true }),
        { browser: victim },
      );
      expect(result.failed).toBeNull();
    } finally {
      await limited.stop();
    }
  });

  it("count failed returns by address once the browser's cookie matched its attempt, in the database", async () => {
    const limited = await ssoWorld({ admission: { newPeople: "anyone" } });
    try {
      const ip = "198.51.100.77";
      limited.idp.misbehave = { tokenError: "invalid_grant" };
      const failures: (string | null)[] = [];
      for (let i = 0; i < 51; i++) {
        const result = await limited.signIn(
          person(`failing-${i}`, { email: `failing-${i}@example.com`, email_verified: true }),
          { browser: new Browser(limited.server, { ip }) },
        );
        failures.push(result.failed);
      }
      expect(failures.slice(0, 50).every((failure) => failure === "refused")).toBe(true);
      expect(failures[50]).toBe("rate-limited");
      // The 51st was refused before its code was sent to the provider.
      expect(limited.idp.exchanges.refused).toBe(50);
      limited.idp.misbehave = {};
      // Another address is not held back.
      const elsewhere = await limited.signIn(
        person("free-1", { email: "free@example.com", email_verified: true }),
      );
      expect(elsewhere.failed).toBeNull();
    } finally {
      await limited.stop();
    }
  }, 120_000);

  it("count the starts from an address that did not end in a sign-in, and an IPv6 address as its /64", async () => {
    const limited = await ssoWorld({ admission: { newPeople: "anyone" } });
    try {
      // An office's Monday morning: 210 people sign in from one address.
      for (let i = 0; i < 210; i++) {
        const result = await limited.signIn(
          person(`monday-${i}`, { email: `monday-${i}@example.com`, email_verified: true }),
          { browser: new Browser(limited.server, { ip: "203.0.113.200" }) },
        );
        expect(result.failed).toBeNull();
      }
      // Starts that go nowhere, from addresses of one /64.
      const start = (ip: string) =>
        new Browser(limited.server, { ip }).call(authRoutes.startProvider, {
          params: { id: limited.provider.id },
          body: {},
        });
      for (let i = 0; i < 200; i++) {
        expect((await start(`2001:db8:1:2:${i.toString(16)}::1`)).status).toBe(200);
      }
      expect((await start("2001:db8:1:2:ffff:ffff:ffff:ffff")).status).toBe(429);
      // Another /64 is not held back.
      expect((await start("2001:db8:1:3::1")).status).toBe(200);
    } finally {
      await limited.stop();
    }
  }, 120_000);
});
