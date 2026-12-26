import {
  ADMIN_GROUP_ID,
  authRoutes,
  type FormValue,
  groupRoutes,
  meRoutes,
  signInProviderRoutes,
  signInSettingsRoutes,
  userRoutes,
} from "@novi/core";
import { and, eq } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import { deliveryPerson } from "../src/access/subscriptions.ts";
import { AGENT_TOKEN_PER_ADDRESS } from "../src/agents/mcp.ts";
import {
  accessTokens,
  auditEvents,
  identities,
  memberships,
  sessions,
  users,
} from "../src/db/schema.ts";
import { recoveryLink } from "../src/identity/accounts.ts";
import { loadUserSubject } from "../src/identity/subject.ts";
import { initializeMessage, makeToken, rawMcp, turnOnAgents } from "./support/agents.ts";
import { Browser } from "./support/browser.ts";
import { startTestProvider } from "./support/oidc-provider.ts";
import { changePerson, makeGroup, ORIGIN } from "./support/server.ts";
import {
  CLIENT_ID,
  CLIENT_SECRET,
  clientOf,
  person,
  type SsoWorld,
  ssoWorld,
} from "./support/sso.ts";
import { elapse } from "./support/time.ts";

/**
 * What the security review of sign-in found, each held: a provider's
 * deletion, turning off, or mappings never leave Novi without an
 * administrator who can sign in; sessions and identities end with what
 * granted them; a provider's subjects keep their meaning; addresses are
 * compared without look-alikes and an unverified one is proof of nothing;
 * numbers in claims travel exactly.
 */

const tokenOf = (url: string) => url.split("#token=")[1] ?? "";

async function auditOf(world: SsoWorld, action: string) {
  return world.server.services.db.select().from(auditEvents).where(eq(auditEvents.action, action));
}

/**
 * A world whose only other administrator is one only through the
 * provider: Bo, whose groups claim maps to Administrators, after Bo
 * deactivated the administrator who set Novi up.
 */
async function providerOnlyAdministrator() {
  const world = await ssoWorld({
    admission: { newPeople: "anyone" },
    groupMappings: [{ claim: "groups", value: "admins", groupId: ADMIN_GROUP_ID }],
    attributeMappings: [{ claim: "region", attribute: "region" }],
  });
  const bo = person("bo-1", {
    email: "bo@example.com",
    email_verified: true,
    groups: ["admins"],
    region: "EU",
  });
  const signedIn = await world.signIn(bo);
  expect((await signedIn.browser.ok(meRoutes.get, {})).isAdmin).toBe(true);
  const first = await world.admin.me();
  const read = await signedIn.browser.ok(userRoutes.get, { params: { id: first.user.id } });
  await signedIn.browser.ok(userRoutes.update, {
    params: { id: first.user.id },
    body: { revision: read.revision, active: false },
  });
  return { world, bo, browser: signedIn.browser, firstId: first.user.id };
}

describe("the last administrator who can sign in", () => {
  it("is never left behind by deleting, turning off, or unmapping the provider they come through", async () => {
    const { world, browser, firstId } = await providerOnlyAdministrator();
    try {
      const id = world.provider.id;
      const impact = await browser.ok(signInProviderRoutes.impact, { params: { id } });
      expect(impact.refused).toEqual({
        turnOff: "last-administrator",
        delete: "last-administrator",
      });

      const deleted = await browser.fails(signInProviderRoutes.delete, { params: { id } });
      expect(deleted.code).toBe("conflict");
      expect(deleted.message).toMatch(
        /^Deleting Acme would leave Novi with no administrator who can sign in\. First make someone/,
      );
      const off = await browser.fails(signInProviderRoutes.setEnabled, {
        params: { id },
        body: { enabled: false },
      });
      expect(off.message).toMatch(/^Turning Acme off would leave/);
      const current = await browser.ok(signInProviderRoutes.get, { params: { id } });
      const unmapped = await browser.fails(signInProviderRoutes.update, {
        params: { id },
        body: { revision: current.revision, groupMappings: [] },
      });
      expect(unmapped.message).toMatch(/^Mapping nothing to Administrators from Acme would leave/);
      const bo = (await browser.ok(meRoutes.get, {})).user;
      const disconnected = await browser.fails(userRoutes.disconnect, {
        params: { id: bo.id, providerId: id },
      });
      expect(disconnected.message).toMatch(/^Disconnecting .* from Acme would leave/);
      // Nothing changed: Bo is still an administrator, signed in, through an enabled provider.
      expect((await browser.ok(meRoutes.get, {})).isAdmin).toBe(true);
      expect((await browser.ok(signInProviderRoutes.get, { params: { id } })).enabled).toBe(true);

      // With the first administrator back, each goes through.
      await changePerson(clientOf(world.server, browser), firstId, { active: true });
      const after = await browser.ok(signInProviderRoutes.impact, { params: { id } });
      expect(after).toMatchObject({
        signedOut: 1,
        loseWayIn: 1,
        memberships: 1,
        groups: [{ id: ADMIN_GROUP_ID, name: "Administrators" }],
        attributes: 1,
        refused: { turnOff: null, delete: null },
      });
      await browser.ok(signInProviderRoutes.delete, { params: { id } });
      // Bo's session began through it, and ended with it.
      expect((await browser.call(meRoutes.get, {})).status).toBe(401);
      const removed = await auditOf(world, "group.remove-member");
      expect(removed).toContainEqual(
        expect.objectContaining({
          entityId: ADMIN_GROUP_ID,
          details: { userId: bo.id, providerId: id },
        }),
      );
    } finally {
      await world.stop();
    }
  });

  it("counts a password only while single sign-on is not required", async () => {
    const world = await ssoWorld({ admission: { newPeople: "anyone" } });
    try {
      const ada = await world.admin.me();
      // Ada signs in through the provider and requires single sign-on.
      await world.admin.ok(userRoutes.create, { body: { email: "x@example.com", name: "X" } });
      await world.change({
        admission: {
          newPeople: "none",
          domains: ["example.com"],
          existingAccounts: true,
          requiredClaim: null,
        },
      });
      const through = await world.signIn(
        person("ada-1", { email: ada.user.email, email_verified: true }),
      );
      expect(through.failed).toBeNull();
      const settings = await through.browser.ok(signInSettingsRoutes.get, {});
      await through.browser.ok(signInSettingsRoutes.update, {
        body: { revision: settings.revision, required: true },
      });
      // A second provider on, so requiring it does not hold this one; Ada's password no longer counts.
      const impact = await through.browser.ok(signInProviderRoutes.impact, {
        params: { id: world.provider.id },
      });
      expect(impact.refused.delete).toBe("required");
      expect(impact.loseWayIn).toBe(1);
      // Ada asks from the session she began through it, which either would end.
      expect(impact.endsYourSession).toBe(true);
    } finally {
      await world.stop();
    }
  });
});

