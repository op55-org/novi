import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { sqliteDriver } from "@novi/connectors";
import {
  ADMIN_GROUP_ID,
  attr,
  call,
  col,
  datasourceRoutes,
  EVERYONE_GROUP_ID,
  meRoutes,
  metadataRoutes,
  permissionRoutes,
  resultRows,
  runRoutes,
  type SignInFailure,
  signInProviderRoutes,
  userRoutes,
} from "@novi/core";
import { sqlite } from "@novi/sql";
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { auditEvents, users } from "../src/db/schema.ts";
import { loadUserSubject } from "../src/identity/subject.ts";
import type { Browser } from "./support/browser.ts";
import type { TestPerson } from "./support/oidc-provider.ts";
import { runResult } from "./support/sample-world.ts";
import { makeGroup } from "./support/server.ts";
import { clientOf, person, type SsoWorld, ssoWorld } from "./support/sso.ts";

/**
 * Who gets in through a provider, and what it gives them: identities,
 * joining an existing account by a verified address, admission of new
 * people, groups, and attributes (which row policies read, so they are
 * tested as security data).
 */

let world: SsoWorld;
let n = 0;

beforeAll(async () => {
  world = await ssoWorld();
});
afterAll(() => world.stop());

const verified = (email: string, claims: Record<string, unknown> = {}): TestPerson =>
  person(`sub-${++n}`, { email, email_verified: true, name: `Someone ${n}`, ...claims });

async function revisionOf(userId: string): Promise<number> {
  const [row] = await world.server.services.db
    .select({ revision: users.revision })
    .from(users)
    .where(eq(users.id, userId));
  return row?.revision ?? 0;
}

async function count(table: "users" | "identities"): Promise<number> {
  const result = await world.server.services.db.execute(
    sql.raw(`select count(*)::int as n from ${table}`),
  );
  return Number((result as unknown as { rows: { n: number }[] }).rows[0]?.n ?? 0);
}

/**
 * What a refusal was, as the server logged it. The person who tried is
 * told `not-admitted` for every refusal by the provider's rules, so the
 * words never say whether an account has their address.
 */
function refusedAs(result: { failed: string | null }): string | null {
  if (result.failed === null) return null;
  expect(result.failed).not.toBe("account-exists");
  const logged = world.server.logs.lines.filter(
    (line) => line.msg === "A sign-in through a provider was refused by its rules.",
  );
  const told = ["not-admitted"].includes(result.failed) ? logged.at(-1)?.failure : result.failed;
  return typeof told === "string" ? told : null;
}

async function invite(email: string, groupIds: string[] = []) {
  const made = await world.admin.ok(userRoutes.create, {
    body: { email, name: `Invited ${email}`, groupIds },
  });
  return made.user;
}

describe("an address that belongs to an account", () => {
  const joinRules = {
    newPeople: "none" as const,
    domains: ["example.com"],
    existingAccounts: true,
  };

  it("is refused while the provider does not let existing accounts join", async () => {
    await world.change({
      admission: { newPeople: "anyone", domains: [], requiredClaim: null, existingAccounts: false },
    });
    const invited = await invite("taken@example.com");
    const before = await count("identities");
    const result = await world.signIn(verified("taken@example.com"));
    expect(result.failed).toBe("not-admitted");
    expect(refusedAs(result)).toBe("account-exists");
    expect(await count("identities")).toBe(before);
    expect(await revisionOf(invited.id)).toBe(invited.revision);
  });

  // An address that is not verified is proof of nothing: it finds no account to join.
  const refusals: [string, () => TestPerson, SignInFailure][] = [
    [
      "an address the provider does not say is verified",
      () => person(`sub-${++n}`, { email: "unverified@example.com", email_verified: false }),
      "not-admitted",
    ],
    [
      "an address whose verification is not said at all",
      () => person(`sub-${++n}`, { email: "silent@example.com" }),
      "not-admitted",
    ],
    [
      "a domain the provider does not name",
      () => verified("someone@elsewhere.org"),
      "domain-not-named",
    ],
  ];
  it.each(refusals)("joins nothing for %s", async (_name, who, failure) => {
    await world.change({ admission: { ...joinRules, requiredClaim: null } });
    const subject = who();
    await invite(String(subject.claims.email));
    const before = await count("identities");
    const result = await world.signIn(subject);
    expect(result.failed).toBe("not-admitted");
    expect(refusedAs(result)).toBe(failure);
    expect(await count("identities")).toBe(before);
  });

  it("joins the account when the provider lets it, says the address is verified, and names its domain", async () => {
    await world.change({ admission: { ...joinRules, requiredClaim: null } });
    const group = await makeGroup(world.admin, "Invited before");
    const invited = await invite("joiner@example.com", [group]);
    const result = await world.signIn(verified("joiner@example.com"));
    expect(result.failed).toBeNull();
    const me = await result.browser.ok(meRoutes.get, {});
    expect(me.user.id).toBe(invited.id);
    // The groups an administrator chose before are kept.
    expect(me.groups.map((each) => each.id)).toContain(group);
    expect(await revisionOf(invited.id)).toBeGreaterThan(invited.revision);
    const joins = await world.server.services.db
      .select()
      .from(auditEvents)
      .where(eq(auditEvents.action, "identity.join"));
    expect(joins.some((event) => event.entityId === invited.id)).toBe(true);
  });

  it("does not join an account that already has an identity at the provider", async () => {
    await world.change({ admission: { ...joinRules, requiredClaim: null } });
    await invite("twice@example.com");
    expect((await world.signIn(verified("twice@example.com"))).failed).toBeNull();
    // Someone else at the provider with the same address.
    const result = await world.signIn(verified("twice@example.com"));
    expect(result.failed).toBe("not-admitted");
    expect(refusedAs(result)).toBe("already-connected");
  });

  it("does not join a deactivated account", async () => {
    await world.change({ admission: { ...joinRules, requiredClaim: null } });
    const invited = await invite("asleep@example.com");
    await world.admin.ok(userRoutes.update, {
      params: { id: invited.id },
      body: { revision: invited.revision, active: false },
    });
    const before = await count("identities");
    const result = await world.signIn(verified("asleep@example.com"));
    // Not "deactivated": that would say an account has the address.
    expect(result.failed).toBe("not-admitted");
    expect(refusedAs(result)).toBe("deactivated");
    expect(await count("identities")).toBe(before);
  });
});

