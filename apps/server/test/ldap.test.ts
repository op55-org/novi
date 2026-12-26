import {
  authRoutes,
  type FormValue,
  meRoutes,
  signInProviderRoutes,
  type TrialAnswer,
  userRoutes,
} from "@novi/core";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { createSecretBox } from "../src/platform/secret-box.ts";
import { Browser } from "./support/browser.ts";
import {
  BASE,
  entryOf,
  GROUPS,
  groupOf,
  type LdapWorld,
  ldapWorld,
  PEOPLE,
  SERVICE,
  settingsFor,
} from "./support/ldap.ts";
import type { DirectoryEntry } from "./support/ldap-directory.ts";
import { makeGroup } from "./support/server.ts";

/**
 * Signing in through a directory, against the stand-in
 * (`support/ldap-directory.ts`): whose account it opens, which groups and
 * attributes come with it, and what Check says of the settings. How it is
 * kept from being abused is in `ldap-security.test.ts`.
 */

const ada = entryOf("ada", "ada's password", {
  cn: ["Ada Lovelace"],
  mail: ["Ada@Example.com"],
  department: ["Analysis"],
});

let world: LdapWorld;
beforeAll(async () => {
  world = await ldapWorld({ entries: [ada] });
});
afterAll(() => world.stop());
afterEach(() => {
  world.directory.reset();
});

/** What a trial that signed someone in showed. */
function signedIn(answer: TrialAnswer) {
  if (answer.status !== "signed-in") throw new Error(`Not signed in: ${JSON.stringify(answer)}`);
  const claims = Object.fromEntries(answer.claims.map(({ name, value }) => [name, value]));
  return { ...answer, claims };
}

/** A world with `entries` and these settings, for as long as `use` takes. */
async function withWorld(
  entries: DirectoryEntry[],
  settings: FormValue,
  use: (world: LdapWorld) => Promise<void>,
) {
  const other = await ldapWorld({ entries, settings });
  try {
    await use(other);
  } finally {
    await other.stop();
  }
}