describe("the recovery command", () => {
  it("makes its person an administrator when no administrator can sign in, and says so", async () => {
    const { world, bo, browser } = await providerOnlyAdministrator();
    try {
      const carl = await browser.ok(userRoutes.create, {
        body: { email: "carl@example.com", name: "Carl" },
      });
      const dan = await browser.ok(userRoutes.create, {
        body: { email: "dan@example.com", name: "Dan" },
      });
      // Bo's way in goes behind Novi's back (as by restoring an old backup): no administrator
      // can sign in, though Bo is still in Administrators and the first one is deactivated.
      await world.server.services.db.delete(identities);
      // Someone already in Administrators is not made one again.
      const forBo = await recoveryLink(world.server.services, String(bo.claims.email));
      expect(forBo.madeAdministrator).toBe(false);
      const forCarl = await recoveryLink(world.server.services, "CARL@example.com");
      expect(forCarl.madeAdministrator).toBe(true);
      const me = await world.server.client().ok(authRoutes.completeLink, {
        body: { token: tokenOf(forCarl.url), password: "a recovered password" },
      });
      expect(me).toMatchObject({ user: { id: carl.user.id }, isAdmin: true });
      const added = await auditOf(world, "group.add-member");
      expect(added).toContainEqual(
        expect.objectContaining({
          actorType: "system",
          entityId: ADMIN_GROUP_ID,
          details: { userId: carl.user.id, reason: "recovery" },
        }),
      );
      // Once an administrator can sign in, the command makes no one else one.
      const forDan = await recoveryLink(world.server.services, "dan@example.com");
      expect(forDan.madeAdministrator).toBe(false);
      const danMe = await world.server.client().ok(authRoutes.completeLink, {
        body: { token: tokenOf(forDan.url), password: "dan's own password" },
      });
      expect(danMe).toMatchObject({ user: { id: dan.user.id }, isAdmin: false });
    } finally {
      await world.stop();
    }
  });
});

