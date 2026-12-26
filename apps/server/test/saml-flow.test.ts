import { authRoutes, meRoutes, routeUrl, signInProviderRoutes } from "@novi/core";
import { sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { rowsOf } from "../src/db/database.ts";
import type { ExternalIdentity } from "../src/identity/providers.ts";
import { Browser } from "./support/browser.ts";
import {
  CALLBACK,
  ENTITY_ID,
  formIn,
  type SamlWorld,
  SITE,
  samlPerson,
  samlWorld,
} from "./support/saml.ts";
import type { SamlPerson } from "./support/saml-provider.ts";
import { encodeResponse, samlKey } from "./support/saml-xml.ts";
import { elapse } from "./support/time.ts";

/**
 * Signing in through a SAML provider, against the test provider: the flow
 * from Novi and from the provider, the browser it belongs to, and that an
 * answer is good once.
 */

let world: SamlWorld;
let people = 0;

/** Awaited between the checks of an answer and what follows them, where a server may be held up. */
let between: ((identity: ExternalIdentity) => Promise<void>) | null = null;

beforeAll(async () => {
  world = await samlWorld({
    admission: { newPeople: "anyone" },
    kind: (saml) => ({
      ...saml,
      complete: async (...given) => {
        const identity = await saml.complete(...given);
        await between?.(identity);
        return identity;
      },
    }),
  });
});
afterAll(() => world.stop());
afterEach(() => {
  between = null;
  world.idp.behave();
});

/**
 * Holds the next answer once its checks have passed, for `ms`: what the
 * server holds of it in memory moves back as `elapse` moves the database.
 */
function heldFor(ms: number, meanwhile: () => Promise<void> = async () => {}): void {
  between = async (identity) => {
    between = null;
    await elapse(world.server, ms);
    const back = (at: Date) => new Date(at.getTime() - ms);
    if (identity.once) identity.once.until = back(identity.once.until);
    if (identity.endsAt) identity.endsAt = back(identity.endsAt);
    await meanwhile();
  };
}

/** Has the next answer, once its checks have passed, say its session ends in `ms`. */
function leaving(ms: number): void {
  between = async (identity) => {
    between = null;
    identity.endsAt = new Date(Date.now() + ms);
  };
}

/** Runs the hourly pruning as the queue runs it. */
async function prune(): Promise<void> {
  const { jobs, db } = world.server.services;
  await jobs.enqueue(db, { kind: "prune", dedupeKey: "prune", maxAttempts: 1 });
  while (await jobs.runNext()) {}
}

const recorded = async (): Promise<number> =>
  Number(
    rowsOf(
      await world.server.services.db.execute(sql`select count(*) as count from sign_in_answers`),
    )[0]?.count,
  );

const someone = (attributes: SamlPerson["attributes"] = {}): SamlPerson => {
  const n = ++people;
  return samlPerson(`subject-${n}`, {
    email: `person-${n}@example.com`,
    displayName: `Person ${n}`,
    ...attributes,
  });
};

const sessions = async (): Promise<number> =>
  Number(
    rowsOf(await world.server.services.db.execute(sql`select count(*) as count from sessions`))[0]
      ?.count,
  );

const accounts = async (): Promise<number> =>
  Number(
    rowsOf(await world.server.services.db.execute(sql`select count(*) as count from users`))[0]
      ?.count,
  );

/** What the provider posts for a sign-in just begun, still to be posted. */
async function toCallback(who: SamlPerson, options: { browser?: Browser; next?: string } = {}) {
  world.idp.approveAs(who);
  const { browser, redirectUrl } = await world.start(options);
  const { fields } = formIn((await browser.visit(redirectUrl)).body);
  return { browser, fields };
}

/** Posts `fields` from `browser`, and says how it went. */
async function enter(browser: Browser, fields: Record<string, string> | string) {
  const visit = await browser.post(CALLBACK, fields);
  const url = new URL(visit.location ?? "/", SITE);
  return { url, failed: url.searchParams.get("failed"), status: visit.status };
}

const sessionIn = (browser: Browser) => browser.cookies("__Host-novi_session").length > 0;

describe("signing in", () => {
  it("gives a new person an account, and returns them where they were going", async () => {
    const who = someone({ groups: ["sales", "staff"] });
    const landing = await world.signIn(who, { next: "/dashboards?tab=mine" });
    expect(landing).toMatchObject({ failed: null, signedIn: true });
    expect(`${landing.url.pathname}${landing.url.search}`).toBe("/dashboards?tab=mine");
    const me = await landing.browser.ok(meRoutes.get, {});
    expect(me.user).toMatchObject({
      email: String(who.attributes.email),
      name: String(who.attributes.displayName),
    });
  });

  it("signs the same person in to the same account the next time, whatever else changed", async () => {
    const who = someone();
    const first = await world.signIn(who);
    const { user } = await first.browser.ok(meRoutes.get, {});
    const again = await world.signIn({
      ...who,
      attributes: { email: "moved@example.com", displayName: "Another Name" },
    });
    expect((await again.browser.ok(meRoutes.get, {})).user.id).toBe(user.id);
  });

  it("asks the provider for an answer to itself, by a form, and keeps nothing else in the address", async () => {
    const { redirectUrl, asked } = await world.start();
    const url = new URL(redirectUrl);
    expect(`${url.origin}${url.pathname}`).toBe(world.idp.signOnUrl);
    expect([...url.searchParams.keys()]).toEqual(["SAMLRequest", "RelayState"]);
    expect(asked).toMatchObject({
      issuer: ENTITY_ID,
      callback: CALLBACK,
      destination: world.idp.signOnUrl,
    });
    expect(asked.xml).toContain('ProtocolBinding="urn:oasis:names:tc:SAML:2.0:bindings:HTTP-POST"');
    // Neither is the other: who reads one from a log does not have both.
    expect(asked.id).toMatch(/^_[A-Za-z0-9_-]{43}$/);
    expect(asked.relayState).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(asked.id).not.toContain(asked.relayState);
  });

  it("returns only to a path of this site", async () => {
    for (const next of [
      "https://elsewhere.test/",
      "//elsewhere.test",
      "/.//elsewhere.test/landing",
      "/\\elsewhere.test",
      "javascript:alert(1)",
    ]) {
      const landing = await world.signIn(someone(), { next });
      expect(landing).toMatchObject({ failed: null, signedIn: true });
      expect(landing.url.href).toBe(`${SITE}/`);
    }
  });

  it("ends only Novi's session at sign-out", async () => {
    const who = someone();
    const { browser } = await world.signIn(who);
    const asked = world.idp.requests.length;
    await browser.ok(authRoutes.signOut, {});
    expect(sessionIn(browser)).toBe(false);
    expect((await browser.call(meRoutes.get, {})).status).toBe(401);
    expect(world.idp.requests).toHaveLength(asked);
  });

  it("ends a session at the instant the provider says, and its cookie by then", async () => {
    const began = Date.now();
    const end = began + 30 * 60_000;
    world.idp.say = { sessionEnds: end };
    const { browser } = await world.signIn(someone());
    const me = await browser.ok(meRoutes.get, {});
    expect(me.sessionExpiresAt).toBe(new Date(end).toISOString());
    const { maxAge = 0 } = browser.jar.get("__Host-novi_session") ?? {};
    expect(maxAge * 1000).toBeLessThanOrEqual(end - began);
    expect(maxAge * 1000).toBeGreaterThan(end - Date.now() - 1000);
  });

  it("starts no session past the provider's, though it was not when the answer came", async () => {
    world.idp.say = { sessionEnds: Date.now() + 60_000 };
    heldFor(2 * 60_000);
    const before = await sessions();
    expect(await world.signIn(someone())).toMatchObject({ failed: "expired", signedIn: false });
    expect(await sessions()).toBe(before);
  });

  it("says it expired where no whole second of a session is left, and leaves nothing behind", async () => {
    // A cookie lasts whole seconds: with less, the browser would keep none and be sent on as if signed in.
    leaving(900);
    const who = someone();
    const before = [await sessions(), await accounts()];
    const landing = await world.signIn(who);
    expect(landing).toMatchObject({ failed: "expired", signedIn: false });
    expect(landing.url.pathname).toBe("/auth/sign-in");
    expect([await sessions(), await accounts()]).toEqual(before);
    // Not they: the next answer signs them in.
    expect(await world.signIn(who)).toMatchObject({ failed: null, signedIn: true });
  });

  it("ends a session with the provider's, where that is sooner than its own", async () => {
    const who = someone();
    world.idp.say = { sessionEnds: Date.now() + 30 * 60_000 };
    const { browser } = await world.signIn(who);
    await elapse(world.server, 25 * 60_000);
    expect((await browser.call(meRoutes.get, {})).status).toBe(200);
    await elapse(world.server, 10 * 60_000);
    expect((await browser.call(meRoutes.get, {})).status).toBe(401);
    // And never lasts longer than Novi's own.
    const { sessionHours } = world.provider;
    await world.change({ sessionHours: 1 });
    world.idp.say = { sessionEnds: Date.now() + 365 * 24 * 60 * 60_000 };
    const long = await world.signIn(who);
    await elapse(world.server, 65 * 60_000);
    expect((await long.browser.call(meRoutes.get, {})).status).toBe(401);
    await world.change({ sessionHours });
  });
});

describe("the browser that asked", () => {
  it("is known by a cookie its browser sends with a form another site posts, and only then", async () => {
    const start = await world.server.app.request(
      routeUrl(authRoutes.startProvider.path, { id: world.provider.id }),
      {
        method: "POST",
        headers: { origin: SITE, "x-novi-request": "1", "content-type": "application/json" },
        body: "{}",
      },
      { incoming: { socket: { remoteAddress: "198.19.0.1" } } },
    );
    expect(start.headers.getSetCookie()).toEqual([
      expect.stringMatching(
        /^__Host-novi_sign_in_[0-9a-f]{16}=[^;]+; Max-Age=600; Path=\/; HttpOnly; Secure; SameSite=None$/,
      ),
    ]);
    // The session stays out of reach of other sites' forms.
    const landing = await world.signIn(someone());
    expect(landing.browser.cookieHeader("/", true)).toBeNull();
  });

  it("is taken with the headers its browser sends from the provider's site, refused without its cookie, and signed in on the next page", async () => {
    const who = someone();
    const { browser, fields } = await toCallback(who);
    const peer = { incoming: { socket: { remoteAddress: "198.19.0.3" } } };
    const send = (cookie: string | null) =>
      world.server.app.request(
        new URL(CALLBACK).pathname,
        {
          method: "POST",
          headers: {
            "content-type": "application/x-www-form-urlencoded",
            origin: "https://login.provider.test",
            "sec-fetch-site": "cross-site",
            "sec-fetch-mode": "navigate",
            "sec-fetch-dest": "document",
            ...(cookie === null ? {} : { cookie }),
          },
          body: new URLSearchParams(fields).toString(),
        },
        peer,
      );
    const sessionSet = (response: Response) =>
      response.headers.getSetCookie().find((line) => line.startsWith("__Host-novi_session="));

    const without = await send(null);
    expect(without.status).toBe(303);
    expect(without.headers.get("location")).toMatch(/^\/auth\/sign-in\?failed=other-browser/);
    expect(sessionSet(without)).toBeUndefined();

    const binding = browser.cookieHeader(new URL(CALLBACK).pathname, true);
    expect(binding).toMatch(/^__Host-novi_sign_in_/);
    const taken = await send(binding);
    expect(taken.status).toBe(303);
    expect(taken.headers.get("location")).toBe("/");
    const session = sessionSet(taken) ?? "";
    expect(session).toMatch(/; HttpOnly; Secure; SameSite=Lax$/);
    const next = await world.server.app.request(
      meRoutes.get.path,
      { headers: { cookie: session.split(";")[0] ?? "" } },
      peer,
    );
    expect(next.status).toBe(200);
    expect(await next.json()).toMatchObject({ user: { email: who.attributes.email } });
  });

  it("alone may bring the answer", async () => {
    const { browser, fields } = await toCallback(someone());
    const before = await sessions();
    const other = world.browser();
    expect(await enter(other, fields)).toMatchObject({ failed: "other-browser" });
    // Nor by a cookie of the right name: who took the answer can make up any but its value.
    for (const [name, cookie] of browser.jar) other.jar.set(name, { ...cookie, value: "made-up" });
    expect(await enter(other, fields)).toMatchObject({ failed: "other-browser" });
    expect(sessionIn(other)).toBe(false);
    expect(await sessions()).toBe(before);
    // It is still good where it belongs.
    expect(await enter(browser, fields)).toMatchObject({ failed: null });
  });

  it("asks once: an attempt whose answer was refused takes no other", async () => {
    const { browser, fields } = await toCallback(someone());
    const held = new Map(browser.jar);
    const nothing = { ...fields, SAMLResponse: encodeResponse("<a/>") };
    expect(await enter(browser, nothing)).toMatchObject({ failed: "invalid-response" });
    // As if the browser had kept the cookie it was told to drop.
    for (const [name, cookie] of held) browser.jar.set(name, cookie);
    expect(await enter(browser, fields)).toMatchObject({ failed: "used" });
    expect(sessionIn(browser)).toBe(false);
  });

  it("brings the answer to its own request and not to another of its own", async () => {
    const browser = world.browser();
    const one = await toCallback(someone(), { browser });
    const two = await toCallback(someone(), { browser });
    const crossed = await enter(browser, {
      SAMLResponse: one.fields.SAMLResponse ?? "",
      RelayState: two.fields.RelayState ?? "",
    });
    expect(crossed).toMatchObject({ failed: "invalid-response" });
    expect(sessionIn(browser)).toBe(false);
    expect(await enter(browser, one.fields)).toMatchObject({ failed: null });
  });
});

describe("an answer", () => {
  it("is good once, also in the browser it was for", async () => {
    const { browser, fields } = await toCallback(someone());
    const held = new Map(browser.jar);
    expect(await enter(browser, fields)).toMatchObject({ failed: null });
    const before = await sessions();
    // As if the browser had kept the cookie it was told to drop.
    const again = new Browser(world.server, { origin: SITE, ip: "198.19.0.2" });
    for (const [name, cookie] of held) again.jar.set(name, cookie);
    expect(await enter(again, fields)).toMatchObject({ failed: "used" });
    expect(sessionIn(again)).toBe(false);
    expect(await sessions()).toBe(before);
  });

  it("is good once when it comes twice at the same time", async () => {
    const { browser, fields } = await toCallback(someone());
    const before = await sessions();
    const both = await Promise.all([enter(browser, fields), enter(browser, fields)]);
    expect(both.map((one) => one.failed).sort()).toEqual([null, "used"].sort());
    expect(await sessions()).toBe(before + 1);
  });

  it("is not good for a second request of another browser, were it to answer one", async () => {
    // The provider gives two answers the same assertion ID: the second is refused by that alone.
    world.idp.say = { assertionId: "_the-same" };
    expect(await world.signIn(someone())).toMatchObject({ failed: null });
    expect(await world.signIn(someone())).toMatchObject({ failed: "used", signedIn: false });
  });

  it("is refused after its request's ten minutes", async () => {
    const { browser, fields } = await toCallback(someone());
    await elapse(world.server, 11 * 60_000);
    expect(await enter(browser, fields)).toMatchObject({ failed: "expired" });
  });

  it("is refused when the provider was changed, turned off, or deleted meanwhile", async () => {
    const changed = await toCallback(someone());
    await world.change({ sessionHours: 9 });
    expect(await enter(changed.browser, changed.fields)).toMatchObject({ failed: "changed" });
    const off = await toCallback(someone());
    const enable = (enabled: boolean) =>
      world.admin.ok(signInProviderRoutes.setEnabled, {
        params: { id: world.provider.id },
        body: { enabled },
      });
    await enable(false);
    try {
      expect(await enter(off.browser, off.fields)).toMatchObject({ failed: "unavailable" });
    } finally {
      await enable(true);
    }
  });

  it("is refused when the provider is changed, or turned off, once it has passed the checks", async () => {
    const enable = (enabled: boolean) =>
      world.admin.ok(signInProviderRoutes.setEnabled, {
        params: { id: world.provider.id },
        body: { enabled },
      });
    const { sessionHours } = world.provider;
    heldFor(0, async () => void (await world.change({ sessionHours: sessionHours + 1 })));
    expect(await world.signIn(someone())).toMatchObject({ failed: "changed", signedIn: false });
    heldFor(0, async () => void (await enable(false)));
    try {
      const landing = await world.signIn(someone());
      expect(landing).toMatchObject({ failed: "unavailable", signedIn: false });
    } finally {
      await enable(true);
      await world.change({ sessionHours });
    }
    expect(await world.signIn(someone())).toMatchObject({ failed: null, signedIn: true });
  });

  it("comes as a form, once in each field, and in no other way", async () => {
    const { browser, fields } = await toCallback(someone());
    const query = new URLSearchParams(fields).toString();
    expect((await browser.visit(`${CALLBACK}?${query}`)).location).toMatch(/failed=expired/);
    const twice = `${query}&${new URLSearchParams({ SAMLResponse: encodeResponse("<a/>") })}`;
    expect(await enter(browser, twice)).toMatchObject({ failed: "invalid-response" });
    const json = await browser.post(CALLBACK, JSON.stringify(fields), {
      contentType: "application/json",
    });
    expect(json.location).toMatch(/failed=invalid-response/);
    const huge = await browser.post(CALLBACK, `${query}&more=${"x".repeat(600 * 1024)}`);
    expect(huge.location).toMatch(/failed=invalid-response/);
    // None of them used it up.
    expect(await enter(browser, fields)).toMatchObject({ failed: null });
  });
});

describe("a certificate", () => {
  it("is believed while it is set, beside another or alone, and not after", async () => {
    const first = world.idp.key;
    const next = samlKey();
    const set = (...certificates: string[]) =>
      world.change({
        settings: {
          source: "entered",
          signOnUrl: world.idp.signOnUrl,
          issuer: world.idp.issuer,
          certificates: certificates.join("\n"),
        },
      });
    try {
      // The provider moves to the next before Novi knows it.
      world.idp.key = next;
      expect(await world.signIn(someone())).toMatchObject({ problem: "unknown-certificate" });
      await set(first.certificate, next.certificate);
      expect(await world.signIn(someone())).toMatchObject({ failed: null });
      world.idp.key = first;
      expect(await world.signIn(someone())).toMatchObject({ failed: null });
      await set(next.certificate);
      expect(await world.signIn(someone())).toMatchObject({
        failed: "invalid-response",
        problem: "unknown-certificate",
        signedIn: false,
      });
    } finally {
      world.idp.key = first;
      await set(first.certificate);
    }
  });
});

describe("started at the provider", () => {
  const allow = (startsThere: boolean) =>
    world.change({
      settings: {
        source: "entered",
        signOnUrl: world.idp.signOnUrl,
        issuer: world.idp.issuer,
        certificates: world.idp.key.certificate,
        startsThere,
      },
    });

  it("is refused unless an administrator allows it, and says where to start", async () => {
    const landing = await world.signInFromThere(someone());
    expect(landing).toMatchObject({ failed: "started-elsewhere", signedIn: false });
    expect(landing.url.pathname).toBe("/auth/sign-in");
    expect(landing.url.searchParams.get("provider")).toBe(world.provider.id);
  });

  describe("where it is allowed", () => {
    beforeAll(async () => {
      await allow(true);
    });
    afterAll(async () => {
      await allow(false);
    });

    it("signs in and leads to the home page, whatever the provider says to open", async () => {
      for (const relay of [null, "", "https://elsewhere.test/", "/admin/people", "x".repeat(300)]) {
        world.idp.ownRelayState = relay;
        const landing = await world.signInFromThere(someone());
        expect(landing).toMatchObject({ failed: null, signedIn: true });
        expect(landing.url.href).toBe(`${SITE}/`);
      }
    });

    it("is good once, in any browser and on any server", async () => {
      world.idp.approveAs(someone());
      const browser = world.browser();
      const { fields } = formIn((await browser.visit(world.idp.startUrl)).body);
      expect(await enter(browser, fields)).toMatchObject({ failed: null });
      const before = await sessions();
      for (const again of [browser, world.browser()]) {
        expect(await enter(again, fields)).toMatchObject({ failed: "used" });
      }
      const other = await world.another();
      expect(await enter(world.browser(other), fields)).toMatchObject({ failed: "used" });
      expect(await sessions()).toBe(before);
    });

    it("is remembered as used until it would be refused for its age", async () => {
      world.idp.approveAs(someone());
      const { fields } = formIn((await world.browser().visit(world.idp.startUrl)).body);
      expect(await enter(world.browser(), fields)).toMatchObject({ failed: null });
      const rows = rowsOf(
        await world.server.services.db.execute(
          sql`select extract(epoch from max(expires_at) - now())::float8 as left from sign_in_answers`,
        ),
      );
      // Five minutes the answer holds, and the allowance.
      const left = Number(rows[0]?.left);
      expect(left).toBeGreaterThan(5 * 60);
      expect(left).toBeLessThanOrEqual(6 * 60);
    });

    it("is good once, though its time ends and its record is pruned while its second use is held", async () => {
      world.idp.approveAs(someone());
      const { fields } = formIn((await world.browser().visit(world.idp.startUrl)).body);
      expect(await enter(world.browser(), fields)).toMatchObject({ failed: null });
      await prune();
      const before = await sessions();
      // Ten minutes: past the answer's six.
      heldFor(10 * 60_000, prune);
      const again = world.browser();
      expect(await enter(again, fields)).toMatchObject({ failed: "used" });
      expect(sessionIn(again)).toBe(false);
      expect(await sessions()).toBe(before);
    });

    it("is refused where its time ends before it is recorded as used, whatever is on record", async () => {
      world.idp.approveAs(someone());
      const { fields } = formIn((await world.browser().visit(world.idp.startUrl)).body);
      const before = [await sessions(), await recorded()];
      heldFor(10 * 60_000);
      const browser = world.browser();
      expect(await enter(browser, fields)).toMatchObject({ failed: "expired" });
      expect(sessionIn(browser)).toBe(false);
      expect([await sessions(), await recorded()]).toEqual(before);
    });

    it("is used up also where no time was left for its session", async () => {
      world.idp.approveAs(someone());
      const { fields } = formIn((await world.browser().visit(world.idp.startUrl)).body);
      leaving(900);
      expect(await enter(world.browser(), fields)).toMatchObject({ failed: "expired" });
      const again = world.browser();
      expect(await enter(again, fields)).toMatchObject({ failed: "used" });
      expect(sessionIn(again)).toBe(false);
    });

    it("stays on record for an hour past its time, and not much longer", async () => {
      // Whatever other tests left behind goes first.
      await elapse(world.server, 24 * 60 * 60_000);
      await prune();
      expect(await recorded()).toBe(0);
      await world.signInFromThere(someone());
      await elapse(world.server, 60 * 60_000);
      await prune();
      expect(await recorded()).toBe(1);
      await elapse(world.server, 10 * 60_000);
      await prune();
      expect(await recorded()).toBe(0);
    });

    it("does not take an answer to a request someone else's browser made", async () => {
      const { fields } = await toCallback(someone());
      const thief = world.browser();
      const { SAMLResponse = "" } = fields;
      expect(await enter(thief, { SAMLResponse })).toMatchObject({ failed: "expired" });
      // Nor when only its assertion says so.
      world.idp.approveAs(someone());
      const { redirectUrl } = await world.start();
      world.idp.say = { responseInResponseTo: null };
      const quiet = formIn((await thief.visit(redirectUrl)).body).fields.SAMLResponse ?? "";
      expect(await enter(thief, { SAMLResponse: quiet })).toMatchObject({
        failed: "invalid-response",
      });
      expect(sessionIn(thief)).toBe(false);
    });

    it("does not take the answer for an attempt that is over", async () => {
      const { browser, fields } = await toCallback(someone());
      await elapse(world.server, 11 * 60_000);
      expect(await enter(browser, fields)).toMatchObject({ failed: "expired" });
    });

    it("holds everything else an answer is held to", async () => {
      world.idp.signs = "none";
      expect(await world.signInFromThere(someone())).toMatchObject({ problem: "unsigned" });
      world.idp.behave();
      world.idp.say = { audiences: [["https://other.example.test"]] };
      expect(await world.signInFromThere(someone())).toMatchObject({ problem: "audience" });
      world.idp.say = { notOnOrAfter: Date.now() - 2 * 60_000 };
      expect(await world.signInFromThere(someone())).toMatchObject({ problem: "time" });
    });

    it("is limited by address, apart from sign-ins started here", async () => {
      const browser = world.browser();
      let failed: string | null = "";
      let tries = 0;
      const nothing = { SAMLResponse: encodeResponse("<a/>") };
      while (failed !== "rate-limited" && tries < 60) {
        ({ failed } = await enter(browser, nothing));
        tries++;
      }
      expect(tries).toBe(51);
      // Someone at the same address still signs in from Novi.
      expect(await world.signIn(someone(), { browser })).toMatchObject({ failed: null });
    });

    it("uses an answer up though the rules refuse its person", async () => {
      await world.change({ admission: { newPeople: "none" } });
      try {
        world.idp.approveAs(someone());
        const { fields } = formIn((await world.browser().visit(world.idp.startUrl)).body);
        expect(await enter(world.browser(), fields)).toMatchObject({ failed: "not-admitted" });
        expect(await enter(world.browser(), fields)).toMatchObject({ failed: "used" });
      } finally {
        await world.change({ admission: { newPeople: "anyone" } });
      }
    });
  });
});
