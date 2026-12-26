import { authRoutes, type FormValue, isStorable, meRoutes, signInProviderRoutes } from "@novi/core";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { rowsOf } from "../src/db/database.ts";
import { rateLimits } from "../src/db/schema.ts";
import { MAX_GUESSES, takeGuess } from "../src/identity/guesses.ts";
import { createLdapProvider } from "../src/identity/ldap/provider.ts";
import { Browser } from "./support/browser.ts";
import { makeCertificate } from "./support/certificate.ts";
import {
  entryOf,
  GROUPS,
  type LdapWorld,
  ldapWorld,
  ownAddress,
  PEOPLE,
  SERVICE,
  settingsFor,
} from "./support/ldap.ts";
import {
  type DirectoryMisbehaviour,
  type PasswordPolicy,
  SECRET_TEXT,
  type SentFilter,
  startTestDirectory,
} from "./support/ldap-directory.ts";
import { type CallResult, ORIGIN, type TestClient } from "./support/server.ts";
import { elapse } from "./support/time.ts";
import { waitFor } from "./support/waiting.ts";

/**
 * The ways a sign-in through a directory is abused, each refused, against
 * the stand-in (`support/ldap-directory.ts`): text typed that means
 * something to a directory, passwords a directory takes for none, asking
 * who has an account, guessing passwords or locking people out, standing
 * between Novi and the directory, being sent elsewhere, and reading
 * secrets out of what Novi writes.
 */

/** What an equality on `uid` was asked for, in a search as it arrived. */
function askedFor(filter: SentFilter | undefined): Buffer {
  if (filter && "or" in filter && filter.or.length === 1) {
    const [only] = filter.or;
    if (only && "equal" in only && only.equal[0] === "uid") return only.equal[1];
  }
  throw new Error(`Not a search for one name: ${JSON.stringify(filter)}`);
}

const ada = entryOf("ada", "ada's password");
const bo = entryOf("bo", "bo's password");
const twins = [
  { ...entryOf("twin", "twin password"), dn: `uid=twin,ou=one,${PEOPLE}` },
  { ...entryOf("twin", "twin password"), dn: `uid=twin,ou=two,${PEOPLE}` },
];

let world: LdapWorld;
beforeAll(async () => {
  world = await ldapWorld({ entries: [ada, bo, ...twins] });
});
afterAll(() => world.stop());
/** Each test begins with nothing counted, by Novi or by the directory. */
beforeEach(async () => {
  world.directory.reset();
  await world.server.services.db.delete(rateLimits);
});

describe("a name typed", () => {
  const written = [
    "*",
    "ad*",
    "ada*)(uid=*",
    "*)(objectClass=*",
    "ada)(|(uid=*",
    "\\2a",
    "\\",
    "(",
    ")",
    "&(uid=ada)",
    "ada,ou=people",
    "uid=ada",
    "a+b=c",
    '"ada"',
    "<ada>",
    "#61",
    ";ada",
    "ädä ❤ 李",
    "💡",
  ];
  it.each(written)("is searched for as it is: %s", async (name) => {
    expect(await world.signIn(name, "x")).toMatchObject({ status: 401, code: "unauthenticated" });
    expect(world.directory.searches).toHaveLength(1);
    expect(askedFor(world.directory.searches[0]?.filter)).toEqual(Buffer.from(name, "utf8"));
    // No one's password was tried: the one bind after Novi's own is to a name nobody has.
    expect(world.directory.failures.size).toBe(0);
  });

  it("signs in someone whose name is made of all of them", async () => {
    const name = "o'(b)*\\2a,=+\"<>;# é";
    const other = await ldapWorld({
      entries: [ada, entryOf(name, "their password", { mail: ["odd@example.com"] })],
    });
    try {
      const { browser, status } = await other.signIn(name, "their password");
      expect(status).toBe(200);
      expect((await browser.ok(meRoutes.get, {})).user.name).toBe(`${name} of the directory`);
    } finally {
      await other.stop();
    }
  });

  it.each([
    ["a NUL", "ada\0"],
    ["a NUL and more", "ada\0)(uid=*"],
    ["half a character", "ada\ud800"],
  ])("with %s is refused as the request is read, and nothing is asked", async (_name, name) => {
    const { id } = world.provider;
    const body = { name, password: "ada's password" };
    const typed = await world.admin.fails(
      authRoutes.signInThrough,
      { params: { id }, body },
      "invalid-request",
    );
    const tried = await world.admin.fails(
      signInProviderRoutes.tryHere,
      { params: { id }, body: { revision: world.provider.revision, ...body } },
      "invalid-request",
    );
    for (const { details } of [typed, tried])
      expect(details?.issues).toEqual([
        { path: "body.name", message: expect.stringMatching(/cannot be saved/) },
      ]);
    expect(world.directory.connections).toBe(0);
  });

  it.each([
    ["a line's end", "a\nda"],
    ["what stands for text not in UTF-8", "ada�"],
  ])("with %s is no one's, and never sent", async (_name, name) => {
    expect(await world.signIn(name, "ada's password")).toMatchObject({ status: 401 });
    const asked = askedFor(world.directory.searches[0]?.filter).toString("utf8");
    expect(asked).toMatch(/^[\w-]{24}$/);
    expect(world.directory.binds.map(({ dn }) => dn)).not.toContain(ada.dn);
  });

  it("that is not text in UTF-8 as it arrives is no one's", async () => {
    const answer = await world.server.app.request(
      authRoutes.signInThrough.path.replace(":id", world.provider.id),
      {
        method: "POST",
        headers: { "content-type": "application/json", origin: ORIGIN, "x-novi-request": "1" },
        body: Buffer.concat([
          Buffer.from('{"name":"ada'),
          Buffer.from([0xff, 0xc0, 0x80]),
          Buffer.from(`","password":"ada's password"}`),
        ]),
      },
      { incoming: { socket: { remoteAddress: ownAddress() } } },
    );
    expect([400, 401]).toContain(answer.status);
    expect(world.directory.binds.map(({ dn }) => dn)).not.toContain(ada.dn);
  });

  it("is never made part of a distinguished name", async () => {
    await world.signIn(`ada,${PEOPLE}`, "x");
    await world.signIn("nobody", "x");
    const [first, second] = world.directory.binds.filter(({ dn }) => dn !== SERVICE.dn);
    for (const bind of [first, second]) expect(bind?.dn).toMatch(/^cn=[\w-]{24},ou=people,/);
    expect(first?.dn).not.toBe(second?.dn);
  });
});