describe("sessions and identities end with what granted them", () => {
  it("turning a provider off, or deleting it, signs out the people who came through it", async () => {
    const world = await ssoWorld({ admission: { newPeople: "anyone" } });
    try {
      const cy = await world.signIn(
        person("cy-1", { email: "cy@example.com", email_verified: true }),
      );
      const id = world.provider.id;
      expect(await world.admin.ok(signInProviderRoutes.impact, { params: { id } })).toMatchObject({
        signedOut: 1,
        endsYourSession: false,
      });
      await world.admin.ok(signInProviderRoutes.setEnabled, {
        params: { id },
        body: { enabled: false },
      });
      expect((await cy.browser.call(meRoutes.get, {})).status).toBe(401);
      // The administrator's password session is not the provider's.
      await world.admin.ok(meRoutes.get, {});
      await world.admin.ok(signInProviderRoutes.setEnabled, {
        params: { id },
        body: { enabled: true },
      });
      const again = await world.signIn(
        person("cy-1", { email: "cy@example.com", email_verified: true }),
      );
      await world.admin.ok(signInProviderRoutes.delete, { params: { id } });
      expect((await again.browser.call(meRoutes.get, {})).status).toBe(401);
      const left = await world.server.services.db
        .select({ id: sessions.id })
        .from(sessions)
        .where(eq(sessions.method, id));
      expect(left).toEqual([]);
    } finally {
      await world.stop();
    }
  });

  it("Disconnect removes one identity with the groups, attributes, and sessions it gave", async () => {
    const world = await ssoWorld({
      admission: { newPeople: "none", domains: ["example.com"], existingAccounts: true },
      attributeMappings: [{ claim: "region", attribute: "region" }],
    });
    try {
      const sales = await makeGroup(world.admin, "Sales");
      await world.change({ groupMappings: [{ claim: "groups", value: "sales", groupId: sales }] });
      const invited = await world.admin.ok(userRoutes.create, {
        body: {
          email: "dee@example.com",
          name: "Dee",
          groupIds: [sales],
          attributes: { team: "a" },
        },
      });
      const dee = person("dee-1", {
        email: "dee@example.com",
        email_verified: true,
        groups: ["sales"],
        region: "EU",
      });
      const signedIn = await world.signIn(dee);
      expect(signedIn.failed).toBeNull();
      const before = await world.admin.ok(userRoutes.get, { params: { id: invited.user.id } });
      expect(before.identities).toHaveLength(1);
      const after = await world.admin.ok(userRoutes.disconnect, {
        params: { id: invited.user.id, providerId: world.provider.id },
      });
      expect(after.identities).toEqual([]);
      // The membership the administrator gave stays; the provider's goes.
      expect(after.groups).toEqual([{ id: sales, name: "Sales", origins: [{ kind: "manual" }] }]);
      expect(after.attributes).toEqual({ team: "a" });
      expect(after.providedAttributes).toEqual({});
      expect(after.revision).toBeGreaterThan(before.revision);
      expect((await signedIn.browser.call(meRoutes.get, {})).status).toBe(401);
      const events = await auditOf(world, "identity.disconnect");
      expect(events.map((event) => event.entityId)).toEqual([invited.user.id]);
      expect(await auditOf(world, "group.remove-member")).toContainEqual(
        expect.objectContaining({
          entityId: sales,
          details: { userId: invited.user.id, providerId: world.provider.id },
        }),
      );
      // The next sign-in is decided as a first one: here it joins again by the verified address.
      const back = await world.signIn(dee);
      expect(back.failed).toBeNull();
      // Disconnecting someone who is not connected says so.
      await world.admin.ok(userRoutes.disconnect, {
        params: { id: invited.user.id, providerId: world.provider.id },
      });
      await world.admin.fails(
        userRoutes.disconnect,
        { params: { id: invited.user.id, providerId: world.provider.id } },
        "not-found",
      );
    } finally {
      await world.stop();
    }
  });

  it("a sign-in through a provider lasts its own lifetime, which a lower one shortens for sessions open", async () => {
    const world = await ssoWorld({ admission: { newPeople: "anyone" } });
    try {
      expect(world.provider.sessionHours).toBe(168);
      const week = await world.signIn(
        person("fay-1", { email: "fay@example.com", email_verified: true }),
      );
      // Sessions are timed on the database's clock: from when the database says Fay's began.
      const [began] = await world.server.services.db
        .select({ at: sessions.createdAt })
        .from(sessions)
        .where(eq(sessions.method, world.provider.id));
      const now = began?.at.getTime() ?? Number.NaN;
      const me = await week.browser.ok(meRoutes.get, {});
      expect(Date.parse(me.sessionExpiresAt) - now).toBe(168 * 60 * 60_000);
      await world.change({ sessionHours: 8 });
      const capped = await week.browser.ok(meRoutes.get, {});
      expect(Date.parse(capped.sessionExpiresAt) - now).toBe(8 * 60 * 60_000);
      // The administrator's password session is not the provider's.
      expect(
        Date.parse((await world.admin.ok(meRoutes.get, {})).sessionExpiresAt) - now,
      ).toBeGreaterThan(8 * 60 * 60_000);
      await elapse(world.server, 8 * 60 * 60_000);
      expect((await week.browser.call(meRoutes.get, {})).status).toBe(401);
    } finally {
      await world.stop();
    }
  });
});

describe("whose subjects a provider's identities are", () => {
  it("keeps its issuer and client while anyone has an identity there", async () => {
    const world = await ssoWorld({ admission: { newPeople: "anyone" } });
    const second = await startTestProvider({
      clients: [
        {
          clientId: CLIENT_ID,
          clientSecret: CLIENT_SECRET,
          redirectUris: [`${ORIGIN}/auth/oidc/callback`],
        },
      ],
    });
    try {
      const settings = { issuer: world.idp.issuer, clientId: CLIENT_ID };
      // Before anyone signs in, it may point anywhere, for a secret entered for there.
      await world.change({
        settings: { ...settings, issuer: second.issuer, clientSecret: CLIENT_SECRET },
      });
      await world.change({ settings: { ...settings, clientSecret: CLIENT_SECRET } });
      await world.signIn(person("1001", { email: "dee@example.com", email_verified: true }));
      const update = (changed: Record<string, string>) =>
        world.admin.call(signInProviderRoutes.update, {
          params: { id: world.provider.id },
          body: { revision: world.provider.revision, settings: { ...settings, ...changed } },
        });
      const issuer = await update({ issuer: second.issuer });
      expect(issuer.status).toBe(409);
      expect(JSON.stringify(issuer.body)).toContain(
        "One person signs in through Acme as who its issuer says, so it does not change. To use another, add a new provider",
      );
      expect((await update({ clientId: "another-client" })).status).toBe(409);
      // A new secret is not who anyone is.
      expect((await update({ clientSecret: "a newer secret" })).status).toBe(200);
      // Someone else at the other issuer with the same subject is no one here.
      second.approveAs(person("1001", { email: "mallory@elsewhere.org", email_verified: false }));
      const browser = new Browser(world.server);
      const { redirectUrl } = await browser.ok(authRoutes.startProvider, {
        params: { id: world.provider.id },
        body: {},
      });
      expect(new URL(redirectUrl).origin).toBe(new URL(world.idp.issuer).origin);
    } finally {
      await second.close();
      await world.stop();
    }
  });
});

