import {
  collectionRoutes,
  isNoviError,
  type RemovedItems,
  tokenRoutes,
  userRoutes,
} from "@novi/core";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { type Database, rowsOf } from "../src/db/database.ts";
import { isTransientConflict } from "../src/db/errors.ts";
import { COLLECTION_TREE_LOCK } from "../src/db/transactions.ts";
import { createAccessToken } from "../src/identity/access-tokens.ts";
import { loadUserSubject } from "../src/identity/subject.ts";
import { makeToken, turnOnAgents } from "./support/agents.ts";
import {
  confirmDeletion,
  DATABASES,
  lockWaiters,
  previewOf,
  trash,
  whileHeld,
} from "./support/deletions.ts";
import { ON_REAL_SESSIONS } from "./support/postgres.ts";
import { type CallResult, changePerson, type TestClient } from "./support/server.ts";
import { buildWorld, type World } from "./support/world.ts";

/**
 * A token limited to a collection, made at the very moment the collection
 * is deleted for good, by itself or with a removed person. Whichever comes
 * first is waited for: a token that is there first refuses the deletion,
 * whose preview did not hold it, and one that comes second finds the
 * collection gone. Only real sessions interleave, so only they are tried.
 */

const onPostgres = DATABASES.find(({ name }) => name === ON_REAL_SESSIONS);

/** What is deleted, as confirmed once, and who makes a token limited to it meanwhile. */
interface Deleted {
  /** The collection that goes. */
  id: string;
  maker: TestClient;
  /** How many tokens a fresh preview says end. */
  shown: () => Promise<number>;
  /** Confirms it as it was shown when this was made. */
  confirm: () => Promise<CallResult>;
}

