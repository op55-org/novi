import { collectionRoutes, type RemovedItems, tokenRoutes, userRoutes } from "@novi/core";
import { type SQL, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { type Database, rowsOf } from "../src/db/database.ts";
import { makeToken, turnOnAgents } from "./support/agents.ts";
import { confirmDeletion, DATABASES, previewOf, trash } from "./support/deletions.ts";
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
      shown: async () => (await read()).items.tokens,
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

  /** Runs `during` while another session holds what `taking` locks. */
  const whileHeld = (taking: SQL, during: () => Promise<void>) =>
    db.transaction(async (tx) => {
      await tx.execute(taking);
      await during();
    });

  /** Waits until so many sessions wait for a lock. */
  const waiting = (count: number) =>
    vi.waitUntil(
      async () => {
        const [row] = rowsOf(
          await db.execute(sql`
            select count(*)::int as n from pg_stat_activity
            where datname = current_database() and wait_event_type = 'Lock'`),
        );
        return Number(row?.n) === count;
      },
      { timeout: 5_000, interval: 10 },
    );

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
    await whileHeld(sql`select 1 from users where id = ${makerId}::uuid for update`, async () => {
      token = makeToken(maker, ["content:read"], { collectionIds: [id] });
      await waiting(1);
      deletion = confirm();
      await waiting(2);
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
    await whileHeld(sql`lock table drafts in share mode`, async () => {
      deletion = confirm();
      await waiting(1);
      refused = maker.call(tokenRoutes.create, {
        body: {
          name: "Too late",
          scopes: ["content:read"],
          collectionIds: [id],
          ...(maker.password === null ? {} : { password: maker.password }),
        },
      });
      await waiting(2);
    });
    expect((await deletion)?.status).toBe(200);
    expect(await refused).toMatchObject({
      status: 400,
      body: { error: { code: "invalid-request" } },
    });
    expect(await stored(id)).toEqual({ tokens: 0, there: false });
  });
});