describe("signing in", () => {
  it("is offered on the sign-in page with the words for the name it asks for", async () => {
    const { methods } = await new Browser(world.server).ok(authRoutes.status, {});
    expect(methods).toEqual([
      { id: "password", name: "Email and password", shape: "credentials" },
      {
        id: world.provider.id,
        name: "Acme",
        shape: "credentials",
        prompt: { name: "User name" },
      },
    ]);
  });

  it("finds the person as Novi's own account, then binds as them, and gives them an account", async () => {
    const { browser, status } = await world.signIn("ada", "ada's password");
    expect(status).toBe(200);
    expect(world.directory.binds).toEqual([
      { dn: SERVICE.dn, password: SERVICE.password, encrypted: false },
      { dn: ada.dn, password: "ada's password", encrypted: false },
    ]);
    expect(world.directory.searches).toEqual([
      expect.objectContaining({
        base: PEOPLE,
        scope: "sub",
        as: SERVICE.dn,
        filter: { or: [{ equal: ["uid", Buffer.from("ada")] }] },
      }),
    ]);
    const me = await browser.ok(meRoutes.get, {});
    expect(me.user).toMatchObject({ name: "Ada Lovelace", email: "ada@example.com" });
    const own = { id: world.provider.id, name: "Acme", shape: "credentials" };
    expect(me.signIn).toEqual({
      canChangePassword: false,
      password: false,
      providers: [own],
      sessionProvider: own,
    });
  });

  it("takes the address the directory gives for unverified, unless the rules vouch for it", async () => {
    const answer = signedIn(await world.try("ada", "ada's password"));
    expect(answer.identity).toEqual({
      subject: "id-of-ada",
      email: "ada@example.com",
      emailVerified: null,
      name: "Ada Lovelace",
    });
  });

  it("goes by any of the attributes people sign in with, in any letter case", async () => {
    await withWorld([ada], { loginAttributes: "uid, mail" }, async (other) => {
      const ids = [];
      for (const name of ["ada", "ADA", "ada@example.com", "  ada "]) {
        const { browser, status } = await other.signIn(name, "ada's password");
        expect(status, name).toBe(200);
        ids.push((await browser.ok(meRoutes.get, {})).user.id);
      }
      expect(new Set(ids).size).toBe(1);
    });
  });

  it("knows a person by the directory's id: renamed, they keep their account; their old name's next owner gets another", async () => {
    const zoe = entryOf("zoe", "zoe's password", { entryUUID: ["id-1"] });
    await withWorld([zoe], {}, async (other) => {
      const first = await other.signIn("zoe", "zoe's password");
      const before = await first.browser.ok(meRoutes.get, {});
      other.directory.entries.splice(
        other.directory.entries.indexOf(zoe),
        1,
        entryOf("zoe.new", "zoe's password", { entryUUID: ["id-1"] }),
        entryOf("zoe", "another password", {
          entryUUID: ["id-2"],
          mail: ["other.zoe@example.com"],
        }),
      );
      const renamed = await other.signIn("zoe.new", "zoe's password");
      expect((await renamed.browser.ok(meRoutes.get, {})).user.id).toBe(before.user.id);
      const next = await other.signIn("zoe", "another password");
      expect((await next.browser.ok(meRoutes.get, {})).user.id).not.toBe(before.user.id);
    });
  });

  it("reads an id of bytes, as Active Directory's are", async () => {
    // Bytes that are not text in UTF-8, as most of these ids are.
    const guid = Buffer.from("00ff10c3281122334455667788990abc", "hex");
    const entry = entryOf("ada", "ada's password", {
      objectGUID: [guid],
      sAMAccountName: ["ada.l"],
    });
    const settings = { idAttribute: "objectGUID", loginAttributes: "sAMAccountName" };
    await withWorld([entry], settings, async (other) => {
      const answer = signedIn(await other.try("ada.l", "ada's password"));
      expect(answer.identity.subject).toBe("0x00ff10c3281122334455667788990abc");
    });
  });

  it("signs no one in whose id it cannot read, and says so to an administrator only", async () => {
    const entry = entryOf("ada", "ada's password", { entryUUID: [] });
    await withWorld([entry], {}, async (other) => {
      const { status, message } = await other.signIn("ada", "ada's password");
      expect(status).toBe(503);
      expect(message).toMatch(/Acme is not set up so that Novi can sign people in/);
      expect(await other.try("ada", "ada's password")).toEqual({
        status: "failed",
        failure: "invalid-response",
        problem: null,
        said: expect.stringMatching(/no single entryUUID/),
      });
    });
  });

  it("keeps to the entries the administrator's filter leaves", async () => {
    const left = entryOf("lee", "lee's password", { employeeType: ["left"] });
    const settings = { personFilter: "(&(objectClass=person)(!(employeeType=left)))" };
    await withWorld([ada, left], settings, async (other) => {
      expect((await other.signIn("ada", "ada's password")).status).toBe(200);
      expect((await other.signIn("lee", "lee's password")).status).toBe(401);
      // The name is one more condition beside the filter, not text inside it.
      expect(other.directory.searches.at(-1)?.filter).toEqual({
        and: [
          {
            and: [
              { equal: ["objectClass", Buffer.from("person")] },
              { not: { equal: ["employeeType", Buffer.from("left")] } },
            ],
          },
          { or: [{ equal: ["uid", Buffer.from("lee")] }] },
        ],
      });
    });
  });

  it("keeps a distinguished name as it was entered, a space at its end that belongs to it included", async () => {
    // Escaped, as RFC 4514 has it: without the space this is another name, and no whole one.
    const place = "o=Example\\ ";
    const eve = { ...entryOf("eve", "eve's password"), dn: `uid=eve,${place}` };
    const entries = [{ dn: place, attributes: {} }, eve];
    await withWorld(entries, { base: place }, async (other) => {
      expect(other.provider.settings.base).toBe(place);
      expect((await other.signIn("eve", "eve's password")).status).toBe(200);
      expect(other.directory.searches[0]?.base).toBe(place);
      expect(other.directory.binds.at(-1)?.dn).toBe(eve.dn);
    });
  });

  it("finds people without an account where the directory lets anyone search and the administrator says so", async () => {
    const other = await ldapWorld({
      entries: [ada],
      directory: { anonymous: true },
      settings: { bindAs: "anonymous", bindDn: "", bindPassword: "" },
    });
    try {
      expect(other.provider.secrets).toEqual({ bindPassword: { set: false } });
      expect((await other.signIn("ada", "ada's password")).status).toBe(200);
      expect(other.directory.binds.map(({ dn }) => dn)).toEqual(["", ada.dn]);
    } finally {
      await other.stop();
    }
  });
});