describe.skipIf(onPostgres?.skipped !== false)("a token made while its collection goes", () => {
  let world: World;
  let db: Database;
  let drop: () => Promise<void> = async () => {};

  beforeAll(async () => {
    const opened = await onPostgres?.open();
    if (!opened?.database) throw new Error("No PostgreSQL.");
    drop = opened.drop;
    world = await buildWorld({ database: opened.database });
    db = world.server.services.db;
    await turnOnAgents(world.admin);
  }, 120_000);
  afterAll(async () => {
    await world?.server.stop();
    await drop();
  });

  let made = 0;

  async function aCollection(): Promise<Deleted> {
    const { id } = await world.admin.ok(collectionRoutes.create, {
      body: { name: `Old reports ${++made}`, parentId: world.ids.shared },
    });
    await trash(world.server, world.admin, "collection", id);
    const seen = await previewOf(world.admin, "collection", id);
    return {
      id,
      maker: world.analyst,
      shown: async () => (await previewOf(world.admin, "collection", id)).tokens,
      confirm: () => confirmDeletion(world.admin, "collection", id, seen),
    };
  }

  async function aPerson(items: () => RemovedItems): Promise<Deleted> {
    const leaver = await world.server.addUser(world.admin, {
      email: `leaver${++made}@example.com`,
      name: `Lee Leaver ${made}`,
    });
    const { id, personalCollectionId } = (await leaver.me()).user;
    await changePerson(world.admin, id, { active: false });
    const read = () => world.admin.ok(userRoutes.removePreview, { params: { id } });
    const seen = await read();
    return {
      id: personalCollectionId,
      // Only an administrator sees into it.
      maker: world.admin,
      shown: async () => (await read()).tokens,
      confirm: () =>
        world.admin.call(userRoutes.remove, {
          params: { id },
          body: { revision: seen.revision, seal: seen.seal, items: items() },
        }),
    };
  }

  const CASES = [
    { what: "a collection in the trash", arrange: aCollection },
    {
      what: "a removed person's own, what is in it moved",
      arrange: () => aPerson(() => ({ do: "move", collectionId: world.ids.shared })),
    },
    {
      what: "a removed person's own, with what is in it",
      arrange: () => aPerson(() => ({ do: "delete" })),
    },
  ];

  /** The tokens limited to a collection, and whether it is there. */
  async function stored(id: string) {
    const [row] = rowsOf(
      await db.execute(sql`
        select (select count(*)::int from access_tokens where ${id}::uuid = any(collection_ids)) as tokens,
          exists(select 1 from collections where id = ${id}::uuid) as there`),
    );
    return { tokens: Number(row?.tokens), there: row?.there === true };
  }

  it.each(CASES)("before it goes: nothing is deleted, and it is shown ($what)", async (each) => {
    const { id, maker, shown, confirm } = await each.arrange();
    const makerId = (await maker.me()).user.id;
    expect(await shown()).toBe(0);
    let token: ReturnType<typeof makeToken> | undefined;
    let deletion: Promise<CallResult> | undefined;
    // The token holds the collection, and waits for its person's row.
    const row = sql`select 1 from users where id = ${makerId}::uuid for update`;
    await whileHeld(db, row, async () => {
      token = makeToken(maker, ["content:read"], { collectionIds: [id] });
      await lockWaiters(db, 1);
      deletion = confirm();
      await lockWaiters(db, 2);
    });
    const { secret } = (await token) ?? {};
    expect(secret).toBeTruthy();
    expect(await deletion).toMatchObject({ status: 409, body: { error: { code: "conflict" } } });
    expect(await stored(id)).toEqual({ tokens: 1, there: true });
    expect(await shown()).toBe(1);
  });

  it.each(CASES)("once it goes: no token is made for it ($what)", async (each) => {
    const { id, maker, confirm } = await each.arrange();
    let refused: Promise<CallResult> | undefined;
    let deletion: Promise<CallResult> | undefined;
    // The deletion found what was confirmed, and waits to delete the drafts.
    await whileHeld(db, sql`lock table drafts in share mode`, async () => {
      deletion = confirm();
      await lockWaiters(db, 1);
      refused = maker.call(tokenRoutes.create, {
        body: {
          name: "Too late",
          scopes: ["content:read"],
          collectionIds: [id],
          ...(maker.password === null ? {} : { password: maker.password }),
        },
      });
      await lockWaiters(db, 2);
    });
    expect((await deletion)?.status).toBe(200);
    expect(await refused).toMatchObject({
      status: 400,
      body: { error: { code: "invalid-request" } },
    });
    expect(await stored(id)).toEqual({ tokens: 0, there: false });
  });

  /**
   * Someone deactivated and about to be removed, whose request to make a
   * token was let in before: `make` goes on from there, as its route does.
   */
  async function aLeaver() {
    const { services } = world.server;
    const leaver = await world.server.addUser(world.admin, {
      email: `latecomer${++made}@example.com`,
      name: `Lou Latecomer ${made}`,
    });
    const { id, personalCollectionId: own } = (await leaver.me()).user;
    const subject = await loadUserSubject(db, id, null);
    if (!subject) throw new Error("They are gone already.");
    await changePerson(world.admin, id, { active: false });
    const seen = await world.admin.ok(userRoutes.removePreview, { params: { id } });
    return {
      id,
      own,
      /** What they are told: the refusal's code, or that it was made. */
      make: async (collectionIds: string[] | null): Promise<string> => {
        try {
          await createAccessToken(
            services,
            { subject, request: null },
            { enabled: true, tokenDefaultDays: 30, tokenMaxDays: 30 },
            {
              name: "At the last moment",
              scopes: ["content:read"],
              collectionIds,
              ...(leaver.password === null ? {} : { password: leaver.password }),
            },
          );
          return "made";
        } catch (error) {
          return isNoviError(error) ? error.code : String(error);
        }
      },
      confirm: () =>
        world.admin.call(userRoutes.remove, {
          params: { id },
          body: { revision: seen.revision, seal: seen.seal, items: { do: "delete" } },
        }),
      /** What is left of them and of the token. */
      left: async () => {
        const [row] = rowsOf(
          await db.execute(sql`
            select exists(select 1 from users where id = ${id}::uuid) as person,
              exists(select 1 from access_tokens where name = 'At the last moment') as token`),
        );
        return row;
      },
    };
  }
  const NOTHING = { person: false, token: false };

  it("a person's own, let in before they were deactivated, is refused at once", async () => {
    const leaver = await aLeaver();
    let removal: Promise<CallResult> | undefined;
    // Whoever has their row, no token of theirs waits for it: it holds nothing the removal needs.
    const row = sql`select 1 from users where id = ${leaver.id}::uuid for update`;
    await whileHeld(db, row, async () => {
      removal = leaver.confirm();
      await lockWaiters(db, 1);
      expect(await leaver.make([leaver.own])).toBe("unauthenticated");
      expect(await leaver.make(null)).toBe("unauthenticated");
    });
    expect((await removal)?.status).toBe(200);
    expect(await leaver.left()).toEqual(NOTHING);
  });

  it("a person's own, for a collection that is going with them, waits and finds it gone", async () => {
    const leaver = await aLeaver();
    let told: Promise<string> | undefined;
    let removal: Promise<CallResult> | undefined;
    await whileHeld(db, sql`lock table drafts in share mode`, async () => {
      removal = leaver.confirm();
      await lockWaiters(db, 1);
      told = leaver.make([leaver.own]);
      await lockWaiters(db, 2);
    });
    expect((await removal)?.status).toBe(200);
    expect(await told).toBe("invalid-request");
    expect(await leaver.left()).toEqual(NOTHING);
  });

  it("a removal the database ends for another transaction runs again, and nobody is told", async () => {
    const leaver = await aLeaver();
    const { id, own } = leaver;
    let removal: Promise<CallResult> | undefined;
    let other: Promise<unknown> | undefined;
    // The removal has their row and waits for the tree. The other has their collection and waits
    // for the row. Once the tree is free, the removal wants the collection.
    const tree = sql`select pg_advisory_xact_lock(${COLLECTION_TREE_LOCK})`;
    await whileHeld(db, tree, async () => {
      removal = leaver.confirm();
      await lockWaiters(db, 1);
      other = db
        .transaction(async (tx) => {
          await tx.execute(sql`select 1 from collections where id = ${own}::uuid for key share`);
          await tx.execute(sql`select 1 from users where id = ${id}::uuid for update`);
        })
        // PostgreSQL may end this one of the two instead, which then is not run again.
        .catch((error: unknown) => expect(isTransientConflict(error)).toBe(true));
      await lockWaiters(db, 2);
    });
    expect((await removal)?.status).toBe(200);
    await other;
    expect(await leaver.left()).toEqual(NOTHING);
    // Counted a moment after it was.
    await vi.waitUntil(
      async () => {
        const [row] = rowsOf(
          await db.execute(sql`
            select deadlocks::int as n from pg_stat_database where datname = current_database()`),
        );
        return Number(row?.n) > 0;
      },
      { timeout: 10_000, interval: 50 },
    );
  });
});