describe("a password a directory could take for none", () => {
  const empty: [string, string][] = [
    ["empty", ""],
    ["a space", " "],
    ["blanks", " \t\n　"],
    ["a soft hyphen", "­"],
    ["characters that show nothing", "​⁠﻿͏"],
    ["a NUL", "\0"],
    ["one ended by a NUL", "ada's password\0"],
    ["half a character", "\ud83d"],
  ];

  it.each(empty)(
    "is refused before the directory is asked anything: %s",
    async (_name, password) => {
      // This directory answers a bind without a password as success, for anyone.
      world.directory.misbehave = { emptyPasswords: true };
      const answer = await world.signIn("ada", password);
      expect(answer).toMatchObject({ status: 400, code: "invalid-request" });
      expect(answer.browser.cookies("novi_session")).toEqual([]);
      const tried = await world.admin.call(signInProviderRoutes.tryHere, {
        params: { id: world.provider.id },
        body: { revision: world.provider.revision, name: "ada", password },
      });
      expect(tried.status).toBe(400);
      expect(world.directory.connections).toBe(0);
    },
  );

  it("is not all a directory answers success to: an entry given without its name signs no one in", async () => {
    // A bind without a name is anonymous, and a success, whatever password comes with it.
    world.directory.misbehave = { nameless: true };
    const { status, browser } = await world.signIn("ada", "wrong");
    expect(status).toBe(401);
    expect(browser.cookies("novi_session")).toEqual([]);
    expect(world.directory.binds.map(({ dn }) => dn)).not.toContain("");
  });

  it.each([["left out", null], ...empty] as [string, string | null][])(
    "is refused as that of Novi's own account, saved, checked, or stored: %s",
    async (_name, bindPassword) => {
      world.directory.misbehave = { emptyPasswords: true };
      const settings = { ...world.provider.settings, bindPassword };
      const { id, revision } = world.provider;
      const saved = await world.admin.fails(
        signInProviderRoutes.update,
        { params: { id }, body: { revision, settings } },
        "invalid-request",
      );
      expect(JSON.stringify(saved.details)).toContain("bindPassword");
      const check = { body: { type: "ldap", settings, saved: { id, revision } } };
      if (isStorable(bindPassword ?? "")) {
        expect((await world.admin.ok(signInProviderRoutes.check, check)).ok).toBe(false);
      } else {
        const refused = await world.admin.fails(
          signInProviderRoutes.check,
          check,
          "invalid-request",
        );
        expect(refused.details?.issues).toEqual([
          { path: "body.settings.bindPassword", message: expect.any(String) },
        ]);
      }
      // One that is stored already is not tried either.
      const ldap = createLdapProvider();
      expect(
        await ldap.check(
          world.server.services,
          world.provider.settings,
          bindPassword === null ? {} : { bindPassword },
        ),
      ).toEqual({ ok: false, problem: expect.stringMatching(/no password it could use/) });
      expect(world.directory.connections).toBe(0);
    },
  );
});