describe("where a client secret goes", () => {
  it("is where it was entered for: another issuer asks for it again, and is never sent the stored one", async () => {
    const world = await ssoWorld({ admission: { newPeople: "anyone" } });
    const other = await startTestProvider({
      clients: [
        {
          clientId: CLIENT_ID,
          clientSecret: "for the other issuer",
          redirectUris: [`${ORIGIN}/auth/oidc/callback`],
        },
      ],
    });
    other.approveAs(person("2001", { email: "dee@example.com", email_verified: true }));
    try {
      const settings = { issuer: other.issuer, clientId: CLIENT_ID };
      const { id, revision } = world.provider;
      const save = (changed: FormValue) =>
        world.admin.call(signInProviderRoutes.update, {
          params: { id },
          body: { revision, settings: { ...settings, ...changed } },
        });
      const check = (changed: FormValue) =>
        world.admin.ok(signInProviderRoutes.check, {
          body: { type: "oidc", settings: { ...settings, ...changed }, saved: { id, revision } },
        });

      const refused = await save({});
      expect(refused.status).toBe(400);
      expect(JSON.stringify(refused.body)).toMatch(
        /The issuer changed\. Enter the client secret again/,
      );
      expect(await check({})).toEqual({
        ok: false,
        problem: expect.stringMatching(/Enter the client secret again/),
      });
      expect(other.requests).toEqual([]);
      const kept = await world.admin.ok(signInProviderRoutes.get, { params: { id } });
      expect(kept.settings.issuer).toBe(world.idp.issuer);

      // Entered again, it goes there, and the stored one never did.
      expect(await check({ clientSecret: "for the other issuer" })).toEqual({ ok: true });
      expect((await save({ clientSecret: "for the other issuer" })).status).toBe(200);
      const browser = new Browser(world.server);
      const { redirectUrl } = await browser.ok(authRoutes.startProvider, {
        params: { id },
        body: {},
      });
      expect(new URL(redirectUrl).origin).toBe(new URL(other.issuer).origin);
      await browser.follow(redirectUrl);
      expect((await browser.ok(meRoutes.get, {})).user.email).toBe("dee@example.com");
      expect(other.exchanges).toEqual({ ok: 1, refused: 0 });
      expect(other.secrets).toEqual(["for the other issuer"]);
    } finally {
      await other.close();
      await world.stop();
    }
  });
});

