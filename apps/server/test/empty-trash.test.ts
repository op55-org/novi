import {
  activityRoutes,
  collectionRoutes,
  dashboardRoutes,
  historyRoutes,
  newId,
  type Query,
  questionRoutes,
  ROOT_COLLECTION_ID,
  settingsRoutes,
} from "@novi/core";
import { eq, inArray, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { deleteOutlived } from "../src/content/deletion.ts";
import { type Database, rowsOf } from "../src/db/database.ts";
import { auditEvents, collections, dashboards, questions, settings } from "../src/db/schema.ts";
import { emptyTrash } from "../src/jobs/trash.ts";
import { CLUSTER_DATABASES, type Cluster, ON_POSTGRES, startCluster } from "./support/cluster.ts";
import { addOwnedQuestion } from "./support/dashboards.ts";
import { deleteForGood, type Kind, restore, showOn, takeOff, trash } from "./support/deletions.ts";
import type { TestClient } from "./support/server.ts";
import { whereWritten } from "./support/stored-ids.ts";
import { buildWorld, type World } from "./support/world.ts";

/**
 * The trash empties itself of what has been there longer than an
 * administrator said, and of nothing before one says so: oldest first, in
 * bounded batches, each thing whole and on its own, so a sweep that stops
 * midway and two that run at once leave only whole things and delete each
 * once. What something else needs waits until nothing does.
 */

const DAY = 24 * 60 * 60_000;

/** Puts the time a thing went into the trash `days` before `now`. */
async function age(db: Database, kind: Kind, id: string, now: Date, days: number): Promise<void> {
  const table = kind === "collection" ? collections : kind === "dashboard" ? dashboards : questions;
  await db
    .update(table)
    .set({ archivedAt: new Date(now.getTime() - days * DAY) })
    .where(eq(table.id, id));
}

/** Says how long things stay in the trash, as the settings page does. */
async function keepFor(admin: TestClient, trashKeptDays: number | null): Promise<void> {
  const { revision } = await admin.ok(settingsRoutes.get, {});
  await admin.ok(settingsRoutes.update, { body: { revision, trashKeptDays } });
}

/** Which of these questions, dashboards, and collections are still there. */
async function left(db: Database, ids: readonly string[]): Promise<string[]> {
  const there: string[] = [];
  for (const table of [collections, dashboards, questions]) {
    const rows = await db
      .select({ id: table.id })
      .from(table)
      .where(inArray(table.id, [...ids]));
    there.push(...rows.map((row) => row.id));
  }
  return ids.filter((id) => there.includes(id));
}

describe("the trash emptying itself", () => {
  let world: World;
  let db: Database;
  beforeAll(async () => {
    world = await buildWorld();
    db = world.server.services.db;
  });
  afterAll(() => world?.server.stop());
  // Each test's things alone in the trash.
  beforeEach(async () => {
    await keepFor(world.admin, null);
    await db.delete(settings).where(eq(settings.key, "trash-place"));
    await db.update(questions).set({ archivedAt: null });
    await db.update(dashboards).set({ archivedAt: null });
    await db.update(collections).set({ archivedAt: null });
  });

  const now = () => world.server.clock.now();
  const question = async (name: string, query: Query = world.orders(), place = world.ids.shared) =>
    (await world.analyst.ok(questionRoutes.create, { body: { name, collectionId: place, query } }))
      .id;
  const builtOn = (questionId: string): Query => ({
    type: "structured",
    version: 1,
    datasourceId: world.ids.source,
    source: { type: "question", questionId },
    stages: [{}],
  });
  const binned = async (kind: Kind, id: string, days: number) => {
    await trash(world.server, world.analyst, kind, id);
    await age(db, kind, id, now(), days);
    return id;
  };

  it("keeps everything, however old, until an administrator says otherwise", async () => {
    expect((await world.viewer.ok(settingsRoutes.get, {})).trashKeptDays).toBeNull();
    const old = await binned("question", await question("Very old"), 5000);
    expect(await emptyTrash(world.server.services)).toEqual({ deleted: 0, held: 0 });
    expect(await left(db, [old])).toEqual([old]);
    // Only an administrator says so, and only whole days from one.
    const { revision } = await world.admin.ok(settingsRoutes.get, {});
    await world.analyst.fails(
      settingsRoutes.update,
      { body: { revision, trashKeptDays: 30 } },
      "forbidden",
    );
    for (const trashKeptDays of [0, -1, 1.5, 36_501]) {
      await world.admin.fails(
        settingsRoutes.update,
        { body: { revision, trashKeptDays } },
        "invalid-request",
      );
    }
  });

  it("deletes for good what is older, with what goes with it, and nothing newer", async () => {
    await keepFor(world.admin, 30);
    const old = await binned("question", await question("Old question"), 31);
    const young = await binned("question", await question("Young question"), 29);
    const board = (
      await world.analyst.ok(dashboardRoutes.create, {
        body: { name: "Old board", collectionId: world.ids.shared },
      })
    ).id;
    const { id: own } = await addOwnedQuestion(world.analyst, board, {
      name: "Its own",
      query: world.orders(),
    });
    await binned("dashboard", board, 40);
    const outer = (
      await world.analyst.ok(collectionRoutes.create, {
        body: { name: "Old collection", parentId: world.ids.shared },
      })
    ).id;
    const inside = await question("Inside it", world.orders(), outer);
    await binned("collection", outer, 35);
    const untouched = await question("Never in the trash");
    // Kept for its dashboard's history: its age in the trash is not what takes it.
    const { id: offCard } = await addOwnedQuestion(world.analyst, world.ids.dashboard, {
      name: "Taken off long ago",
      query: world.orders(),
    });
    await takeOff(world.analyst, world.ids.dashboard, offCard);
    await age(db, "question", offCard, now(), 400);

    const everything = [old, young, board, own, outer, inside, untouched, offCard];
    expect(await emptyTrash(world.server.services)).toEqual({ deleted: 3, held: 0 });
    expect(await left(db, everything)).toEqual([young, untouched, offCard]);
  });

  it("says in Activity that Novi did it, and in a dashboard's history that a card went", async () => {
    await keepFor(world.admin, 7);
    const shown = await question("Shown on a board");
    const board = await world.analyst.ok(dashboardRoutes.create, {
      body: { name: `Stays ${newId()}`, collectionId: world.ids.shared },
    });
    await showOn(world.analyst, board.id, shown);
    await binned("question", shown, 8);
    expect(await emptyTrash(world.server.services)).toEqual({ deleted: 1, held: 0 });

    const { events } = await world.admin.ok(activityRoutes.list, { query: { limit: 100 } });
    const event = events.find((each) => each.entity?.id === shown && each.actor === null);
    expect(event).toMatchObject({
      action: "question.delete",
      entity: { id: shown, name: "Shown on a board" },
    });
    const { entries } = await world.analyst.ok(historyRoutes.list, {
      params: { kind: "dashboard", id: board.id },
      query: {},
    });
    expect(entries[0]).toMatchObject({ by: null, automatic: true });
    expect(entries[1]).not.toHaveProperty("automatic");
    const read = await world.analyst.ok(dashboardRoutes.get, { params: { id: board.id } });
    expect(read.cards).toEqual([]);
    // Who last changed it is still the person who did.
    expect(read.updatedBy?.id).toBe(world.ids.analyst);
  });

  it("passes over what something else needs, and takes it once nothing does", async () => {
    await keepFor(world.admin, 30);
    // The older is needed by the newer: freed by it within one sweep.
    const base = await question("Base of a chain");
    const next = await question("Built on it", builtOn(base));
    await binned("question", next, 50);
    await binned("question", base, 90);
    // Needed by a question that is not in the trash.
    const needed = await question("Needed");
    const needs = await question("Needs it", builtOn(needed));
    await binned("question", needed, 80);
    expect(await emptyTrash(world.server.services)).toEqual({ deleted: 2, held: 1 });
    expect(await left(db, [base, next, needed, needs])).toEqual([needed, needs]);
    // A sweep that frees nothing ends after one pass.
    expect(await emptyTrash(world.server.services)).toEqual({ deleted: 0, held: 1 });
    await binned("question", needs, 31);
    expect(await emptyTrash(world.server.services)).toEqual({ deleted: 2, held: 0 });
    expect(await left(db, [needed, needs])).toEqual([]);
  });

  it("works in bounded batches, oldest first, and goes on where it ended", async () => {
    await keepFor(world.admin, 30);
    const ids: string[] = [];
    for (const days of [60, 59, 58, 57, 56]) {
      ids.push(await binned("question", await question(`Aged ${days}`), days));
    }
    // Two batches of two: the four oldest.
    expect(await emptyTrash(world.server.services, { batch: 2, batches: 2 })).toEqual({
      deleted: 4,
      held: 0,
    });
    expect(await left(db, ids)).toEqual(ids.slice(4));
    expect(await emptyTrash(world.server.services, { batch: 2, batches: 2 })).toEqual({
      deleted: 1,
      held: 0,
    });
  });

  it("goes on past what is held, from one sweep to the next, and comes round again", async () => {
    await keepFor(world.admin, 30);
    // Each needed by a question that is not in the trash, and older than what nothing needs.
    const needed: string[] = [];
    const needs: string[] = [];
    for (const days of [90, 89, 88]) {
      const id = await question(`Needed ${days}`);
      needs.push(await question(`Needs ${days}`, builtOn(id)));
      needed.push(await binned("question", id, days));
    }
    const free = await binned("question", await question("Nothing needs it"), 40);
    const { services } = world.server;
    const one = { batch: 1, batches: 1 };
    for (const _ of needed) {
      expect(await emptyTrash(services, one)).toEqual({ deleted: 0, held: 1 });
    }
    expect(await emptyTrash(services, one)).toEqual({ deleted: 1, held: 0 });
    expect(await left(db, [...needed, free])).toEqual(needed);
    // Round again: what has come free since goes, though it is older than where the sweep was.
    await binned("question", needs[0] as string, 1);
    await deleteForGood(world.analyst, "question", needs[0] as string);
    expect(await emptyTrash(services, one)).toEqual({ deleted: 0, held: 0 });
    expect(await emptyTrash(services, one)).toEqual({ deleted: 1, held: 0 });
    expect(await left(db, needed)).toEqual(needed.slice(1));
    // Where a sweep stands is no reason to keep what a person deletes there.
    expect(await emptyTrash(services, one)).toEqual({ deleted: 0, held: 1 });
    expect(await whereWritten(db, [needed[1] as string])).toContain("settings.value");
    await binned("question", needs[1] as string, 1);
    await deleteForGood(world.analyst, "question", needs[1] as string);
    await deleteForGood(world.analyst, "question", needed[1] as string);
    expect(await whereWritten(db, [needed[1] as string])).not.toContain("settings.value");
    expect(await emptyTrash(services, one)).toEqual({ deleted: 0, held: 1 });
  });

  it("stopped midway leaves whole things, and the next sweep deletes the rest", async () => {
    await keepFor(world.admin, 30);
    const holders: string[] = [];
    const inside: string[] = [];
    for (const days of [60, 50, 40]) {
      const { id } = await world.analyst.ok(collectionRoutes.create, {
        body: { name: `Holds two ${days}`, parentId: world.ids.shared },
      });
      inside.push(
        await question("One", world.orders(), id),
        await question("Two", world.orders(), id),
      );
      holders.push(await binned("collection", id, days));
    }
    const { services } = world.server;
    const stop = new AbortController();
    // Told once the first deletion is committed.
    const committed = vi
      .spyOn(services.pipeline.cache, "forgetQuestions")
      .mockImplementationOnce(() => stop.abort());
    expect(await emptyTrash(services, { signal: stop.signal })).toEqual({ deleted: 1, held: 0 });
    committed.mockRestore();
    expect(await left(db, [...holders, ...inside])).toEqual([
      ...holders.slice(1),
      ...inside.slice(2),
    ]);
    expect(await emptyTrash(services)).toEqual({ deleted: 2, held: 0 });
    expect(await left(db, [...holders, ...inside])).toEqual([]);
  });

  it.each([
    ["to keep everything", null, 1],
    ["to keep things longer", 45, 2],
  ] as const)(
    "hears an administrator %s while it runs, before the next thing",
    async (_what, trashKeptDays, deleted) => {
      await keepFor(world.admin, 30);
      const ids: string[] = [];
      for (const days of [60, 50, 40]) {
        ids.push(await binned("question", await question(`Spared ${days}`), days));
      }
      const { services } = world.server;
      const value = trashKeptDays === null ? sql`'null'::jsonb` : trashKeptDays;
      // Asked once the first deletion is committed: all three were read as one batch before it.
      const committed = vi
        .spyOn(services.pipeline.cache, "forgetQuestions")
        .mockImplementationOnce(() => {
          void db
            .update(settings)
            .set({ value })
            .where(eq(settings.key, "trash-kept-days"))
            .execute();
        });
      expect(await emptyTrash(services)).toEqual({ deleted, held: 0 });
      committed.mockRestore();
      expect(await left(db, ids)).toEqual(ids.slice(deleted));
    },
  );

  it("leaves what was restored after the sweep read it, and what was put there again since", async () => {
    // What a sweep read as old enough is decided on again, as it is then, by its own deletion.
    const { services } = world.server;
    await keepFor(world.admin, 30);
    const restored = await binned("question", await question("Restored meanwhile"), 50);
    const again = await binned("question", await question("Put there again"), 40);
    await restore(world.server, world.analyst, "question", restored);
    await restore(world.server, world.analyst, "question", again);
    await trash(world.server, world.analyst, "question", again);
    expect(await deleteOutlived(services, "question", restored)).toBe("kept");
    expect(await deleteOutlived(services, "question", again)).toBe("kept");
    expect(await deleteOutlived(services, "question", newId())).toBe("kept");
    expect(await left(db, [restored, again])).toEqual([restored, again]);
    await age(db, "question", again, now(), 31);
    expect(await deleteOutlived(services, "question", again)).toBe("deleted");
  });

  it("is queued every hour beside the prune, and runs as a job", async () => {
    await keepFor(world.admin, 1);
    const old = await binned("question", await question("Swept by the job"), 2);
    await world.server.services.jobs.runDue();
    world.server.clock.advance(61 * 60_000);
    await world.server.services.jobs.runDue();
    expect(await left(db, [old])).toEqual([]);
  });
});

describe.each(CLUSTER_DATABASES)("two servers emptying the trash at once on %s", (kind) => {
  let cluster: Cluster | null = null;
  afterEach(async () => {
    await cluster?.stop();
    cluster = null;
  });

  it("delete each thing once, with one event, and none that is newer", {
    timeout: 90_000,
  }, async () => {
    cluster = await startCluster({ servers: 2, statementLimit: 1, database: kind });
    const on = cluster;
    const admin = on.client(0, "admin");
    await keepFor(admin, 30);
    const now = new Date();
    const ids: string[] = [];
    for (let index = 0; index < 24; index++) {
      const { id } = await admin.ok(questionRoutes.create, {
        body: {
          name: `Aged ${index}`,
          collectionId: ROOT_COLLECTION_ID,
          query: on.byRegion(),
        },
      });
      ids.push(id);
    }
    await on.db.execute(sql`
      update questions set archived_at = ${now}::timestamptz - make_interval(days => 31)
      where id = any(${sql.param(ids.slice(0, 20))}::uuid[])`);
    await on.db.execute(sql`
      update questions set archived_at = ${now}::timestamptz - make_interval(days => 29)
      where id = any(${sql.param(ids.slice(20))}::uuid[])`);
    const swept = await Promise.all(
      on.servers.map((server) => emptyTrash(server.novi.services, { batch: 5 })),
    );
    expect(swept.reduce((sum, each) => sum + each.deleted, 0)).toBe(20);
    expect(await left(on.db, ids)).toEqual(ids.slice(20));
    const events = await on.db
      .select({ id: auditEvents.entityId })
      .from(auditEvents)
      .where(eq(auditEvents.action, "question.delete"));
    expect(events.map((event) => event.id).sort()).toEqual(ids.slice(0, 20).sort());
  });
});

describe(ON_POSTGRES, () => {
  it.skipIf(!CLUSTER_DATABASES.includes("postgres"))(
    "once a change of how long the trash keeps things is answered, nothing more goes by the old one",
    { timeout: 90_000 },
    async () => {
      const on = await startCluster({ servers: 1, statementLimit: 1, database: "postgres" });
      try {
        const admin = on.client(0, "admin");
        await keepFor(admin, 30);
        const ids: string[] = [];
        for (let index = 0; index < 8; index++) {
          const { id } = await admin.ok(questionRoutes.create, {
            body: { name: `Old ${index}`, collectionId: ROOT_COLLECTION_ID, query: on.byRegion() },
          });
          ids.push(id);
        }
        await on.db.execute(sql`
          update questions set archived_at = now() - make_interval(days => 31)
          where id = any(${sql.param(ids)}::uuid[])`);
        const waiting = async () => {
          const [row] = rowsOf(
            await on.db.execute(sql`
              select count(*)::int as n from pg_stat_activity
              where datname = current_database() and wait_event_type = 'Lock'`),
          );
          return Number(row?.n ?? 0);
        };
        // The first deletion waits on its question's row, held here, with the days it goes by held.
        let release = () => {};
        const released = new Promise<void>((resolve) => {
          release = resolve;
        });
        let taken = () => {};
        const isTaken = new Promise<void>((resolve) => {
          taken = resolve;
        });
        const holding = on.db.transaction(async (tx) => {
          await tx.execute(
            sql`select 1 from questions where id = any(${sql.param(ids)}::uuid[]) for update`,
          );
          taken();
          await released;
        });
        await isTaken;
        const server = on.servers[0];
        if (!server) throw new Error("No server.");
        const sweeping = emptyTrash(server.novi.services);
        await vi.waitUntil(async () => (await waiting()) === 1, { timeout: 3_000, interval: 20 });
        const saving = keepFor(admin, null);
        await vi.waitUntil(async () => (await waiting()) === 2, { timeout: 3_000, interval: 20 });
        release();
        await holding;
        await saving;
        const answered = await left(on.db, ids);
        const { deleted } = await sweeping;
        expect(deleted).toBeGreaterThan(0);
        expect(await left(on.db, ids)).toEqual(answered);
        expect(answered).toHaveLength(ids.length - deleted);
      } finally {
        await on.stop();
      }
    },
  );

  it.skipIf(!CLUSTER_DATABASES.includes("postgres"))(
    "a server that dies in the middle of a deletion leaves it undone, and another does it",
    { timeout: 90_000 },
    async () => {
      const on = await startCluster({ servers: 2, statementLimit: 1, database: "postgres" });
      try {
        const admin = on.client(0, "admin");
        await keepFor(admin, 30);
        const { id } = await admin.ok(questionRoutes.create, {
          body: { name: "Old", collectionId: ROOT_COLLECTION_ID, query: on.byRegion() },
        });
        await on.db.execute(sql`
          update questions set archived_at = now() - make_interval(days => 31)
          where id = ${id}::uuid`);
        // The deletion waits on the question's own row, held here, its transaction open.
        let release = () => {};
        const released = new Promise<void>((resolve) => {
          release = resolve;
        });
        let taken = () => {};
        const isTaken = new Promise<void>((resolve) => {
          taken = resolve;
        });
        const holding = on.db.transaction(async (tx) => {
          await tx.execute(sql`select 1 from questions where id = ${id}::uuid for update`);
          taken();
          await released;
        });
        await isTaken;
        const first = on.servers[1];
        if (!first) throw new Error("No server.");
        const dying = emptyTrash(first.novi.services).catch(() => null);
        await vi.waitUntil(
          async () => {
            const [row] = rowsOf(
              await on.db.execute(sql`
                select count(*)::int as n from pg_stat_activity
                where datname = current_database() and wait_event_type = 'Lock'`),
            );
            return Number(row?.n ?? 0) > 0;
          },
          { timeout: 10_000, interval: 50 },
        );
        await on.kill(1);
        release();
        await holding;
        await dying;
        expect(await left(on.db, [id])).toEqual([id]);
        const other = on.servers[0];
        if (!other) throw new Error("No server.");
        expect(await emptyTrash(other.novi.services)).toEqual({ deleted: 1, held: 0 });
        expect(await left(on.db, [id])).toEqual([]);
      } finally {
        await on.stop();
      }
    },
  );
});