describe("new people", () => {
  const cases: [
    string,
    Parameters<SsoWorld["change"]>[0]["admission"],
    TestPerson,
    SignInFailure | null,
  ][] = [
    [
      "no one new",
      { newPeople: "none", domains: [], requiredClaim: null, existingAccounts: false },
      verified("nobody-new@example.com"),
      "not-admitted",
    ],
    [
      "anyone",
      { newPeople: "anyone", domains: [], requiredClaim: null, existingAccounts: false },
      verified("anyone@unlisted.example"),
      null,
    ],
    [
      "anyone, with no address given",
      { newPeople: "anyone", domains: [], requiredClaim: null, existingAccounts: false },
      person("no-email-1", { name: "No Mail" }),
      "no-email",
    ],
    [
      "a named domain",
      {
        newPeople: "domains",
        domains: ["corp.example"],
        requiredClaim: null,
        existingAccounts: false,
      },
      verified("in@corp.example"),
      null,
    ],
    [
      "a named domain, unverified",
      {
        newPeople: "domains",
        domains: ["corp.example"],
        requiredClaim: null,
        existingAccounts: false,
      },
      person("unv-1", { email: "unv@corp.example", email_verified: false }),
      "unverified-email",
    ],
    [
      "another domain",
      {
        newPeople: "domains",
        domains: ["corp.example"],
        requiredClaim: null,
        existingAccounts: false,
      },
      verified("out@other.example"),
      "domain-not-named",
    ],
    [
      "a required claim that holds",
      {
        newPeople: "anyone",
        domains: [],
        requiredClaim: { claim: "groups", value: "novi" },
        existingAccounts: false,
      },
      verified("holds@example.com", { groups: ["staff", "novi"] }),
      null,
    ],
    [
      "a required claim that does not hold",
      {
        newPeople: "anyone",
        domains: [],
        requiredClaim: { claim: "groups", value: "novi" },
        existingAccounts: false,
      },
      verified("lacks@example.com", { groups: ["staff"] }),
      "not-admitted",
    ],
  ];
  it.each(cases)("%s", async (_name, admission, who, failure) => {
    if (admission) await world.change({ admission });
    const before = await count("users");
    const result = await world.signIn(who);
    expect(refusedAs(result)).toBe(failure);
    expect(await count("users")).toBe(before + (failure === null ? 1 : 0));
  });

  it("holds a required claim at every sign-in, not only the first", async () => {
    await world.change({
      admission: {
        newPeople: "anyone",
        domains: [],
        requiredClaim: { claim: "groups", value: "novi" },
        existingAccounts: false,
      },
    });
    const who = verified("every@example.com", { groups: ["novi"] });
    expect((await world.signIn(who)).failed).toBeNull();
    who.claims.groups = ["staff"];
    expect((await world.signIn(who)).failed).toBe("not-admitted");
  });
});