describe("addresses", () => {
  it("joins an account only by its own address: no look-alike letters, and no claim that is not plainly verified", async () => {
    const world = await ssoWorld({
      admission: { newPeople: "none", domains: ["example.com"], existingAccounts: true },
    });
    try {
      let n = 0;
      const tries: [string, unknown, unknown, boolean][] = [
        ["upper case", "KATE@EXAMPLE.COM", true, true],
        ["the Kelvin sign for K (U+212A)", "Kate@example.com", true, false],
        ["the Kelvin sign in the domain", "kate@example.Kom", true, false],
        ["a dotless i (U+0131)", "katıe@example.com", true, false],
        ["fullwidth letters", "ｋａｔｅ@example.com", true, false],
        ["blanks around", " kate@example.com ", true, false],
        ["a sub-address", "kate+x@example.com", true, false],
        ["a trailing dot", "kate@example.com.", true, false],
        ["verified as the text true", "kate@example.com", "true", true],
        ["verified as the text TRUE", "kate@example.com", "TRUE", false],
        ["verified as the number 1", "kate@example.com", 1, false],
        ["verified as the text yes", "kate@example.com", "yes", false],
        ["verified as a list holding true", "kate@example.com", [true], false],
        ["the address as a list", ["kate@example.com"], true, false],
      ];
      for (const [name, claimed, verified, joins] of tries) {
        n += 1;
        const target = `kate${n}@example.com`;
        const invited = await world.admin.ok(userRoutes.create, {
          body: { email: target, name: `Kate ${n}` },
        });
        const email = Array.isArray(claimed)
          ? [target]
          : String(claimed).replace(/(ate|ATE|ｔｅ|tıe)@/, `$1${n}@`);
        const result = await world.signIn(person(`kate-${n}`, { email, email_verified: verified }));
        const landed =
          result.failed === null ? (await result.browser.ok(meRoutes.get, {})).user.id : null;
        expect({ name, joined: landed === invited.user.id }).toEqual({ name, joined: joins });
        if (!joins)
          expect({ name, failed: result.failed }).toEqual({ name, failed: "not-admitted" });
      }
    } finally {
      await world.stop();
    }
  });

  it("takes an unverified address as proof of nothing: shown so, and giving way to its owner", async () => {
    const world = await ssoWorld({ admission: { newPeople: "anyone" } });
    try {
      const squatter = await world.signIn(
        person("squatter-1", { email: "ceo@example.com", email_verified: false, name: "The CEO" }),
      );
      expect(squatter.failed).toBeNull();
      const squatterId = (await squatter.browser.ok(meRoutes.get, {})).user.id;
      const listed = await world.admin.ok(userRoutes.list, { query: { q: "ceo@" } });
      expect(listed.users.map((user) => [user.email, user.emailVerified])).toEqual([
        ["ceo@example.com", false],
      ]);
      // No link is made for it: it is no one's address to sign in with.
      await world.admin.fails(userRoutes.passwordReset, { params: { id: squatterId } }, "conflict");
      // The real owner is invited: the address is theirs.
      const owner = await world.admin.ok(userRoutes.create, {
        body: { email: "ceo@example.com", name: "The real CEO" },
      });
      expect(owner.user.emailVerified).toBe(true);
      await world.server.client().ok(authRoutes.completeLink, {
        body: { token: tokenOf(owner.invitation?.url ?? ""), password: "the ceo's password" },
      });
      const byPassword = await world.server.client().ok(authRoutes.signIn, {
        body: { email: "CEO@example.com", password: "the ceo's password" },
      });
      expect(byPassword.user.id).toBe(owner.user.id);
      // The squatter keeps signing in through its identity, with the address still unverified.
      const back = await world.signIn(
        person("squatter-1", { email: "ceo@example.com", email_verified: false }),
      );
      expect((await back.browser.ok(meRoutes.get, {})).user.id).toBe(squatterId);
      const both = await world.admin.ok(userRoutes.list, { query: { q: "ceo@" } });
      expect(both.users.map((user) => [user.id, user.emailVerified]).sort()).toEqual(
        [
          [owner.user.id, true],
          [squatterId, false],
        ].sort(),
      );
    } finally {
      await world.stop();
    }
  });

  it("lets the real owner's verified sign-in in, beside an unverified one of the same address", async () => {
    const world = await ssoWorld({ admission: { newPeople: "anyone" } });
    try {
      await world.signIn(person("squatter-2", { email: "cfo@example.com", email_verified: false }));
      const real = await world.signIn(
        person("real-cfo", { email: "cfo@example.com", email_verified: true }),
      );
      expect(real.failed).toBeNull();
      const me = await real.browser.ok(meRoutes.get, {});
      const shown = await world.admin.ok(userRoutes.get, { params: { id: me.user.id } });
      expect(shown.emailVerified).toBe(true);
    } finally {
      await world.stop();
    }
  });

  it("takes a provider's addresses at named domains as verified when its rules vouch and it says nothing", async () => {
    const world = await ssoWorld({
      admission: { newPeople: "domains", domains: ["corp.example"], existingAccounts: true },
    });
    try {
      // Entra ID says nothing of verification: without vouching, nobody new gets in.
      const silent = person("entra-1", { email: "ann@corp.example" });
      expect((await world.signIn(silent)).failed).toBe("not-admitted");
      const invited = await world.admin.ok(userRoutes.create, {
        body: { email: "ben@corp.example", name: "Ben" },
      });
      await world.change({
        admission: {
          newPeople: "domains",
          domains: ["corp.example"],
          existingAccounts: true,
          requiredClaim: null,
          vouches: true,
        },
      });
      const ann = await world.signIn(silent);
      expect(ann.failed).toBeNull();
      const annId = (await ann.browser.ok(meRoutes.get, {})).user.id;
      expect((await world.admin.ok(userRoutes.get, { params: { id: annId } })).emailVerified).toBe(
        true,
      );
      const ben = await world.signIn(person("entra-2", { email: "ben@corp.example" }));
      expect((await ben.browser.ok(meRoutes.get, {})).user.id).toBe(invited.user.id);
      // A provider that says an address is not verified is not overruled, and another domain is not vouched for.
      expect(
        (await world.signIn(person("entra-3", { email: "cy@corp.example", email_verified: false })))
          .failed,
      ).toBe("not-admitted");
      expect((await world.signIn(person("entra-4", { email: "dee@other.example" }))).failed).toBe(
        "not-admitted",
      );
    } finally {
      await world.stop();
    }
  });

  it("verifies an unverified account's address when its provider later vouches for it", async () => {
    const world = await ssoWorld({ admission: { newPeople: "anyone" } });
    try {
      const who = person("later-1", { email: "eve@corp.example" });
      const first = await world.signIn(who);
      const id = (await first.browser.ok(meRoutes.get, {})).user.id;
      const db = world.server.services.db;
      const recipient = await loadUserSubject(db, id, null);
      if (!recipient) throw new Error();
      expect((await deliveryPerson(db, recipient))?.address).toBeNull();
      expect((await world.admin.ok(userRoutes.get, { params: { id } })).emailVerified).toBe(false);
      await world.change({
        admission: {
          newPeople: "anyone",
          domains: ["corp.example"],
          existingAccounts: false,
          requiredClaim: null,
          vouches: true,
        },
      });
      await world.signIn(who);
      expect((await deliveryPerson(db, recipient))?.address).toBe("eve@corp.example");
      expect((await world.admin.ok(userRoutes.get, { params: { id } })).emailVerified).toBe(true);
    } finally {
      await world.stop();
    }
  });

  it("refuses an address the invitation schema refuses, and takes hidden characters out of names", async () => {
    const world = await ssoWorld({ admission: { newPeople: "anyone" } });
    try {
      const odd = await world.signIn(
        person("odd-1", { email: '<img/src=x>@"onerror=alert(1)', email_verified: true }),
      );
      expect(odd.failed).toBe("no-email");
      const named = await world.signIn(
        person("odd-2", {
          email: "odd@example.com",
          email_verified: true,
          name: "Mallory ‮gnp.exe‬ ⁦x⁩\u200B\u2028y",
        }),
      );
      expect((await named.browser.ok(meRoutes.get, {})).user.name).toBe("Mallory gnp.exe x y");
    } finally {
      await world.stop();
    }
  });

  it("says the same to someone whose address has an account as to someone whose has none", async () => {
    const world = await ssoWorld({ admission: { newPeople: "none" } });
    try {
      await world.admin.ok(userRoutes.create, { body: { email: "has@example.com", name: "Has" } });
      const has = await world.signIn(
        person("p-1", { email: "has@example.com", email_verified: true }),
      );
      const none = await world.signIn(
        person("p-2", { email: "none@example.com", email_verified: true }),
      );
      expect(has.failed).toBe("not-admitted");
      expect(none.failed).toBe("not-admitted");
      expect(`${has.url.pathname}${has.url.search}`).toBe(`${none.url.pathname}${none.url.search}`);
    } finally {
      await world.stop();
    }
  });
});

describe("what a provider gives", () => {
  const raw = (digits: string) =>
    (JSON as unknown as { rawJSON(text: string): unknown }).rawJSON(digits);

  it("keeps a whole number no double holds as its digits, from the ID token and from user information", async () => {
    const world = await ssoWorld({
      admission: { newPeople: "anyone" },
      attributeMappings: [
        { claim: "account", attribute: "account" },
        { claim: "employee", attribute: "employee" },
        { claim: "small", attribute: "small" },
      ],
    });
    try {
      const who = {
        ...person("num-1", {
          email: "num@example.com",
          email_verified: true,
          account: raw("12345678901234567890"),
          small: 42,
        }),
        userinfo: { employee: raw("-9007199254740993") },
      };
      const result = await world.signIn(who);
      const me = await result.browser.ok(meRoutes.get, {});
      expect(me.user.attributes).toEqual({
        account: "12345678901234567890",
        employee: "-9007199254740993",
        small: 42,
      });
    } finally {
      await world.stop();
    }
  });
});

