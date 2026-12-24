import { ADMIN_GROUP_ID, type FormValue, meRoutes } from "@novi/core";
import { sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { rowsOf } from "../src/db/database.ts";
import { type SamlWorld, samlPerson, samlWorld } from "./support/saml.ts";
import type { SamlPerson } from "./support/saml-provider.ts";
import { EMAIL_FORMAT } from "./support/saml-xml.ts";
import { makeGroup } from "./support/server.ts";

/**
 * Who a SAML assertion is about, in the terms the shared rules read: the
 * subject, the address, the name, and the attributes that give groups.
 * SAML never says an address is verified, so only the provider's rules can.
 */

let world: SamlWorld;

beforeAll(async () => {
  world = await samlWorld({ admission: { newPeople: "anyone" } });
});
afterAll(() => world.stop());
afterEach(() => world.idp.behave());

/** The account `who` signs in to. */
async function accountOf(who: SamlPerson, on: SamlWorld = world) {
  const landing = await on.signIn(who);
  expect(landing).toMatchObject({ failed: null, signedIn: true });
  return (await landing.browser.ok(meRoutes.get, {})).user;
}

const subjectsOf = async (userId: string, on: SamlWorld = world) =>
  rowsOf(
    await on.server.services.db.execute(
      sql`select subject from identities where user_id = ${userId}`,
    ),
  ).map((row) => String(row.subject));

describe("the names providers use", () => {
  const claims = "http://schemas.xmlsoap.org/ws/2005/05/identity/claims";
  const cases: [name: string, who: SamlPerson, email: string, shown: string][] = [
    [
      "Entra ID's",
      samlPerson("entra-1", {
        "http://schemas.microsoft.com/identity/claims/displayname": "Eva Entra",
        [`${claims}/emailaddress`]: "eva@example.com",
        [`${claims}/name`]: "eva_example.com#EXT#@tenant.test",
      }),
      "eva@example.com",
      "Eva Entra",
    ],
    [
      "a directory's, in object identifiers",
      samlPerson("ldap-1", {
        "urn:oid:0.9.2342.19200300.100.1.3": "lou@example.com",
        "urn:oid:2.5.4.42": "Lou",
        "urn:oid:2.5.4.4": "Ldap",
      }),
      "lou@example.com",
      "Lou Ldap",
    ],
    [
      "short ones, in any case, with blanks around the values",
      samlPerson("short-1", {
        Email: "\n  sam@example.com\n  ",
        FirstName: "Sam",
        LastName: "Short",
      }),
      "sam@example.com",
      "Sam Short",
    ],
    [
      "none but a name ID that is an address",
      { nameId: "Nia@Example.com", format: EMAIL_FORMAT, attributes: { displayName: "Nia" } },
      "nia@example.com",
      "Nia",
    ],
  ];

  it.each(cases)("are read: %s", async (_name, who, email, shown) => {
    expect(await accountOf(who)).toMatchObject({ email, name: shown });
  });

  it("give way to those the settings name, which are read exactly", async () => {
    const settings = (names: FormValue): FormValue => ({
      source: "entered",
      signOnUrl: world.idp.signOnUrl,
      issuer: world.idp.issuer,
      certificates: world.idp.key.certificate,
      ...names,
    });
    await world.change({
      settings: settings({ emailAttribute: "workMail", nameAttribute: "nick" }),
    });
    try {
      const who = samlPerson("named-1", {
        email: "home@example.com",
        displayName: "Not This",
        workMail: "work@example.com",
        nick: "Nick",
      });
      expect(await accountOf(who)).toMatchObject({ email: "work@example.com", name: "Nick" });
      // Named and not sent, it is not looked for under another name.
      const without = samlPerson("named-2", {
        email: "home@example.com",
        WORKMAIL: "x@example.com",
      });
      expect(await world.signIn(without)).toMatchObject({ signedIn: false });
    } finally {
      await world.change({ settings: settings({}) });
    }
  });
});

describe("the subject", () => {
  it("is the name ID as the provider wrote it, letter for letter", async () => {
    const lower = await accountOf(samlPerson("case-a", { email: "case-a@example.com" }));
    const upper = await accountOf(samlPerson("Case-A", { email: "case-b@example.com" }));
    expect(upper.id).not.toBe(lower.id);
    expect(await subjectsOf(upper.id)).toEqual(["Case-A"]);
    const marked = await accountOf(samlPerson("a&b<c>'d\"", { email: "marked@example.com" }));
    expect(await subjectsOf(marked.id)).toEqual(["a&b<c>'d\""]);
  });

  it("is the attribute the settings name, which must hold one value", async () => {
    const other = await samlWorld({
      admission: { newPeople: "anyone" },
      settings: { subjectAttribute: "employeeNumber" },
    });
    try {
      // The name ID is an address that changes, or is made anew each time.
      const first = await accountOf(
        samlPerson("old@example.com", { employeeNumber: "7", email: "old@example.com" }),
        other,
      );
      const again = await accountOf(
        {
          nameId: "_f3a9",
          format: "urn:oasis:names:tc:SAML:2.0:nameid-format:transient",
          attributes: { employeeNumber: "7", email: "new@example.com" },
        },
        other,
      );
      expect(again.id).toBe(first.id);
      expect(await subjectsOf(first.id, other)).toEqual(["7"]);
      const unclear: SamlPerson["attributes"][] = [
        {},
        { employeeNumber: ["7", "8"] },
        { employeeNumber: " " },
      ];
      for (const attributes of unclear) {
        expect(await other.signIn(samlPerson("old@example.com", attributes))).toMatchObject({
          failed: "invalid-response",
          problem: "no-subject",
          signedIn: false,
        });
      }
    } finally {
      await other.stop();
    }
  });
});

describe("the shared rules", () => {
  it("take its address as verified only where they vouch for the domain", async () => {
    const invited = await world.server.addUser(world.admin, {
      email: "ivy@example.com",
      name: "Ivy",
    });
    const ivy = (await invited.me()).user.id;
    const who = samlPerson("ivy-1", { email: "ivy@example.com" });
    const joining = { domains: ["example.com"], existingAccounts: true };
    await world.change({ admission: { newPeople: "none", ...joining } });
    expect(await world.signIn(who)).toMatchObject({ failed: "not-admitted", signedIn: false });
    await world.change({ admission: { newPeople: "none", ...joining, vouches: true } });
    expect((await accountOf(who)).id).toBe(ivy);
    // Not at another domain, whatever the provider says.
    expect(
      await world.signIn(samlPerson("ivy-2", { email: "admin@elsewhere.example.org" })),
    ).toMatchObject({ failed: "not-admitted" });
    await world.change({ admission: { newPeople: "anyone" } });
  });

  it("map a list of groups, and take them back when the provider does", async () => {
    const sales = await makeGroup(world.admin, "Sales");
    await world.change({
      groupMappings: [
        { claim: "groups", value: "sales", groupId: sales },
        { claim: "groups", value: "novi-admins", groupId: ADMIN_GROUP_ID },
      ],
    });
    const who = (groups: string[]) =>
      samlPerson("grouped", { email: "grouped@example.com", groups });
    const groupsAfter = async (groups: string[]) => {
      const { browser } = await world.signIn(who(groups));
      return (await browser.ok(meRoutes.get, {})).groups.map((group) => group.id);
    };
    expect(await groupsAfter(["sales", "staff"])).toContain(sales);
    expect(await groupsAfter(["novi-admins"])).toContain(ADMIN_GROUP_ID);
    const last = await groupsAfter(["Sales", "sales "]);
    expect(last).not.toContain(sales);
    expect(last).not.toContain(ADMIN_GROUP_ID);
  });
});
