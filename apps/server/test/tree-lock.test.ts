import {
  collectionRoutes,
  dashboardRoutes,
  EVERYONE_GROUP_ID,
  permissionRoutes,
  questionRoutes,
  ROOT_COLLECTION_ID,
} from "@novi/core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { DATABASE_LIMITS } from "../src/db/limits.ts";
import { COLLECTION_TREE_LOCK, TREE_CHANGES_AT_ONCE } from "../src/db/transactions.ts";
import { databaseLimit } from "./support/limits.ts";
import {
  type FreshDatabase,
  freshDatabase,
  hasPostgres,
  ON_REAL_SESSIONS,
  type TestSession,
  testSession,
  watch,
} from "./support/postgres.ts";
import { makeGroup, revisionOf, type TestClient } from "./support/server.ts";
import { counting } from "./support/waiting.ts";
import { buildWorld, type World } from "./support/world.ts";

/** What a server ships with, before a test here gives it another. */
const SHIPPED_WAIT_MS: number = DATABASE_LIMITS.treeLockWaitMs;

/**
 * The collection tree's lock, on real sessions: the content grants are
 * saved under it, so a grant and a collection moving into a personal one
 * at once cannot both be kept; and its waits are bounded, by `lock_timeout`
 * and by how many of a server's changes may hold a connection for it, so
 * a change held up answers "try again" and never takes the connections
 * reads need. A move's account is a read: it takes neither the tree's
 * lock, nor a row's, nor a turn of the server's changes.
 */

const tryAgain = {
  status: 503,
  body: {
    error: {
      code: "unavailable",
      message: "Someone else was changing the same things at the same moment. Try again.",
    },
  },
};