describe("links", () => {
  it("end when their person is deactivated, and stay ended after reactivation", async () => {
    const world = await ssoWorld({});
    try {
      const made = await world.admin.ok(userRoutes.create, {
        body: { email: "eve@example.com", name: "Eve" },
      });
      await changePerson(world.admin, made.user.id, { active: false });
      await changePerson(world.admin, made.user.id, { active: true });
      await world.server
        .client()
        .fails(
          authRoutes.completeLink,
          { body: { token: tokenOf(made.invitation?.url ?? ""), password: "a good password" } },
          "not-found",
        );
    } finally {
      await world.stop();
    }
  });
});

describe("the binding cookie", () => {
  it("is __Host- over HTTPS, so a cookie a sibling host could set is not taken", async () => {
    const SITE = "https://bi.example.test";
    const world = await ssoWorld({
      admission: { newPeople: "anyone" },
      env: { NOVI_SITE_URL: SITE },
      redirectUris: [`${SITE}/auth/oidc/callback`],
    });
    try {
      const peer = { incoming: { socket: { remoteAddress: "203.0.113.77" } } };
      const start = await world.server.app.request(
        `/api/v1/auth/providers/${world.provider.id}/start`,
        {
          method: "POST",
          headers: { origin: SITE, "x-novi-request": "1", "content-type": "application/json" },
          body: "{}",
        },
        peer,
      );
      const [binding = ""] = start.headers.getSetCookie();
      expect(binding).toMatch(
        /^__Host-novi_sign_in_[0-9a-f]{16}=[^;]+; Max-Age=600; Path=\/; HttpOnly; Secure; SameSite=Lax$/,
      );
      expect(binding).not.toMatch(/domain=/i);
      world.idp.approveAs(
        person("attacker", { email: "attacker@example.com", email_verified: true }),
      );
      const { redirectUrl } = (await start.json()) as { redirectUrl: string };
      const atProvider = await fetch(redirectUrl, { redirect: "manual" });
      const callback = new URL(atProvider.headers.get("location") ?? "");
      const [name = "", value = ""] = (binding.split(";")[0] ?? "").split("=");
      // What a sibling host can set for the parent domain: the same value under the old prefix.
      const planted = await world.server.app.request(
        `${callback.pathname}${callback.search}`,
        { method: "GET", headers: { cookie: `${name.replace("__Host-", "__Secure-")}=${value}` } },
        peer,
      );
      expect(planted.headers.get("location")).toMatch(/failed=other-browser/);
      expect(
        planted.headers
          .getSetCookie()
          .some((cookie) => cookie.includes("novi_session=") && !cookie.includes("Max-Age=0")),
      ).toBe(false);
      // The browser's own cookie, as the browser sends it back, completes the sign-in.
      const own = await world.server.app.request(
        `${callback.pathname}${callback.search}`,
        { method: "GET", headers: { cookie: `${name}=${value}` } },
        peer,
      );
      expect(own.headers.get("location")).toBe("/");
      expect(
        own.headers.getSetCookie().some((cookie) => cookie.startsWith("__Host-novi_session=")),
      ).toBe(true);
    } finally {
      await world.stop();
    }
  });

  it("is set for the whole site without a prefix over plain http", async () => {
    const world = await ssoWorld({ admission: { newPeople: "anyone" } });
    try {
      const browser = new Browser(world.server);
      await browser.ok(authRoutes.startProvider, { params: { id: world.provider.id }, body: {} });
      const [name] = browser.cookies("novi_sign_in_");
      expect(name).toMatch(/^novi_sign_in_[0-9a-f]{16}$/);
      expect(browser.jar.get(name ?? "")?.path).toBe("/");
    } finally {
      await world.stop();
    }
  });
});

describe("groups' members", () => {
  it("show whether a member's address is verified", async () => {
    const world = await ssoWorld({ admission: { newPeople: "anyone" } });
    try {
      const sales = await makeGroup(world.admin, "Sales");
      const someone = await world.signIn(person("m-1", { email: "m@example.com" }));
      const id = (await someone.browser.ok(meRoutes.get, {})).user.id;
      await world.admin.ok(groupRoutes.addMember, { params: { id: sales, userId: id } });
      const { members } = await world.admin.ok(groupRoutes.members, { params: { id: sales } });
      expect(members.map((member) => member.user.emailVerified)).toEqual([false]);
      const row = await world.server.services.db
        .select({ verified: users.emailVerified })
        .from(users)
        .where(and(eq(users.id, id), eq(users.emailVerified, false)));
      expect(row).toHaveLength(1);
      void memberships;
    } finally {
      await world.stop();
    }
  });
});

/**
 * A token for agents is its person's standing permission: it acts only while
 * they could sign in at all, and once an administrator ends their sessions,
 * only after they sign in again.
 */