describe("groups a provider gives", () => {
  it("are replaced at each sign-in, beside those an administrator gave", async () => {
    const analysts = await makeGroup(world.admin, "Analysts");
    const sales = await makeGroup(world.admin, "Sales");
    const manual = await makeGroup(world.admin, "Chosen by hand");
    await world.change({
      admission: { newPeople: "anyone", domains: [], requiredClaim: null, existingAccounts: false },
      groupMappings: [
        { claim: "groups", value: "analysts", groupId: analysts },
        { claim: "department", value: "sales", groupId: sales },
      ],
    });
    const who = verified("grouped@example.com", {
      groups: ["analysts", "other"],
      department: "sales",
    });
    const first = await world.signIn(who);
    const me = await first.browser.ok(meRoutes.get, {});
    expect(me.groups.map((group) => group.name).sort()).toEqual(["Analysts", "Everyone", "Sales"]);
    const read = await world.admin.ok(userRoutes.get, { params: { id: me.user.id } });
    await world.admin.ok(userRoutes.update, {
      params: { id: me.user.id },
      body: { revision: read.revision, groupIds: [manual] },
    });
    const beforeRevision = await revisionOf(me.user.id);

    who.claims.groups = ["other"];
    const second = await world.signIn(who);
    const after = await second.browser.ok(meRoutes.get, {});
    expect(after.groups.map((group) => group.name).sort()).toEqual([
      "Chosen by hand",
      "Everyone",
      "Sales",
    ]);
    expect(await revisionOf(me.user.id)).toBeGreaterThan(beforeRevision);

    // The same claims again change nothing, and the revision stays.
    const steady = await revisionOf(me.user.id);
    await world.signIn(who);
    expect(await revisionOf(me.user.id)).toBe(steady);
    const detail = await world.admin.ok(userRoutes.get, { params: { id: me.user.id } });
    expect(detail.groups.find((group) => group.id === sales)?.origins).toEqual([
      { kind: "provider", providerId: world.provider.id, providerName: "Acme" },
    ]);
  });

  it("never take Administrators from the last active administrator", async () => {
    const solo = await ssoWorld({
      admission: { newPeople: "anyone" },
      groupMappings: [{ claim: "groups", value: "admins", groupId: ADMIN_GROUP_ID }],
    });
    try {
      const who = verified("boss@example.com", { groups: ["admins"] });
      const first = await solo.signIn(who);
      const boss = await first.browser.ok(meRoutes.get, {});
      expect(boss.isAdmin).toBe(true);
      // The administrator who set Novi up is demoted, so only the provider makes anyone one.
      const ada = (await solo.admin.me()).user.id;
      const read = await first.browser.ok(userRoutes.get, { params: { id: ada } });
      await first.browser.ok(userRoutes.update, {
        params: { id: ada },
        body: { revision: read.revision, groupIds: [] },
      });
      who.claims.groups = [];
      const second = await solo.signIn(who);
      expect(second.failed).toBeNull();
      expect((await second.browser.ok(meRoutes.get, {})).isAdmin).toBe(true);
      expect(solo.server.logs.lines.some((line) => String(line.msg).includes("keep it"))).toBe(
        true,
      );
    } finally {
      await solo.stop();
    }
  });
});

