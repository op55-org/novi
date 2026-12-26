import {
  ADMIN_GROUP_ID,
  authRoutes,
  groupRoutes,
  meRoutes,
  signInSettingsRoutes,
  userRoutes,
} from "@novi/core";
import { eq, sql } from "drizzle-orm";
import { afterEach, describe, expect, it } from "vitest";
import { users } from "../src/db/schema.ts";
import { ADMIN_LOCK, administratorsWhoCanSignIn } from "../src/identity/administrators.ts";
import {
  CLUSTER_DATABASES,
  type Cluster,
  type ClusterDatabaseKind,
  startCluster,
} from "./support/cluster.ts";
import { waitFor } from "./support/cluster-runs.ts";
import { freshDatabase, hasPostgres, ON_REAL_SESSIONS, testSession } from "./support/postgres.ts";
import { createTestServer, type TestClient, type TestServer } from "./support/server.ts";
import { person, ssoWorld } from "./support/sso.ts";

/**
 * One rule keeps an administrator who can sign in (active, in
 * Administrators, with a password while single sign-on is not required or
 * an identity at a provider people can sign in through): every door that can take away an
 * administrator, a way in, or a membership of Administrators asks it under
 * the administrators' lock. An administrator who cannot sign in (invited,
 * never come) does not count.
 *
 * Two changes at once, each allowed alone, are judged one after the other:
 * both are held past their access checks (on PGlite, the second server's
 * transaction waits until the first server's change is done; on
 * PostgreSQL, both wait at the administrators' lock, which the test holds),
 * so the second sees the first, and is refused for what it would leave,
 * with 409. A person no longer an administrator when they ask is refused
 * by the access check, with 403.
 */

const STRANDS =
  /^.* would leave Novi with no administrator who can sign in\. First make someone else who can sign in an administrator\.$/;

/** How many administrators can sign in, as the rule counts them. */
async function canSignIn({ services }: Pick<TestServer, "services">): Promise<number> {
  return (await administratorsWhoCanSignIn(services, services.db, null)).length;
}

interface Door {
  who: string;
  what: string;
  act: () => Promise<{ status: number; body: unknown }>;
  answer: number;
}

/** The doors, one after another, each with the answer it must give. */
async function doors(server: TestServer): Promise<void> {
  const ada = await server.setupAdmin();
  const adaId = (await ada.me()).user.id;
  const ivy = await ada.ok(userRoutes.create, {
    body: { email: "ivy@example.com", name: "Ivy", groupIds: [ADMIN_GROUP_ID] },
  });
  const ivyId = ivy.user.id;
  // Read as the database has it: who may read a person changes along the table.
  const revisionOf = async (id: string) => {
    const [row] = await server.services.db
      .select({ revision: users.revision })
      .from(users)
      .where(eq(users.id, id));
    return row?.revision ?? 0;
  };
  const deactivate = (by: TestClient, id: string) => async () =>
    by.call(userRoutes.update, {
      params: { id },
      body: { revision: await revisionOf(id), active: false },
    });
  const takeOut = (by: TestClient, id: string) => () =>
    by.call(groupRoutes.removeMember, { params: { id: ADMIN_GROUP_ID, userId: id } });
  const takeOutOnTheirPage = (by: TestClient, id: string) => async () =>
    by.call(userRoutes.update, {
      params: { id },
      body: { revision: await revisionOf(id), groupIds: [] },
    });

  // Ada is the one administrator who can sign in; Ivy, invited, is active but cannot.
  expect(await canSignIn(server)).toBe(1);
  const offered = await ada.ok(userRoutes.list, {});
  const hint = (id: string) => offered.users.find((user) => user.id === id)?.canDeactivate;
  expect([hint(adaId), hint(ivyId)]).toEqual([false, true]);
  const members = await ada.ok(groupRoutes.members, { params: { id: ADMIN_GROUP_ID } });
  expect(members.members.find((member) => member.user.id === adaId)?.canRemove).toBe(false);

  const first: Door[] = [
    {
      who: "Ada",
      what: "takes herself out of Administrators",
      act: takeOut(ada, adaId),
      answer: 409,
    },
    {
      who: "Ada",
      what: "takes herself out on her page",
      act: takeOutOnTheirPage(ada, adaId),
      answer: 409,
    },
    { who: "Ada", what: "deactivates herself", act: deactivate(ada, adaId), answer: 409 },
    {
      who: "Ada",
      what: "deletes Administrators",
      act: () => ada.call(groupRoutes.delete, { params: { id: ADMIN_GROUP_ID } }),
      answer: 403,
    },
    {
      who: "Ada",
      what: "deactivates Ivy, who cannot sign in",
      act: deactivate(ada, ivyId),
      answer: 200,
    },
  ];
  await walk(server, first);

  // Bea comes with a password and is made an administrator.
  const bea = await server.addUser(ada, {
    email: "bea@example.com",
    name: "Bea",
    groupIds: [ADMIN_GROUP_ID],
  });
  const beaId = (await bea.me()).user.id;
  const second: Door[] = [
    { who: "Bea", what: "takes Ada out of Administrators", act: takeOut(bea, adaId), answer: 200 },
    { who: "Ada, no longer one", what: "takes Bea out", act: takeOut(ada, beaId), answer: 403 },
    { who: "Bea", what: "takes herself out", act: takeOut(bea, beaId), answer: 409 },
    { who: "Bea", what: "deactivates herself", act: deactivate(bea, beaId), answer: 409 },
    { who: "Bea", what: "deactivates Ada", act: deactivate(bea, adaId), answer: 200 },
  ];
  await walk(server, second);
}