describe("tokens for agents", () => {
  async function acts(world: SsoWorld, secret: string): Promise<boolean> {
    const response = await rawMcp(world.server, {
      body: initializeMessage(),
      headers: { authorization: `Bearer ${secret}` },
    });
    if (response.status !== 200 && response.status !== 401) {
      throw new Error(`The endpoint answered ${response.status}.`);
    }
    return response.status === 200;
  }

  const minute = (world: SsoWorld) => elapse(world.server, 60_000);

  async function withPassword(world: SsoWorld, email: string) {
    const client = await world.server.addUser(world.admin, {
      email,
      name: email.split("@")[0] ?? "",
    });
    const id = (await client.me()).user.id;
    const signInAgain = async () => {
      await minute(world);
      await client.ok(authRoutes.signIn, { body: { email, password: "a good password" } });
    };
    return { client, id, signInAgain };
  }

  it("are refused by address when not valid, an IPv6 address as its /64, and a live one never", async () => {
    const world = await ssoWorld();
    try {
      await turnOnAgents(world.admin);
      const ann = await withPassword(world, "ann@example.com");
      const token = await makeToken(ann.client, []);
      const from = (ip: string, secret: string) =>
        rawMcp(world.server, {
          body: initializeMessage(),
          headers: { authorization: `Bearer ${secret}` },
          ip,
        });
      for (let i = 0; i < AGENT_TOKEN_PER_ADDRESS.max; i++) {
        expect((await from(`2001:db8:1:2::${(i + 1).toString(16)}`, "novi_pat_junk")).status).toBe(
          401,
        );
      }
      expect((await from("2001:db8:1:2:ffff::1", "novi_pat_junk")).status).toBe(429);
      expect((await from("2001:db8:1:2:ffff::1", token.secret)).status).toBe(200);
      expect((await from("2001:db8:1:3::1", "novi_pat_junk")).status).toBe(401);
    } finally {
      await world.stop();
    }
  }, 120_000);

  it("die with their person's deactivation, and stay dead after reactivation", async () => {
    const world = await ssoWorld();
    try {
      await turnOnAgents(world.admin);
      const ann = await withPassword(world, "ann@example.com");
      const token = await makeToken(ann.client, []);
      expect(await acts(world, token.secret)).toBe(true);
      await changePerson(world.admin, ann.id, { active: false });
      expect(await acts(world, token.secret)).toBe(false);
      await changePerson(world.admin, ann.id, { active: true });
      await ann.signInAgain();
      expect(await acts(world, token.secret)).toBe(false);
      const [row] = await world.server.services.db
        .select()
        .from(accessTokens)
        .where(eq(accessTokens.id, token.id));
      expect(row?.revokedBy).toBe((await world.admin.me()).user.id);
    } finally {
      await world.stop();
    }
  });

  it("stop when an administrator signs their person out everywhere, until they sign in again", async () => {
    const world = await ssoWorld();
    try {
      await turnOnAgents(world.admin);
      const ann = await withPassword(world, "ann@example.com");
      const token = await makeToken(ann.client, []);
      await minute(world);
      await world.admin.ok(userRoutes.signOutEverywhere, { params: { id: ann.id } });
      expect(await acts(world, token.secret)).toBe(false);
      await ann.signInAgain();
      expect(await acts(world, token.secret)).toBe(true);
      // Changing her password, or signing out everywhere herself, while she keeps her tokens, ends
      // her sessions and not her tokens (`own-account.test.ts` holds the revoking that is the default).
      await minute(world);
      await ann.client.ok(meRoutes.changePassword, {
        body: {
          currentPassword: "a good password",
          newPassword: "another good password",
          revokeTokens: false,
        },
      });
      expect(await acts(world, token.secret)).toBe(true);
      await minute(world);
      await ann.client.ok(authRoutes.signOutEverywhere, { body: { revokeTokens: false } });
      expect(await acts(world, token.secret)).toBe(true);
    } finally {
      await world.stop();
    }
  });

  it("stop with their person's only way in, and after turning it off until they sign in again", async () => {
    const world = await ssoWorld({ admission: { newPeople: "anyone" } });
    try {
      await turnOnAgents(world.admin);
      const id = world.provider.id;
      const cyAtAcme = person("cy-1", { email: "cy@example.com", email_verified: true });
      const cy = await world.signIn(cyAtAcme);
      const cyId = (await cy.browser.ok(meRoutes.get, {})).user.id;
      const token = await makeToken(clientOf(world.server, cy.browser), []);
      expect(await acts(world, token.secret)).toBe(true);

      await minute(world);
      await world.admin.ok(signInProviderRoutes.setEnabled, {
        params: { id },
        body: { enabled: false },
      });
      expect(await acts(world, token.secret)).toBe(false);
      await world.admin.ok(signInProviderRoutes.setEnabled, {
        params: { id },
        body: { enabled: true },
      });
      // Signed out by an administrator and not signed in since.
      expect(await acts(world, token.secret)).toBe(false);
      await minute(world);
      expect((await world.signIn(cyAtAcme, { browser: cy.browser })).failed).toBeNull();
      expect(await acts(world, token.secret)).toBe(true);

      // Disconnected, Cy has no way in at all, and the token is revoked.
      await minute(world);
      await world.admin.ok(userRoutes.disconnect, { params: { id: cyId, providerId: id } });
      expect(await acts(world, token.secret)).toBe(false);

      // Deleting the provider ends Dee's only way in. She signed out first, so it ends no
      // session of hers: losing her way in alone stops the token.
      const dee = await world.signIn(
        person("dee-1", { email: "dee@example.com", email_verified: true }),
      );
      const deeClient = clientOf(world.server, dee.browser);
      const deeToken = await makeToken(deeClient, []);
      await deeClient.ok(authRoutes.signOut, {});
      expect(await acts(world, deeToken.secret)).toBe(true);
      await world.admin.ok(signInProviderRoutes.delete, { params: { id } });
      expect(await acts(world, deeToken.secret)).toBe(false);
    } finally {
      await world.stop();
    }
  });

  it("are revoked for good by Disconnect, and only its person's, and only when it goes through", async () => {
    const world = await ssoWorld({
      admission: { newPeople: "none", domains: ["example.com"], existingAccounts: true },
    });
    try {
      await turnOnAgents(world.admin);
      const adminId = (await world.admin.me()).user.id;
      const ann = await withPassword(world, "ann@example.com");
      const bea = await withPassword(world, "bea@example.com");
      for (const [sub, email] of [
        ["ann-1", "ann@example.com"],
        ["bea-1", "bea@example.com"],
      ] as const) {
        const joined = await world.signIn(person(sub, { email, email_verified: true }));
        expect(joined.failed).toBeNull();
      }
      const annToken = await makeToken(ann.client, []);
      const beaToken = await makeToken(bea.client, []);
      const providerId = world.provider.id;
      // Who asks to disconnect whom, the answer, and whether Ann's and Bea's tokens act after.
      const table = [
        { who: "Bea, not an administrator", by: bea.client, of: ann.id, answer: 403, ann: true },
        {
          who: "an administrator, someone not connected",
          by: world.admin,
          of: adminId,
          answer: 404,
          ann: true,
        },
        { who: "an administrator, Ann", by: world.admin, of: ann.id, answer: 200, ann: false },
      ];
      for (const row of table) {
        await minute(world);
        const answer = await row.by.call(userRoutes.disconnect, {
          params: { id: row.of, providerId },
        });
        const after = [await acts(world, annToken.secret), await acts(world, beaToken.secret)];
        expect([row.who, answer.status, ...after]).toEqual([row.who, row.answer, row.ann, true]);
      }
      // Revoked, not paused: Ann signing in again does not bring it back.
      await ann.signInAgain();
      expect(await acts(world, annToken.secret)).toBe(false);
      const [revoked] = await world.server.services.db
        .select({ revokedBy: accessTokens.revokedBy })
        .from(accessTokens)
        .where(eq(accessTokens.id, annToken.id));
      expect(revoked?.revokedBy).toBe(adminId);
      const events = await auditOf(world, "identity.disconnect");
      expect(events.map((event) => [event.entityId, event.details.tokensRevoked])).toEqual([
        [ann.id, 1],
      ]);

      // A token Ann makes herself after goes on, and goes on when single sign-on is required.
      const later = await makeToken(ann.client, []);
      expect(await acts(world, later.secret)).toBe(true);
      const ada = await world.signIn(
        person("ada-1", { email: "admin@example.com", email_verified: true }),
      );
      expect(ada.failed).toBeNull();
      const settings = await ada.browser.ok(signInSettingsRoutes.get, {});
      await ada.browser.ok(signInSettingsRoutes.update, {
        body: { revision: settings.revision, required: true },
      });
      expect(await acts(world, later.secret)).toBe(true);
    } finally {
      await world.stop();
    }
  });
});