describe("attributes a provider gives", () => {
  let dir: string;
  let source: string;
  let regional: string;
  const orders = () => ({
    type: "structured" as const,
    version: 1 as const,
    datasourceId: source,
    source: { type: "table" as const, schema: null, table: "orders" },
    stages: [{}],
  });
  let attributes: SsoWorld;

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), "novi-sso-"));
    const path = join(dir, "shop.db");
    const db = new DatabaseSync(path);
    db.exec("create table orders (id integer primary key, region text not null)");
    db.exec("insert into orders (region) values ('EMEA'), ('EMEA'), ('APAC'), ('AMER')");
    db.close();
    attributes = await ssoWorld({
      admission: { newPeople: "anyone" },
      engines: [{ driver: sqliteDriver(), dialect: sqlite }],
    });
    regional = await makeGroup(attributes.admin, "Regional");
    await attributes.change({
      groupMappings: [{ claim: "groups", value: "regional", groupId: regional }],
      attributeMappings: [
        { claim: "region", attribute: "region" },
        { claim: "cost_centres", attribute: "cost_centres" },
      ],
    });
    source = (
      await attributes.admin.ok(datasourceRoutes.create, {
        body: { name: "Shop", engine: "sqlite", settings: { path }, access: "none" },
      })
    ).id;
    await attributes.server.services.jobs.runDue();
    const { tables } = await attributes.admin.ok(metadataRoutes.tables, { params: { id: source } });
    const tableId = tables.find((table) => table.name === "orders")?.id ?? "";
    const data = await attributes.admin.ok(permissionRoutes.data, { params: { id: source } });
    await attributes.admin.ok(permissionRoutes.replaceData, {
      params: { id: source },
      body: {
        revision: data.revision,
        grants: [
          {
            groupId: EVERYONE_GROUP_ID,
            datasourceId: source,
            scope: { kind: "source" },
            level: "none",
          },
          {
            groupId: regional,
            datasourceId: source,
            scope: { kind: "table", tableId },
            level: "query",
            rowPolicy: call("=", [col("region"), attr("region")]),
          },
        ],
      },
    });
  }, 60_000);
  afterAll(async () => {
    await attributes.stop();
    rmSync(dir, { recursive: true, force: true });
  });

  const regionsSeen = async (browser: Browser) => {
    const result = await runResult(clientOf(attributes.server, browser), runRoutes.adHoc, {
      body: { query: orders() },
    });
    return [...new Set(resultRows(result).map((row) => row.region))].sort();
  };

  it("are what row policies read, replaced at each sign-in, and removed when the claims hold none", async () => {
    const who = verified("regional@example.com", {
      groups: ["regional"],
      region: "EMEA",
      cost_centres: ["CC-1", 7],
    });
    const first = await attributes.signIn(who);
    expect(first.failed).toBeNull();
    expect(await regionsSeen(first.browser)).toEqual(["EMEA"]);
    const me = await first.browser.ok(meRoutes.get, {});
    expect(me.user.attributes).toEqual({ region: "EMEA", cost_centres: ["CC-1", 7] });

    who.claims.region = "APAC";
    const second = await attributes.signIn(who);
    expect(await regionsSeen(second.browser)).toEqual(["APAC"]);

    // A mapped claim absent at the next sign-in removes the attribute: the policy then matches no rows.
    delete who.claims.region;
    const third = await attributes.signIn(who);
    expect(await regionsSeen(third.browser)).toEqual([]);
    const subject = await loadUserSubject(attributes.server.services.db, me.user.id, null);
    expect(subject?.attributes).toEqual({ cost_centres: ["CC-1", 7] });

    // A value that cannot be an attribute (an object) removes it too.
    who.claims.region = { nested: "EMEA" };
    const fourth = await attributes.signIn(who);
    expect(await regionsSeen(fourth.browser)).toEqual([]);
  });

  it("are shown as the provider's and not changed by hand", async () => {
    const who = verified("owned@example.com", { groups: ["regional"], region: "AMER" });
    const result = await attributes.signIn(who);
    const id = (await result.browser.ok(meRoutes.get, {})).user.id;
    const detail = await attributes.admin.ok(userRoutes.get, { params: { id } });
    expect(detail.providedAttributes).toEqual({
      region: { providerId: attributes.provider.id, providerName: "Acme" },
    });
    expect(detail.identities).toEqual([
      expect.objectContaining({ providerId: attributes.provider.id, providerName: "Acme" }),
    ]);
    const changed = await attributes.admin.call(userRoutes.update, {
      params: { id },
      body: { revision: detail.revision, attributes: { region: "EMEA" } },
    });
    expect(changed.status).toBe(400);
    const removed = await attributes.admin.call(userRoutes.update, {
      params: { id },
      body: { revision: detail.revision, attributes: {} },
    });
    expect(removed.status).toBe(400);
    // Kept as given, others may change beside it.
    await attributes.admin.ok(userRoutes.update, {
      params: { id },
      body: { revision: detail.revision, attributes: { region: "AMER", team: "blue" } },
    });
    expect(await regionsSeen(result.browser)).toEqual(["AMER"]);
  });

  it("go when the provider is deleted, with its memberships, and the people's revisions rise", async () => {
    const who = verified("leaving@example.com", { groups: ["regional"], region: "EMEA" });
    const result = await attributes.signIn(who);
    const id = (await result.browser.ok(meRoutes.get, {})).user.id;
    const before = await attributes.admin.ok(userRoutes.get, { params: { id } });
    // Required single sign-on is not on, so the last provider may go.
    await attributes.admin.ok(signInProviderRoutes.delete, {
      params: { id: attributes.provider.id },
    });
    const after = await attributes.admin.ok(userRoutes.get, { params: { id } });
    expect(after.attributes).toEqual({});
    expect(after.providedAttributes).toEqual({});
    expect(after.groups).toEqual([]);
    expect(after.identities).toEqual([]);
    expect(after.revision).toBeGreaterThan(before.revision);
  });
});