async function walk(server: TestServer, table: readonly Door[]): Promise<void> {
  for (const door of table) {
    const answer = await door.act();
    expect([door.who, door.what, answer.status]).toEqual([door.who, door.what, door.answer]);
    if (answer.status === 409) {
      const { error } = answer.body as { error: { message: string } };
      expect(error.message).toMatch(STRANDS);
    }
    expect(await canSignIn(server)).toBeGreaterThan(0);
  }
}

describe("the doors that can take away the last administrator who can sign in", () => {
  it("each asks the one rule, on PGlite", async () => {
    const server = await createTestServer();
    try {
      await doors(server);
    } finally {
      await server.stop();
    }
  });

  it.skipIf(!hasPostgres)(`each asks the one rule, ${ON_REAL_SESSIONS}`, async () => {
    const database = await freshDatabase();
    try {
      const server = await createTestServer({ database: await database.open() });
      try {
        await doors(server);
      } finally {
        await server.stop();
      }
    } finally {
      await database.drop();
    }
  });
});

let cluster: Cluster | null = null;
afterEach(async () => {
  await cluster?.stop();
  cluster = null;
});

/** Statements of a change of people or groups: what the stage holds on PGlite. */
const changesPeople = (text: string, where: string) =>
  text === "begin" && /identity\/(people|groups)\.ts/.test(where);

/**
 * Runs `first` on server 0 and `second` on server 1 so that both have
 * passed their access checks before either change is judged, and returns
 * their answers' statuses, sorted.
 */
async function atOnce(
  on: Cluster,
  first: () => Promise<{ status: number }>,
  second: () => Promise<{ status: number }>,
): Promise<string> {
  if (on.kind === "pglite") {
    const held = on.servers[1]?.stage.hold(changesPeople);
    const later = second();
    await held?.reached;
    const sooner = await first();
    held?.release();
    return [sooner.status, (await later).status].sort().join("+");
  }
  const side = await testSession(on.url ?? "");
  try {
    await side.query("begin");
    await side.query("select pg_advisory_xact_lock($1)", [ADMIN_LOCK]);
    const both = Promise.all([first(), second()]);
    await waitFor(async () => (await waitingForTheLock(side.query)) === 2);
    await side.query("commit");
    return (await both)
      .map((answer) => answer.status)
      .sort()
      .join("+");
  } finally {
    await side.end();
  }
}

/** How many sessions of this database wait for an advisory lock. */
async function waitingForTheLock(
  query: (text: string, values?: unknown[]) => Promise<Record<string, unknown>[]>,
): Promise<number> {
  const [row] = await query(
    "select count(*)::int as n from pg_locks l join pg_database d on d.oid = l.database where d.datname = current_database() and l.locktype = 'advisory' and not l.granted",
  );
  return Number(row?.n ?? 0);
}