it("requires a verified assertion even when an administrator reserved the provider address", async () => {
  const world = await ssoWorld({ admission: { newPeople: "anyone" } });
  try {
    const first = await world.signIn(
      person("linked", { email: "old@corp.example", email_verified: true }),
    );
    const id = (await first.browser.ok(meRoutes.get, {})).user.id;
    const email = "edited@corp.example";
    await changePerson(world.admin, id, { email });
    const db = world.server.services.db;
    const subject = await loadUserSubject(db, id, null);
    if (!subject) throw new Error();
    for (const [asserted, verified, expected] of [
      ["old@corp.example", true, null],
      [email, false, null],
      [email, true, email],
    ] as const) {
      const next = await world.signIn(
        person("linked", { email: asserted, email_verified: verified }),
      );
      expect(next.failed).toBeNull();
      expect((await deliveryPerson(db, subject))?.address).toBe(expected);
    }
  } finally {
    await world.stop();
  }
});

it.each(["setup", "invited", "edited", "provider"] as const)(
  "binds a delivery address from %s to the evidence presented next",
  async (origin) => {
    for (const proof of ["password reset", "recovery", "provider"] as const) {
      const world = await ssoWorld({
        admission: { newPeople: "anyone", domains: ["example.com"], existingAccounts: true },
      });
      const { admin, server } = world;
      try {
        const email = origin === "setup" ? "admin@example.com" : "reader@example.com";
        const assertion = () => world.signIn(person("reader", { email, email_verified: true }));
        let id: string;
        if (origin === "setup") id = (await admin.me()).user.id;
        else if (origin === "provider")
          id = (await (await assertion()).browser.ok(meRoutes.get, {})).user.id;
        else {
          const made = await admin.ok(userRoutes.create, {
            body: { name: "Reader", email: origin === "edited" ? "first@example.com" : email },
          });
          id = made.user.id;
          if (origin === "edited") await changePerson(admin, id, { email });
        }
        const db = server.services.db;
        const destination = async () => {
          const subject = await loadUserSubject(db, id, null);
          if (!subject) throw new Error();
          return (await deliveryPerson(db, subject))?.address;
        };
        const initial = origin === "setup" || origin === "provider" ? email : null;
        expect(await destination(), proof).toBe(initial);
        if (proof === "provider") {
          const result = await assertion();
          expect(result.failed).toBeNull();
          expect((await result.browser.ok(meRoutes.get, {})).user.id).toBe(id);
        } else {
          const link =
            proof === "recovery"
              ? await recoveryLink(server.services, email)
              : await admin.ok(userRoutes.passwordReset, { params: { id } });
          const password = "a safe example passphrase";
          await server
            .client()
            .ok(authRoutes.completeLink, { body: { token: tokenOf(link.url), password } });
          expect(await destination(), proof).toBe(initial);
          await server.client().ok(authRoutes.signIn, { body: { email, password } });
        }
        expect(await destination(), proof).toBe(email);
      } finally {
        await world.stop();
      }
    }
  },
  60000,
);