describe.skipIf(!hasPostgres)(`the collection tree's lock ${ON_REAL_SESSIONS}`, () => {
  let database: FreshDatabase;
  let world: World;
  let session: TestSession;
  let eve: TestClient;
  let movers: string;
  let board: string;

  beforeAll(async () => {
    // What these tests hold a change up for is their own steps, however long they take.
    databaseLimit("treeLockWaitMs", 50_000);
    database = await freshDatabase();
    world = await buildWorld({ database: await database.open({ poolSize: 10 }) });
    session = await testSession(database.url);
    movers = await makeGroup(world.admin, "Movers");
    board = await makeGroup(world.admin, "Board");
    eve = await world.server.addUser(world.admin, {
      email: "eve@example.com",
      name: "Eve",
      groupIds: [movers],
    });
  });
  afterAll(async () => {
    await session?.end();
    await world?.server.stop();
    await database?.drop();
  });

  /** A collection P that Eve may edit, holding Finance team, holding Board only, both Eve's. */
  async function place() {
    const make = async (who: TestClient, name: string, parentId: string) =>
      (await who.ok(collectionRoutes.create, { body: { name, parentId } })).id;
    const p = await make(world.admin, "P", ROOT_COLLECTION_ID);
    const content = await world.admin.ok(permissionRoutes.content, {});
    const saved = await world.admin.ok(permissionRoutes.replaceContent, {
      body: {
        revision: content.revision,
        grants: [
          ...content.grants,
          { groupId: EVERYONE_GROUP_ID, collectionId: p, level: "none" },
          { groupId: movers, collectionId: p, level: "edit" },
        ],
      },
    });
    // Eve makes what she will move, so she may make it hers.
    const finance = await make(eve, "Finance team", p);
    const boardOnly = await make(eve, "Board only", finance);
    const restriction = {
      revision: saved.revision,
      grants: [
        ...saved.grants,
        { groupId: movers, collectionId: boardOnly, level: "none" as const },
        { groupId: board, collectionId: boardOnly, level: "edit" as const },
      ],
    };
    return { finance, boardOnly, restriction };
  }

  it("keeps one of a grant and a move into a personal collection made at once: the grant first", async () => {
    const { finance, boardOnly, restriction } = await place();
    const personal = (await eve.me()).user.personalCollectionId;
    // The grants' save is held after it took the tree's lock, by the revision it raises.
    await session.query("begin");
    await session.query("select 1 from settings where key = 'content-grants-revision' for update");
    const restricting = watch(
      world.admin.call(permissionRoutes.replaceContent, { body: restriction }),
    );
    expect(await session.settledOrWaiting(restricting.settled, 1)).toBe(false);
    const moving = watch(
      eve.call(collectionRoutes.move, {
        params: { id: finance },
        body: {
          revision: await revisionOf(world.server, "collection", finance),
          parentId: personal,
        },
      }),
    );
    // The move waits for the tree's lock, which the grants' save holds.
    expect(await session.settledOrWaiting(moving.settled, 2)).toBe(false);
    await session.query("commit");
    expect((await restricting.promise).status).toBe(200);
    // It meets the restriction: Finance team now holds a collection Eve may not change.
    expect(await moving.promise).toMatchObject({
      status: 403,
      body: { error: { message: expect.stringMatching(/holds collections you cannot change/) } },
    });
    expect((await eve.call(collectionRoutes.get, { params: { id: boardOnly } })).status).toBe(404);
  });

  it("keeps one of a grant and a move into a personal collection made at once: the move first", async () => {
    const { finance, boardOnly, restriction } = await place();
    const personal = (await eve.me()).user.personalCollectionId;
    // The move is held after it took the tree's lock, by the collection's row it locks.
    await session.query("begin");
    await session.query("select 1 from collections where id = $1 for update", [finance]);
    const moving = watch(
      eve.call(collectionRoutes.move, {
        params: { id: finance },
        body: {
          revision: await revisionOf(world.server, "collection", finance),
          parentId: personal,
        },
      }),
    );
    expect(await session.settledOrWaiting(moving.settled, 1)).toBe(false);
    const restricting = watch(
      world.admin.call(permissionRoutes.replaceContent, { body: restriction }),
    );
    expect(await session.settledOrWaiting(restricting.settled, 2)).toBe(false);
    await session.query("commit");
    expect((await moving.promise).status).toBe(200);
    expect(await restricting.promise).toMatchObject({
      status: 400,
      body: {
        error: { message: "Personal collections belong to their owner; they take no grants." },
      },
    });
    // Nothing under a personal collection carries a grant, and saving again is accepted.
    const after = await world.admin.ok(permissionRoutes.content, {});
    expect(after.grants.some((grant) => grant.collectionId === boardOnly)).toBe(false);
    await world.admin.ok(permissionRoutes.replaceContent, {
      body: { revision: after.revision, grants: after.grants },
    });
  });

  it("decides a move's account without the move's locks, and as the move decides", async () => {
    const box = (
      await world.analyst.ok(collectionRoutes.create, {
        body: { name: "Box", parentId: world.ids.shared },
      })
    ).id;
    const things = [
      { kind: "collection" as const, id: box, routes: collectionRoutes },
      { kind: "question" as const, id: world.ids.ordersQuestion, routes: questionRoutes },
      { kind: "dashboard" as const, id: world.ids.dashboard, routes: dashboardRoutes },
    ];
    const tables = { collection: "collections", question: "questions", dashboard: "dashboards" };
    const preview = (thing: (typeof things)[number], who = world.analyst) =>
      who.call(thing.routes.movePreview as typeof questionRoutes.movePreview, {
        params: { id: thing.id },
        query: { to: world.ids.finance },
      });
    const before = await Promise.all(things.map((thing) => preview(thing)));
    await session.query("begin");
    // A move elsewhere holds the tree's lock, and the rows of all three.
    await session.query("select pg_advisory_xact_lock($1)", [COLLECTION_TREE_LOCK]);
    for (const thing of things) {
      await session.query(`select 1 from ${tables[thing.kind]} where id = $1 for update`, [
        thing.id,
      ]);
    }
    try {
      // More at once than the server's changes may take turns at the lock: all answered, and
      // none of them waits for a lock.
      const watched = watch(
        Promise.all(
          Array.from({ length: TREE_CHANGES_AT_ONCE * 2 }, (_, index) =>
            preview(things[index % things.length] as (typeof things)[number]),
          ),
        ),
      );
      expect(await session.settledOrWaiting(watched.settled, 1)).toBe(true);
      const answers = await watched.promise;
      for (const [index, answer] of answers.entries()) {
        expect(answer.status).toBe(200);
        expect(answer.body).toEqual(before[index % things.length]?.body);
      }
    } finally {
      await session.query("rollback");
    }
    // The move, under its locks, decides as its account said.
    for (const [index, thing] of things.entries()) {
      const revision = await revisionOf(world.server, thing.kind, thing.id);
      const moved =
        thing.kind === "collection"
          ? await world.analyst.call(collectionRoutes.move, {
              params: { id: thing.id },
              body: { revision, parentId: world.ids.finance },
            })
          : thing.kind === "question"
            ? await world.analyst.call(questionRoutes.move, {
                params: { id: thing.id },
                body: { revision, collectionId: world.ids.finance },
              })
            : await world.analyst.call(dashboardRoutes.move, {
                params: { id: thing.id },
                body: { revision, collectionId: world.ids.finance },
              });
      const account = before[index]?.body as { allowed: boolean; refusal: string | null };
      expect({ kind: thing.kind, allowed: moved.status === 200 }).toEqual({
        kind: thing.kind,
        allowed: account.allowed,
      });
      if (!account.allowed) {
        expect((moved.body as { error: { message: string } }).error.message).toBe(account.refusal);
      }
    }
  });

  /** Ten changes at once, each a collection made in Shared, while `session` holds the tree's lock. */
  async function heldUp() {
    await session.query("begin");
    // A move in flight elsewhere, as one of a great many collections holds it.
    await session.query("select pg_advisory_xact_lock($1)", [COLLECTION_TREE_LOCK]);
    return watch(
      Promise.all(
        Array.from({ length: 10 }, (_, index) =>
          world.admin.call(collectionRoutes.create, {
            body: { name: `Waiting ${index}`, parentId: world.ids.shared },
          }),
        ),
      ),
    );
  }

  it("leaves the pool to reads while changes wait for the tree's lock", async () => {
    try {
      const watched = await heldUp();
      // As many as may hold a connection wait for the lock, and no more.
      expect(await session.settledOrWaiting(watched.settled, TREE_CHANGES_AT_ONCE)).toBe(false);
      expect((await world.viewer.call(collectionRoutes.tree, {})).status).toBe(200);
      expect(
        (await world.viewer.call(collectionRoutes.items, { params: { id: world.ids.shared } }))
          .status,
      ).toBe(200);
      // Answered while the changes wait still, so on connections they had left.
      expect(watched.settled()).toBe(false);
      expect(await session.waiting()).toBeLessThanOrEqual(TREE_CHANGES_AT_ONCE);
      await session.query("rollback");
      for (const answer of await watched.promise) expect(answer.status).toBe(200);
    } finally {
      await session.query("rollback");
    }
  });

  it("answers changes held up by the tree's lock past their wait with try again", async () => {
    // As shipped, all ten are answered within some fifteen seconds.
    expect(SHIPPED_WAIT_MS).toBeLessThanOrEqual(4_000);
    const waitMs = 200;
    const restore = databaseLimit("treeLockWaitMs", waitMs);
    try {
      // Each waits a bounded time, for its turn and then for the lock, which is not let go here.
      const tickMs = 50;
      const rounds = counting(tickMs);
      const answers = await (await heldUp()).promise;
      // A wait this limit does not bound is at least the one shipped.
      expect(rounds()).toBeLessThan(SHIPPED_WAIT_MS / tickMs);
      for (const answer of answers) expect(answer).toMatchObject(tryAgain);
    } finally {
      restore();
      await session.query("rollback");
    }
    expect(world.server.logs.lines.filter((line) => line.level === "error")).toEqual([]);
    // Once it is let go, changes are made again.
    expect(
      (
        await world.admin.call(collectionRoutes.create, {
          body: { name: "After", parentId: world.ids.shared },
        })
      ).status,
    ).toBe(200);
  });
});