describe("two changes at once that would each be allowed alone", () => {
  it.each(CLUSTER_DATABASES)(
    "leave one administrator who can sign in: the second judged is refused, on %s",
    async (kind: ClusterDatabaseKind) => {
      const on = await startCluster({ servers: 2, statementLimit: 1, database: kind });
      cluster = on;
      const novi = on.servers[0]?.novi;
      if (!novi) throw new Error("The cluster has no server.");
      const ada = on.client(0, "admin");
      const adaId = (await ada.me()).user.id;
      const ana = on.client(1, "analyst");
      const anaId = (await ana.me()).user.id;
      const both = async () => {
        await on.db.execute(
          sql`update users set active = true, deactivated_at = null where id in (${adaId}, ${anaId})`,
        );
        for (const id of [adaId, anaId]) {
          await on.db.execute(
            sql`insert into memberships (group_id, user_id, origin, created_at) values (${ADMIN_GROUP_ID}, ${id}, 'manual', now()) on conflict do nothing`,
          );
        }
        expect(await canSignIn(novi)).toBe(2);
        // Deactivating ends sessions: each signs in again.
        for (const [client, email, password] of [
          [ada, "admin@example.com", "correct horse"],
          [ana, "analyst@example.com", "a good password"],
        ] as const) {
          if ((await client.call(meRoutes.get, {})).status !== 200) {
            await client.ok(authRoutes.signIn, { body: { email, password } });
          }
        }
      };
      const revisionOf = async (id: string) =>
        (await ada.ok(userRoutes.get, { params: { id } })).revision;
      const takeOut = (by: TestClient, id: string) => () =>
        by.call(groupRoutes.removeMember, { params: { id: ADMIN_GROUP_ID, userId: id } });
      const deactivate = (by: TestClient, id: string, revision: number) => () =>
        by.call(userRoutes.update, { params: { id }, body: { revision, active: false } });

      const pairs = [
        {
          what: "each takes the other out of Administrators",
          pair: () => [takeOut(ada, anaId), takeOut(ana, adaId)],
        },
        {
          what: "each deactivates the other",
          pair: async () => [
            deactivate(ada, anaId, await revisionOf(anaId)),
            deactivate(ana, adaId, await revisionOf(adaId)),
          ],
        },
        {
          what: "one takes the other out, who deactivates the first",
          pair: async () => [takeOut(ada, anaId), deactivate(ana, adaId, await revisionOf(adaId))],
        },
      ];
      for (const { what, pair } of pairs) {
        await both();
        const [first, second] = await pair();
        if (!first || !second) throw new Error("A pair is two changes.");
        const answers = await atOnce(on, first, second);
        expect([what, answers, await canSignIn(novi)]).toEqual([what, "200+409", 1]);
      }
    },
    120_000,
  );

  it.skipIf(!hasPostgres)(
    `leave one when one requires single sign-on as the other takes them out of Administrators, ${ON_REAL_SESSIONS}`,
    async () => {
      const database = await freshDatabase();
      try {
        const world = await ssoWorld({
          admission: { newPeople: "none", domains: ["example.com"], existingAccounts: true },
          database: await database.open({ poolSize: 6 }),
        });
        try {
          // Ada signs in through the provider too; Bea has a password only.
          const ada = await world.signIn(
            person("ada-1", { email: "admin@example.com", email_verified: true }),
          );
          expect(ada.failed).toBeNull();
          const adaId = (await ada.browser.ok(meRoutes.get, {})).user.id;
          const bea = await world.server.addUser(world.admin, {
            email: "bea@example.com",
            name: "Bea",
            groupIds: [ADMIN_GROUP_ID],
          });
          const { revision } = await ada.browser.ok(signInSettingsRoutes.get, {});
          const side = await testSession(database.url);
          try {
            await side.query("begin");
            await side.query("select pg_advisory_xact_lock($1)", [ADMIN_LOCK]);
            const answers = Promise.all([
              ada.browser.call(signInSettingsRoutes.update, { body: { revision, required: true } }),
              bea.call(groupRoutes.removeMember, { params: { id: ADMIN_GROUP_ID, userId: adaId } }),
            ]);
            await waitFor(async () => (await waitingForTheLock(side.query)) === 2);
            await side.query("commit");
            const statuses = (await answers).map((answer) => answer.status).sort();
            expect(statuses.join("+")).toBe("200+409");
          } finally {
            await side.end();
          }
          expect(await canSignIn(world.server)).toBe(1);
        } finally {
          await world.stop();
        }
      } finally {
        await database.drop();
      }
    },
    120_000,
  );
});