describe("a stored password the server's key does not read", () => {
  it("signs no one in, and is asked for again by Check, which opens no other", async () => {
    await withWorld([ada], {}, async (other) => {
      const { services } = other.server;
      const ours = services.secrets;
      services.secrets = createSecretBox([Buffer.alloc(32, 9)]);
      expect((await other.signIn("ada", "ada's password")).status).toBe(503);
      expect(other.directory.connections).toBe(0);
      const { settings, id, revision } = other.provider;
      const ask = (more: FormValue) =>
        other.admin.ok(signInProviderRoutes.check, {
          body: { type: "ldap", settings: { ...settings, ...more }, saved: { id, revision } },
        });
      expect(await ask({})).toEqual({
        ok: false,
        problem: expect.stringMatching(/cannot be read with this server's secret key/),
      });
      expect(await ask({ bindPassword: SERVICE.password })).toEqual({ ok: true });
      services.secrets = ours;
      expect((await other.signIn("ada", "ada's password")).status).toBe(200);
    });
  });
});

describe("what the directory gives", () => {
  const names = (...groups: string[]) => groups.map((name) => `cn=${name},${GROUPS}`);

  it("holds the groups the person's entry lists, and any attribute a mapping names", async () => {
    const other = await ldapWorld({
      entries: [entryOf("ada", "ada's password", { memberOf: names("sales"), department: ["EU"] })],
      // As a rule spells it: the directory's own spelling differs.
      attributeMappings: [{ claim: "Department", attribute: "region" }],
    });
    try {
      const groupId = await makeGroup(other.admin, "Sales");
      await other.change({
        groupMappings: [{ claim: "groups", value: `cn=sales,${GROUPS}`, groupId }],
      });
      const { browser } = await other.signIn("ada", "ada's password");
      const me = await browser.ok(meRoutes.get, {});
      expect(me.groups.map((group) => group.name).sort()).toEqual(["Everyone", "Sales"]);
      const person = await other.admin.ok(userRoutes.get, { params: { id: me.user.id } });
      expect(person.attributes).toEqual({ region: "EU" });
      const { claims } = signedIn(await other.try("ada", "ada's password"));
      expect(claims).toMatchObject({
        dn: `uid=ada,${PEOPLE}`,
        groups: names("sales"),
        Department: "EU",
      });
      // Taken out of the group there, they are out of it here at the next sign-in.
      const entry = other.directory.entries.find((each) => each.dn === `uid=ada,${PEOPLE}`);
      if (entry) entry.attributes.memberOf = [];
      const again = await other.signIn("ada", "ada's password");
      const after = await again.browser.ok(meRoutes.get, {});
      expect(after.groups.map((group) => group.name)).toEqual(["Everyone"]);
    } finally {
      await other.stop();
    }
  });

  it("asks for no attribute but those it uses", async () => {
    await world.signIn("ada", "ada's password");
    expect(world.directory.searches[0]?.attributes?.toSorted()).toEqual([
      "cn",
      "entryUUID",
      "mail",
      "memberOf",
      "uid",
    ]);
  });

  /** Three groups that contain each other in a ring, and one the first is in. */
  const ring = [
    groupOf("one", [ada.dn, ...names("three")], names("two", "far")),
    groupOf("two", names("one"), names("three")),
    groupOf("three", names("two"), names("one")),
    groupOf("far", names("one")),
  ];
  const member = { ...ada, attributes: { ...ada.attributes, memberOf: names("one") } };

  const ways: [string, FormValue, string[]][] = [
    ["from the entry", {}, ["one"]],
    ["from the entry, nested", { nested: true }, ["far", "one", "three", "two"]],
    ["from the groups that list them", { groups: "search", groupBase: GROUPS }, ["one"]],
    [
      "from the groups that list them, nested",
      { groups: "search", groupBase: GROUPS, nested: true },
      ["far", "one", "three", "two"],
    ],
  ];
  it.each(ways)(
    "reads groups %s, each once however they contain each other",
    async (_name, settings, expected) => {
      await withWorld([member, ...ring], settings, async (other) => {
        const { claims } = signedIn(await other.try("ada", "ada's password"));
        expect([...(claims.groups as string[])].sort()).toEqual(names(...expected));
        // Whatever is read after the password is read as Novi's account, not as the person.
        expect(other.directory.searches.map((search) => search.as)).toEqual(
          other.directory.searches.map(() => SERVICE.dn),
        );
      });
    },
  );

  it("reads groups of the older kind, which list user names", async () => {
    const older: DirectoryEntry = {
      dn: `cn=staff,${GROUPS}`,
      attributes: { objectClass: ["posixGroup"], cn: ["staff"], memberUid: ["ada", "bo"] },
    };
    const settings = {
      groups: "search",
      groupBase: GROUPS,
      memberAttribute: "memberUid",
      loginAttributes: "mail",
    };
    await withWorld([ada, older], settings, async (other) => {
      const { claims } = signedIn(await other.try("ada@example.com", "ada's password"));
      expect(claims.groups).toEqual(names("staff"));
    });
  });

  it("gives no groups claim where groups are read from nowhere", async () => {
    await withWorld([member], { groups: "none" }, async (other) => {
      const { claims } = signedIn(await other.try("ada", "ada's password"));
      expect(claims).not.toHaveProperty("groups");
    });
  });

  it.each([
    ["a list longer than Novi reads", { memberOf: names(...many()) }],
    ["a list the directory gives in parts", { "memberOf;range=0-1499": names("one") }],
  ])("refuses %s rather than leave groups out", async (_name, attributes) => {
    await withWorld([entryOf("ada", "ada's password", attributes)], {}, async (other) => {
      expect(await other.try("ada", "ada's password")).toMatchObject({
        status: "failed",
        failure: "invalid-response",
        said: expect.stringMatching(/more than 1000 groups/),
      });
    });
  });

  it("refuses more groups than Novi reads found by searching, too", async () => {
    const groups = many().map((name) => groupOf(name, [ada.dn]));
    await withWorld([ada, ...groups], { groups: "search", groupBase: GROUPS }, async (other) => {
      expect(await other.try("ada", "ada's password")).toMatchObject({
        status: "failed",
        said: expect.stringMatching(/more than 1000 groups/),
      });
    });
  });
});

/** The names of one group more than are read for one person. */
function many(): string[] {
  return Array.from({ length: 1001 }, (_, index) => `g${index}`);
}

describe("Check", () => {
  const check = (settings: FormValue, on = world) =>
    on.admin.ok(signInProviderRoutes.check, {
      body: { type: "ldap", settings: settingsFor(on.directory, settings) },
    });

  it("passes settings people can sign in with, and looks at no more than one of them", async () => {
    expect(await check({})).toEqual({ ok: true });
    expect(world.directory.searches).toHaveLength(1);
    expect(world.directory.binds.map(({ dn }) => dn)).toEqual([SERVICE.dn]);
  });

  const problems: [string, FormValue, RegExp][] = [
    ["a server nothing answers at", { port: 1 }, /could not connect to 127\.0\.0\.1 on port 1/],
    ["a server with more than its name", { host: "ldap://127.0.0.1" }, /server's name alone/],
    ["a port of plain LDAP with TLS", { security: "tls" }, /did not answer with TLS on port/],
    ["a server without STARTTLS", { security: "starttls" }, /does not offer STARTTLS/],
    ["a wrong password", { bindPassword: "no" }, /does not take the account and password/],
    ["no password", { bindPassword: "" }, /Account password is needed/],
    ["an account that is no name", { bindDn: "novi" }, /distinguished name/],
    // Names the client library would take for ways to bind other than with a password.
    ["an account that is a mechanism", { bindDn: "EXTERNAL" }, /distinguished name/],
    ["a name with a space after it", { base: `${PEOPLE} ` }, /begins or ends with a space/],
    ["one whose backslash is itself escaped", { base: `${PEOPLE}\\\\ ` }, /begins or ends with/],
    ["one with a space before it", { bindDn: ` ${SERVICE.dn}` }, /begins or ends with a space/],
    ["a directory that wants an account", { bindAs: "anonymous" }, /does not let Novi search/],
    ["a search base that is not there", { base: `ou=nowhere,${BASE}` }, /found nothing at/],
    ["a search base with no one", { base: GROUPS }, /found no one under .* with uid/],
    ["an id no one has", { idAttribute: "objectGUID" }, /have no objectGUID/],
    ["a filter that is not one", { personFilter: "(uid=*" }, /not a filter Novi can read/],
    ["text after a filter", { personFilter: "(uid=*)(a=b)" }, /not a filter Novi can read/],
    ["an attribute that is not one", { loginAttributes: "uid)(cn" }, /Name one to five/],
    [
      "a private key for a certificate",
      { security: "tls", caCertificate: "-----BEGIN PRIVATE KEY-----" },
      /holds a private key/,
    ],
    [
      "a certificate that is not one",
      { security: "tls", caCertificate: "hello" },
      /BEGIN CERTIFICATE/,
    ],
  ];
  it.each(problems)("says what is wrong with %s", async (_name, settings, said) => {
    const answer = await check(settings);
    expect(answer).toEqual({ ok: false, problem: expect.stringMatching(said) });
  });

  it("asks with the stored password where it is left alone, and for it again where it would go elsewhere", async () => {
    const saved = { id: world.provider.id, revision: world.provider.revision };
    // As the server gives them: without the password.
    const left = world.provider.settings;
    const ask = (settings: FormValue) =>
      world.admin.ok(signInProviderRoutes.check, { body: { type: "ldap", settings, saved } });
    expect(await ask(left)).toEqual({ ok: true });
    world.directory.reset();
    const moves: FormValue[] = [{ host: "localhost" }, { port: 3 }, { security: "starttls" }];
    for (const elsewhere of moves) {
      expect(await ask({ ...left, ...elsewhere })).toEqual({
        ok: false,
        problem: expect.stringMatching(/Enter the account password again/),
      });
    }
    expect(world.directory.connections).toBe(0);
    const update = await world.admin.call(signInProviderRoutes.update, {
      params: { id: world.provider.id },
      body: { revision: world.provider.revision, settings: { ...left, host: "localhost" } },
    });
    expect(update.status).toBe(400);
  });
});
