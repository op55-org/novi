import { type AdmissionInput, meRoutes, userRoutes } from "@novi/core";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { identities, users } from "../src/db/schema.ts";
import { memoryLogger } from "../src/platform/logger.ts";
import { pgliteDatabase } from "./support/cluster.ts";
import type { TestPerson } from "./support/oidc-provider.ts";
import { person, type SsoWorld, ssoWorld } from "./support/sso.ts";
import type { Held, Stage } from "./support/stage.ts";

/**
 * First sign-ins at the same time, the steps of one between another's:
 * each statement sees what the others committed (`support/stage.ts`), and
 * one sign-in is held between two of its reads while another goes through.
 * On a PostgreSQL server, where they interleave by themselves, they are in
 * `sso-postgres.test.ts`.
 */

let world: SsoWorld;
let stage: Stage;
let close: () => Promise<void>;
let n = 0;

beforeAll(async () => {
  const shared = await pgliteDatabase("none", "interleaved");
  await shared.migrate();
  const reach = await shared.open(0, memoryLogger("warn"));
  stage = reach.stage;
  world = await ssoWorld({ database: reach.database });
  close = async () => {
    await world.stop();
    await shared.close(() => {});
  };
});
afterAll(() => close());

const verified = (email: string, claims: Record<string, unknown> = {}): TestPerson =>
  person(`sub-${++n}`, { email, email_verified: true, ...claims });

/** Holds the next look for an account by its address: the sign-in has read that its identity is new. */
const beforeTheAddress = () =>
  stage.hold((text) => /from "users" where \("users"\."email" = \$1/.test(text));
/** Holds the next lock of an account: the sign-in has found it by its address. */
const beforeTheLock = () => stage.hold((text) => /from "users" .*for update/.test(text));

/** Signs `first` in as far as `held`, then `second` to its end, then `first` to its own. */
async function around(
  held: Held,
  first: TestPerson,
  second: TestPerson,
  meanwhile?: (userId: string) => Promise<void>,
) {
  const begun = world.signIn(first);
  await held.reached;
  const other = await world.signIn(second);
  if (meanwhile) await meanwhile((await other.browser.ok(meRoutes.get, {})).user.id);
  held.release();
  return { first: await begun, second: other };
}

/** What the server logged of the last sign-in its rules refused. */
const refusal = () =>
  world.server.logs.lines.findLast(
    (line) => line.msg === "A sign-in through a provider was refused by its rules.",
  )?.failure;

/** The accounts with an address, and their identities' subjects. */
async function kept(email: string) {
  const { db } = world.server.services;
  const accounts = await db.select({ id: users.id }).from(users).where(eq(users.email, email));
  const subjects = await db
    .select({ subject: identities.subject })
    .from(identities)
    .innerJoin(users, eq(users.id, identities.userId))
    .where(eq(users.email, email));
  return { accounts: accounts.length, subjects: subjects.map((row) => row.subject) };
}

const rules = (changes: Partial<AdmissionInput>) =>
  world.change({
    admission: {
      newPeople: "anyone",
      domains: ["example.com"],
      requiredClaim: null,
      existingAccounts: true,
      ...changes,
    },
  });

describe("two first sign-ins of one person at once", () => {
  it.each([
    { existingAccounts: true, accounts: "may join" },
    { existingAccounts: false, accounts: "may not join" },
  ])("both land signed in, to one new account, where existing ones $accounts", async (setting) => {
    await rules({ existingAccounts: setting.existingAccounts });
    const email = `new-${++n}@example.com`;
    const who = verified(email);
    const { first, second } = await around(beforeTheAddress(), who, who);
    expect([first.failed, second.failed]).toEqual([null, null]);
    const [x, y] = await Promise.all([
      first.browser.ok(meRoutes.get, {}),
      second.browser.ok(meRoutes.get, {}),
    ]);
    expect(x.user.id).toBe(y.user.id);
    expect(await kept(email)).toEqual({ accounts: 1, subjects: [who.sub] });
  });

  it("both land signed in to the account they were invited to", async () => {
    await rules({ newPeople: "none" });
    const email = `invited-${++n}@example.com`;
    const { user } = await world.admin.ok(userRoutes.create, {
      body: { email, name: "Invited", groupIds: [] },
    });
    const who = verified(email);
    const { first, second } = await around(beforeTheLock(), who, who);
    expect([first.failed, second.failed]).toEqual([null, null]);
    for (const { browser } of [first, second])
      expect((await browser.ok(meRoutes.get, {})).user.id).toBe(user.id);
    expect(await kept(email)).toEqual({ accounts: 1, subjects: [who.sub] });
  });

  it("meet the checks of a person who is known: one deactivated meanwhile is told so", async () => {
    await rules({});
    const email = `left-${++n}@example.com`;
    const who = verified(email);
    const { first, second } = await around(beforeTheAddress(), who, who, async (id) => {
      const { revision } = await world.admin.ok(userRoutes.get, { params: { id } });
      await world.admin.ok(userRoutes.update, {
        params: { id },
        body: { revision, active: false },
      });
    });
    expect([first.failed, second.failed]).toEqual(["deactivated", null]);
    expect(await kept(email)).toEqual({ accounts: 1, subjects: [who.sub] });
  });
});

describe("a first sign-in whose address another person's has just taken", () => {
  it.each([
    { existingAccounts: true, failure: "already-connected" },
    { existingAccounts: false, failure: "account-exists" },
  ])("is refused as $failure, and told as not admitted", async ({ existingAccounts, failure }) => {
    await rules({ existingAccounts });
    const email = `shared-${++n}@example.com`;
    const late = verified(email);
    const early = verified(email);
    const { first, second } = await around(beforeTheAddress(), late, early);
    expect([first.failed, second.failed]).toEqual(["not-admitted", null]);
    expect(refusal()).toBe(failure);
    expect(await kept(email)).toEqual({ accounts: 1, subjects: [early.sub] });
  });
});