describe("a password the directory wants changed", () => {
  const marks: [string, PasswordPolicy][] = [
    ["set by someone else, and taken", { error: 2 }],
    ["expired, and taken a few more times", { grace: 2 }],
    ["expired, and refused", { error: 0, refuses: true }],
  ];
  const WORDS =
    "Acme wants your password changed before you sign in with it. Change it there, then sign in here with the new one.";

  it.each(marks)("signs no one in, and says where to change it: %s", async (_name, policy) => {
    const other = await ldapWorld({ entries: [ada], settings: { wrongPasswords: 1 } });
    try {
      other.directory.policies.set(ada.dn.toLowerCase(), policy);
      for (let round = 0; round < 3; round++) {
        const { browser, ...answer } = await other.signIn("ada", "ada's password");
        expect(answer).toEqual({ status: 403, code: "forbidden", message: WORDS });
        expect(browser.jar.size).toBe(0);
      }
      expect(await other.try("ada", "ada's password")).toEqual({
        status: "failed",
        failure: "change-password",
        problem: null,
        said: expect.stringMatching(/wants this password changed/),
      });
      const people = await other.server.services.db.execute(
        sql`select id from users where email = 'ada@example.com'`,
      );
      expect(rowsOf(people)).toEqual([]);
      // Changed there, it signs them in: none of these was a wrong password.
      other.directory.policies.clear();
      expect((await other.signIn("ada", "ada's password")).status).toBe(200);
    } finally {
      await other.stop();
    }
  });

  it("is said to no one with a wrong one", async () => {
    world.directory.policies.set(ada.dn.toLowerCase(), { error: 2 });
    expect((await world.signIn("ada", "wrong")).status).toBe(401);
  });

  it("is not one that still works, nor one of an account the directory locked", async () => {
    world.directory.policies.set(ada.dn.toLowerCase(), { expiresIn: 3600 });
    expect((await world.signIn("ada", "ada's password")).status).toBe(200);
    world.directory.policies.set(ada.dn.toLowerCase(), { error: 1, refuses: true });
    const { browser: _locked, ...locked } = await world.signIn("ada", "ada's password");
    const { browser: _wrong, ...wrong } = await world.signIn("ada", "wrong");
    expect(locked).toEqual(wrong);
  });

  it("stops Novi's own account too, and says so to an administrator", async () => {
    world.directory.policies.set(SERVICE.dn.toLowerCase(), { error: 2 });
    const { id, revision, settings } = world.provider;
    const checked = await world.admin.ok(signInProviderRoutes.check, {
      body: { type: "ldap", settings, saved: { id, revision } },
    });
    expect(checked).toEqual({
      ok: false,
      problem: expect.stringMatching(/password of Novi's own account changed/),
    });
    expect((await world.signIn("ada", "ada's password")).code).toBe("unavailable");
    expect(world.directory.searches).toEqual([]);
  });
});

describe("no such person, two of them, and a wrong password", () => {
  const ways: [string, string, string][] = [
    ["nobody", "nobody", "x"],
    ["two people", "twin", "twin password"],
    ["a wrong password", "ada", "x"],
  ];

  it("have one answer, and ask the directory for as much", async () => {
    const answers: { status: number; code: string | null; message: string | null }[] = [];
    for (const [, name, password] of ways) {
      world.directory.reset();
      const { status, code, message } = await world.signIn(name, password);
      answers.push({ status, code, message });
      expect(world.directory.connections).toBe(1);
      expect(world.directory.searches).toHaveLength(1);
      expect(world.directory.binds).toHaveLength(2);
      expect(world.directory.binds[0]?.dn).toBe(SERVICE.dn);
    }
    expect(answers[0]).toMatchObject({ status: 401, code: "unauthenticated" });
    expect(answers).toEqual(ways.map(() => answers[0]));
  });

  it("answer no sooner than the longest of them usually takes", async () => {
    const round = 400;
    const timed = await ldapWorld({
      entries: [ada, bo, ...twins],
      ldap: { refusalTakesMs: round },
    });
    try {
      for (const [, name, password] of ways) {
        const started = performance.now();
        await timed.signIn(name, password);
        // Timers may fire a little early by this clock.
        expect(performance.now() - started, name).toBeGreaterThan(round - 5);
      }
    } finally {
      await timed.stop();
    }
  });

  it("are told apart to an administrator who tries, and in no log", async () => {
    const said = [];
    for (const [, name, password] of ways) {
      const answer = await world.try(name, password);
      said.push(answer.status === "failed" ? [answer.failure, answer.said] : null);
      await world.signIn(name, password);
    }
    expect(said).toEqual([
      ["refused", expect.stringMatching(/none does/)],
      ["refused", expect.stringMatching(/More than one entry/)],
      ["refused", expect.stringMatching(/did not take the password/)],
    ]);
    const written = JSON.stringify(world.server.logs.lines);
    expect(written).not.toMatch(/none does|More than one entry|did not take the password/);
  });
});

describe("guessing", () => {
  it("sends on a few wrong passwords in a row for one person, however their name is typed, and locks no one out of the directory", async () => {
    const other = await ldapWorld({
      entries: [ada, bo],
      settings: { loginAttributes: "uid, mail", wrongPasswords: 4 },
    });
    try {
      other.directory.lockAfter = 5;
      const typed = ["ada", "ADA", "ada@example.com", " ada", "Ada@example.com", "aDa", "ada "];
      const answers = [];
      for (const [index, name] of typed.entries()) {
        // Twenty minutes after the first ones: what counts is how many in a row.
        if (index === 2) await elapse(other.server, 20 * 60_000);
        answers.push(await other.signIn(name, "wrong"));
      }
      expect(other.directory.failures.get(ada.dn.toLowerCase())).toBe(4);
      // Even the right one is not tried now, and nothing says that it was not.
      answers.push(await other.signIn("ada", "ada's password"));
      expect(new Set(answers.map(({ status, message }) => `${status} ${message}`)).size).toBe(1);
      expect(other.directory.failures.get(ada.dn.toLowerCase())).toBe(4);
      // Someone else is not held back.
      expect((await other.signIn("bo", "bo's password")).status).toBe(200);
      // The wait is from the last one tried.
      await elapse(other.server, 29 * 60_000);
      expect((await other.signIn("ada", "ada's password")).status).toBe(401);
      await elapse(other.server, 2 * 60_000);
      expect((await other.signIn("ada", "ada's password")).status).toBe(200);
      // A right one begins the count again.
      for (let round = 0; round < 4; round++) await other.signIn("ada", "wrong");
      expect(other.directory.failures.get(ada.dn.toLowerCase())).toBe(4);
    } finally {
      await other.stop();
    }
  });

  it("counts a right password as no guess, whatever is asked after it", async () => {
    // Its groups are where the directory has nothing: every sign-in fails once the password was taken.
    const other = await ldapWorld({
      entries: [ada],
      settings: {
        wrongPasswords: 1,
        groups: "search",
        groupBase: "ou=nowhere,dc=example,dc=com",
      },
    });
    try {
      other.directory.lockAfter = 2;
      for (let round = 0; round < 3; round++) {
        expect((await other.signIn("ada", "ada's password")).code).toBe("unavailable");
      }
      await other.change({ settings: settingsFor(other.directory, { wrongPasswords: 1 }) });
      expect((await other.signIn("ada", "ada's password")).status).toBe(200);
      // A wrong one is still held to its one.
      for (let round = 0; round < 3; round++) await other.signIn("ada", "wrong");
      expect(other.directory.failures.get(ada.dn.toLowerCase())).toBe(1);
    } finally {
      await other.stop();
    }
  });

  it.each([
    ["is busy", { bindCode: 51 }, 503],
    ["sends Novi elsewhere", { referral: { to: "ldap://127.0.0.1:1", for: "bind" } }, 401],
  ] as [string, DirectoryMisbehaviour, number][])(
    "counts nothing against a person whose password the directory did not look at: one that %s",
    async (_what, misbehave, status) => {
      const other = await ldapWorld({ entries: [ada], settings: { wrongPasswords: 1 } });
      try {
        other.directory.misbehave = misbehave;
        for (let round = 0; round < 2; round++) {
          expect((await other.signIn("ada", "ada's password")).status).toBe(status);
        }
        other.directory.misbehave = {};
        expect((await other.signIn("ada", "ada's password")).status).toBe(200);
      } finally {
        await other.stop();
      }
    },
  );

  describe("while the directory refuses someone without judging their password", () => {
    const refusals: [string, { policy: PasswordPolicy } | { bindCode: number }][] = [
      ["their account is marked locked", { policy: { error: 1, refuses: true } }],
      ["their account is marked locked, beside a success", { policy: { error: 1 } }],
      ["a rule it holds passwords to (19)", { bindCode: 19 }],
      ["it is not willing (53)", { bindCode: 53 }],
      ["the operation failed (1)", { bindCode: 1 }],
      ["something else failed (80)", { bindCode: 80 }],
    ];

    it.each(refusals)(
      "counts nothing, says no more than to a wrong password, and lets them in at once afterwards: %s",
      async (_why, refusal) => {
        const other = await ldapWorld({ entries: [ada, bo], settings: { wrongPasswords: 1 } });
        try {
          const { browser: _wrong, ...wrong } = await other.signIn("bo", "wrong");
          expect(wrong).toMatchObject({ status: 401, code: "unauthenticated" });
          if ("policy" in refusal) {
            other.directory.policies.set(ada.dn.toLowerCase(), refusal.policy);
          } else other.directory.misbehave = refusal;
          for (let round = 0; round < 3; round++) {
            const { browser, ...answer } = await other.signIn("ada", "ada's password");
            expect(answer).toEqual(wrong);
            expect(browser.jar.size).toBe(0);
          }
          // An administrator who tries hears that it is not the password.
          expect(await other.try("ada", "ada's password")).toEqual({
            status: "failed",
            failure: "refused",
            problem: null,
            said: expect.stringMatching(/without judging the password.*locked/),
          });
          // Unlocked there, or let in again: the right password signs in at once.
          other.directory.policies.clear();
          other.directory.misbehave = {};
          expect((await other.signIn("ada", "ada's password")).status).toBe(200);
        } finally {
          await other.stop();
        }
      },
    );

    it("gives back that guess alone: wrong ones answered before it still count", async () => {
      const other = await ldapWorld({ entries: [ada], settings: { wrongPasswords: 2 } });
      try {
        await other.signIn("ada", "wrong");
        other.directory.policies.set(ada.dn.toLowerCase(), { error: 1, refuses: true });
        for (let round = 0; round < 3; round++) await other.signIn("ada", "wrong");
        other.directory.policies.clear();
        // Two are let through in all, the one before the lock and one after it.
        for (let round = 0; round < 3; round++) await other.signIn("ada", "wrong");
        expect(other.directory.failures.get(ada.dn.toLowerCase())).toBe(2);
      } finally {
        await other.stop();
      }
    });

    it("counts one it answers as a wrong password, which nothing tells apart from one", async () => {
      const other = await ldapWorld({ entries: [ada], settings: { wrongPasswords: 1 } });
      try {
        // Locked from elsewhere, by a directory that says only that name and password do not match.
        other.directory.lockAfter = 1;
        other.directory.failures.set(ada.dn.toLowerCase(), 1);
        expect((await other.signIn("ada", "ada's password")).status).toBe(401);
        // Unlocked there, they wait out Novi's half hour.
        other.directory.failures.clear();
        expect((await other.signIn("ada", "ada's password")).status).toBe(401);
        await elapse(other.server, 31 * 60_000);
        expect((await other.signIn("ada", "ada's password")).status).toBe(200);
      } finally {
        await other.stop();
      }
    });
  });

  it("counts one the connection broke under: the directory may have", async () => {
    const other = await ldapWorld({ entries: [ada], settings: { wrongPasswords: 1 } });
    try {
      other.directory.misbehave = { breaksOn: "their bind" };
      expect((await other.signIn("ada", "ada's password")).code).toBe("unavailable");
      other.directory.misbehave = {};
      expect((await other.signIn("ada", "ada's password")).status).toBe(401);
      await elapse(other.server, 31 * 60_000);
      expect((await other.signIn("ada", "ada's password")).status).toBe(200);
    } finally {
      await other.stop();
    }
  });

  describe("each guess by itself", () => {
    const at = (person: string, most: number) => takeGuess(world.server.services, person, most);
    /** How many more guesses at `person` there is room for, by making them; none is left counted. */
    const room = async (person: string, most: number) => {
      const made = [];
      for (let guess = await at(person, most); guess !== null; guess = await at(person, most)) {
        made.push(guess);
      }
      for (const guess of made) await guess.answered("not-judged");
      return made.length;
    };
    const later = () => new Promise((resolve) => setTimeout(resolve, 3));

    it("a right one leaves those still out, and those answered since it was sent", async () => {
      const early = await at("ada", 5);
      await early?.answered("wrong");
      await later();
      const right = await at("ada", 5);
      const wrong = await at("ada", 5);
      const out = await at("ada", 5);
      expect([right, wrong, out]).not.toContain(null);
      await wrong?.answered("wrong");
      expect(await room("ada", 5)).toBe(1);
      await right?.answered("right");
      // The one before it is forgotten, with its own; the directory may have counted the others after it.
      expect(await room("ada", 5)).toBe(3);
      await out?.answered("right");
      expect(await room("ada", 5)).toBe(4);
    });

    it("two counted, one of them right: the other still counts", async () => {
      const [first, second] = [await at("ada", 2), await at("ada", 2)];
      expect(await at("ada", 2)).toBeNull();
      await first?.answered("right");
      expect(await room("ada", 2)).toBe(1);
      await second?.answered("wrong");
      expect(await room("ada", 2)).toBe(1);
    });

    it("no more than there is room for are let through at once", async () => {
      const guesses = await Promise.all(Array.from({ length: 12 }, () => at("ada", 4)));
      expect(guesses.filter((guess) => guess !== null)).toHaveLength(4);
      // Another person's are their own.
      expect(await room("bo", 4)).toBe(4);
    });

    it("one never answered counts for half an hour", async () => {
      expect(await at("ada", 1)).not.toBeNull();
      await elapse(world.server, 29 * 60_000);
      expect(await at("ada", 1)).toBeNull();
      await elapse(world.server, 2 * 60_000);
      expect(await at("ada", 1)).not.toBeNull();
    });

    it("holds as many as a provider's settings may allow", async () => {
      expect(await room("ada", MAX_GUESSES)).toBe(MAX_GUESSES);
    });
  });

  it("is noted once in the activity log, by the person's account when they have one", async () => {
    const other = await ldapWorld({ entries: [ada], settings: { wrongPasswords: 1 } });
    try {
      const { browser } = await other.signIn("ada", "ada's password");
      const { user } = await browser.ok(meRoutes.get, {});
      for (let round = 0; round < 4; round++) await other.signIn("ada", "wrong");
      const noted = rowsOf(
        await other.server.services.db.execute(
          sql`select entity_id from audit_events where action = 'user.sign-in-limited'`,
        ),
      );
      expect(noted).toEqual([{ entity_id: user.id }]);
    } finally {
      await other.stop();
    }
  });

  it("is held to ten for one name from one address, as Novi's own passwords are", async () => {
    const browser = new Browser(world.server, { ip: ownAddress() });
    for (let round = 0; round < 10; round++) {
      expect((await world.signIn("nobody", "x", browser)).status).toBe(401);
    }
    expect((await world.signIn("nobody", "x", browser)).code).toBe("rate-limited");
    // However it is written: blanks, letter case, and characters that show nothing make no other name.
    expect((await world.signIn(" NO­BODY ", "x", browser)).code).toBe("rate-limited");
    expect((await world.signIn("someone else", "x", browser)).status).toBe(401);
  });

  it("shares one count for an address with Novi's own passwords", async () => {
    const browser = new Browser(world.server, { ip: ownAddress() });
    for (let round = 0; round < 25; round++) await world.signIn(`name ${round}`, "x", browser);
    const own = (round: number) =>
      browser.fails(authRoutes.signIn, {
        body: { email: `name${round}@example.com`, password: "x" },
      });
    for (let round = 0; round < 25; round++) {
      expect((await own(round)).code).toBe("unauthenticated");
    }
    expect((await own(25)).code).toBe("rate-limited");
    expect((await world.signIn("ada", "ada's password", browser)).code).toBe("rate-limited");
  });

  it("is not counted while the directory does not answer", async () => {
    const browser = new Browser(world.server, { ip: ownAddress() });
    world.directory.misbehave = { searchCode: 52 };
    for (let round = 0; round < 12; round++) {
      expect((await world.signIn("ada", "ada's password", browser)).status).toBe(503);
    }
    world.directory.misbehave = {};
    expect((await world.signIn("ada", "ada's password", browser)).status).toBe(200);
  });
});

describe("the connection", () => {
  const own = makeCertificate(["IP:127.0.0.1", "DNS:localhost"]);
  const secure = (security: "tls" | "starttls", certificate = own, settings: FormValue = {}) =>
    ldapWorld({
      entries: [ada],
      directory: { security, certificate },
      settings: { security, caCertificate: certificate.cert, ...settings },
    });

  it("is encrypted unless an administrator says otherwise", async () => {
    const made = await world.admin.ok(signInProviderRoutes.create, {
      body: {
        type: "ldap",
        slug: "ldap-unsaid",
        name: "Unsaid",
        settings: { ...world.provider.settings, security: null, bindPassword: "x" },
      },
    });
    expect(made.settings.security).toBe("tls");
  });

  it.each(["tls", "starttls"] as const)(
    "by %s: sends nothing before the certificate is checked, and everything after it encrypted",
    async (security) => {
      const other = await secure(security);
      try {
        expect((await other.signIn("ada", "ada's password")).status).toBe(200);
        expect(other.directory.binds.map(({ encrypted }) => encrypted)).toEqual([true, true]);
        expect(other.directory.searches.map(({ encrypted }) => encrypted)).toEqual([true]);
        const clear = Buffer.concat(other.directory.clear).toString("latin1");
        expect(clear).not.toContain("password");
        expect(clear).not.toContain(SERVICE.dn);
      } finally {
        await other.stop();
      }
    },
  );

  const expired = ["-not_before", "20200101000000Z", "-not_after", "20200102000000Z"];
  const refused: [string, () => { cert: string; key: string }, FormValue, RegExp][] = [
    ["signed by no authority known here", () => own, { caCertificate: "" }, /could not verify/],
    ["for another name", () => makeCertificate(["DNS:other.example.com"]), {}, /for another name/],
    ["that has expired", () => makeCertificate(["IP:127.0.0.1"], expired), {}, /has expired/],
  ];
  describe.each(["tls", "starttls"] as const)("by %s", (security) => {
    it.each(refused)("refuses a certificate %s", async (_name, certificate, settings, said) => {
      const other = await secure(security, certificate(), settings);
      try {
        expect((await other.signIn("ada", "ada's password")).status).toBe(503);
        expect(await other.try("ada", "ada's password")).toMatchObject({
          failure: "unreachable",
          said: expect.stringMatching(said),
        });
        expect(other.directory.binds).toEqual([]);
      } finally {
        await other.stop();
      }
    });
  });

  it("sends nothing to a directory that does not upgrade it", async () => {
    const other = await secure("starttls");
    try {
      other.directory.misbehave = { noStartTls: true };
      expect((await other.signIn("ada", "ada's password")).status).toBe(503);
      expect(other.directory.binds).toEqual([]);
    } finally {
      await other.stop();
    }
  });

  it("believes nothing said in the clear before it is upgraded", async () => {
    const other = await secure("starttls");
    try {
      other.directory.misbehave = { injects: true };
      expect((await other.signIn("ada", "wrong")).status).not.toBe(200);
    } finally {
      await other.stop();
    }
  });

  it("goes only where the operator lets Novi go", async () => {
    const fenced = await ldapWorld({
      entries: [ada],
      env: { NOVI_ALLOWED_HOSTS: "10.0.0.0/8" },
    });
    try {
      expect((await fenced.signIn("ada", "ada's password")).status).toBe(503);
      expect(await fenced.try("ada", "ada's password")).toMatchObject({
        failure: "unreachable",
        said: expect.stringMatching(/NOVI_ALLOWED_HOSTS/),
      });
      expect(fenced.directory.connections).toBe(0);
    } finally {
      await fenced.stop();
    }
  });

  it("goes to no address Novi never reaches, nor to this machine by another name", async () => {
    const asked: string[] = [];
    const other = await ldapWorld({
      entries: [ada],
      settings: { host: "ldap.example.com" },
      ldap: {
        async lookup(host) {
          asked.push(host);
          // The second answer is another: an address looked up twice could be two.
          return [{ address: asked.length === 1 ? "169.254.169.254" : "127.0.0.1", family: 4 }];
        },
      },
    });
    try {
      for (const said of [/does not let Novi reach|does not connect/, /leads to this machine/]) {
        expect(await other.try("ada", "ada's password")).toMatchObject({
          failure: "unreachable",
          said: expect.stringMatching(said),
        });
      }
      expect(asked).toEqual(["ldap.example.com", "ldap.example.com"]);
      expect(other.directory.connections).toBe(0);
    } finally {
      await other.stop();
    }
  });
});

describe("a directory that sends Novi elsewhere", () => {
  it.each(["search", "bind", "beside"] as const)("is not followed: %s", async (where) => {
    const elsewhere = await startTestDirectory({ entries: [ada], anonymous: true });
    try {
      world.directory.misbehave = {
        referral: { to: `ldap://127.0.0.1:${elsewhere.port}/${PEOPLE}`, for: where },
      };
      const { status } = await world.signIn("ada", "ada's password");
      // Beside the entries it is only passed over; in place of an answer there is none.
      expect(status).toBe({ search: 503, bind: 401, beside: 200 }[where]);
      expect(elsewhere.connections).toBe(0);
    } finally {
      await elsewhere.close();
    }
  });
});

/** Novi's wait for a directory that is not going to answer, where nothing else is asked of it. */
const SOON = 300;

describe("a directory that is down or broken", () => {
  let world: LdapWorld;
  beforeAll(async () => {
    world = await ldapWorld({ entries: [ada], ldap: { timeoutMs: SOON } });
  });
  afterAll(() => world.stop());
  beforeEach(() => world.directory.reset());

  const ways: [string, DirectoryMisbehaviour][] = [
    ["takes a bind and says nothing", { silentOn: "bind" }],
    ["takes a search and says nothing", { silentOn: "search" }],
    ["answers slowly", { delayMs: 2 * SOON }],
    ["closes in the middle of a bind's answer", { breaksOn: "bind" }],
    ["closes in the middle of a search's answer", { breaksOn: "search" }],
    ["answers without end", { endless: true }],
    ["answers with something else", { garbage: true }],
    ["says it is unavailable", { searchCode: 52 }],
    ["says it is busy when asked to bind", { bindCode: 51 }],
  ];
  it.each(ways)("fails plainly, for itself alone: one that %s", async (_name, misbehave) => {
    world.directory.misbehave = misbehave;
    const failing = world.signIn("ada", "ada's password");
    // The other way in goes on meanwhile.
    const own = new Browser(world.server, { ip: ownAddress() });
    const password = await own.call(authRoutes.signIn, {
      body: { email: "admin@example.com", password: "correct horse" },
    });
    expect(password.status).toBe(200);
    const { status, message, browser } = await failing;
    expect(status).toBe(503);
    expect(message).toMatch(/Acme/);
    expect(message).not.toContain(SECRET_TEXT);
    expect(browser.cookies("novi_session")).toEqual([]);
    // Nothing is left waiting on it.
    await waitFor(() => world.directory.open() === 0, "the connections to close");
  });
});

describe("a trial", () => {
  it("sends the password nowhere when the provider changed since the page showed it", async () => {
    const [here, there] = [
      await ldapWorld({ entries: [ada] }),
      await startTestDirectory({ entries: [] }),
    ];
    try {
      const { revision } = here.provider;
      // Another administrator has it go somewhere else.
      await here.change({ settings: settingsFor(there) });
      const refused = await here.admin.fails(
        signInProviderRoutes.tryHere,
        {
          params: { id: here.provider.id },
          body: { revision, name: "ada", password: "ada's password" },
        },
        "conflict",
      );
      expect(refused.message).toMatch(/^Someone changed Acme since you opened it\./);
      expect([here.directory.connections, there.connections]).toEqual([0, 0]);
    } finally {
      await here.stop();
      await there.close();
    }
  });
});

describe("what is written down", () => {
  it("holds no password, and nothing the directory said", async () => {
    const secrets = {
      service: "service-secret-9d1c",
      person: "person-secret-4b7e",
      wrong: "wrong-secret-77aa",
      claim: "claim-value-51f0",
    };
    const watched = await ldapWorld({
      entries: [entryOf("quinn", secrets.person, { department: [secrets.claim] })],
      directory: { service: { dn: SERVICE.dn, password: secrets.service } },
      settings: { bindPassword: secrets.service },
      attributeMappings: [{ claim: "department", attribute: "department" }],
      ldap: { timeoutMs: SOON },
    });
    try {
      const answers: unknown[] = [];
      const ask = async (password: string) => {
        answers.push(await watched.signIn("quinn", password));
        const tried = await watched.try("quinn", password);
        answers.push(tried.status === "failed" ? tried : null);
      };
      for (const misbehave of [
        {},
        { silentOn: "bind" as const },
        { breaksOn: "search" as const },
        { garbage: true },
        { searchCode: 1 },
        { bindCode: 53 },
      ]) {
        watched.directory.misbehave = misbehave;
        await ask(secrets.person);
        await ask(secrets.wrong);
      }
      watched.directory.misbehave = {};
      const shown = [
        await watched.admin.ok(signInProviderRoutes.get, { params: { id: watched.provider.id } }),
        await watched.admin.ok(signInProviderRoutes.list, {}),
        await watched.admin.ok(signInProviderRoutes.check, {
          body: {
            type: "ldap",
            settings: { ...watched.provider.settings, bindPassword: secrets.wrong },
          },
        }),
      ];
      expect(watched.provider.secrets).toEqual({ bindPassword: { set: true } });

      const db = watched.server.services.db;
      const kept = JSON.stringify({
        logs: watched.server.logs.lines,
        audit: rowsOf(await db.execute(sql`select * from audit_events`)),
        providers: rowsOf(await db.execute(sql`select * from sign_in_providers`)),
        limits: rowsOf(await db.execute(sql`select * from rate_limits`)),
        users: rowsOf(await db.execute(sql`select * from users`)),
        identities: rowsOf(await db.execute(sql`select * from identities`)),
        sessions: rowsOf(await db.execute(sql`select * from sessions`)),
      });
      for (const text of [secrets.service, secrets.person, secrets.wrong, SECRET_TEXT]) {
        expect(kept).not.toContain(text);
        expect(JSON.stringify([answers, shown])).not.toContain(text);
      }
      // What a mapping took from a claim is on the person, and nowhere in the logs.
      expect(JSON.stringify(watched.server.logs.lines)).not.toContain(secrets.claim);
      expect(JSON.stringify(watched.server.logs.lines)).not.toContain("quinn");
    } finally {
      await watched.stop();
    }
  });
});

describe("who may use it", () => {
  type Who = "admin" | "person" | "nobody";
  type Call = (client: TestClient, id: string) => Promise<CallResult>;
  let clients: Record<Who, () => TestClient>;
  const ids = { on: "", off: "", none: "00000000-0000-7000-8000-00000000dead" };
  beforeAll(async () => {
    const person = await world.server.addUser(world.admin, {
      email: "plain@example.com",
      name: "Plain",
    });
    clients = {
      admin: () => world.admin,
      person: () => person,
      nobody: () => world.server.client({ ip: ownAddress() }),
    };
    const made = await world.admin.ok(signInProviderRoutes.create, {
      body: {
        type: "ldap",
        slug: "ldap-off",
        name: "Off",
        settings: { ...world.provider.settings, bindPassword: SERVICE.password },
      },
    });
    ids.on = world.provider.id;
    ids.off = made.id;
  });

  const typed = { name: "ada", password: "ada's password" };
  const tryIt: Call = (client, id) =>
    client.call(signInProviderRoutes.tryHere, { params: { id }, body: { revision: 1, ...typed } });
  const signIn: Call = (client, id) =>
    client.call(authRoutes.signInThrough, { params: { id }, body: typed });
  const goOn: Call = (client, id) =>
    client.call(authRoutes.continueThrough, { params: { id }, body: { asked: true } });
  const goThere: Call = (client, id) =>
    client.call(authRoutes.startProvider, { params: { id }, body: {} });

  const cases: [string, Who, keyof typeof ids, Call, string][] = [
    ["try it", "admin", "on", tryIt, "allowed"],
    ["try it", "person", "on", tryIt, "forbidden"],
    ["try it", "nobody", "on", tryIt, "unauthenticated"],
    ["try one that is off", "admin", "off", tryIt, "allowed"],
    ["try one that is off", "person", "off", tryIt, "forbidden"],
    ["try none", "admin", "none", tryIt, "not-found"],
    ["sign in", "nobody", "on", signIn, "allowed"],
    ["sign in at one that is off", "nobody", "off", signIn, "not-found"],
    ["sign in at one that is off", "admin", "off", signIn, "not-found"],
    ["sign in at none", "nobody", "none", signIn, "not-found"],
    ["go on as whoever the request names", "nobody", "on", goOn, "not-found"],
    ["be sent away to it", "nobody", "on", goThere, "not-found"],
  ];
  it.each(cases)("%s, as %s", async (_what, who, which, call, expected) => {
    const answer = await call(clients[who](), ids[which]);
    const code = (answer.body as { error?: { code: string } }).error?.code ?? "allowed";
    expect(code).toBe(expected);
  });

  it("only from Novi's own pages", async () => {
    const elsewhere = await world.server
      .client()
      .call(
        authRoutes.signInThrough,
        { params: { id: world.provider.id }, body: typed },
        { origin: "https://elsewhere.example" },
      );
    expect(elsewhere.status).toBe(403);
    expect(world.directory.connections).toBe(0);
  });

  it("only by people under the search base", async () => {
    world.directory.entries.push({
      dn: `cn=service,${GROUPS}`,
      password: "a group's password",
      attributes: { uid: ["service"], entryUUID: ["id-of-service"] },
    });
    expect((await world.signIn("service", "a group's password")).status).toBe(401);
  });
});
