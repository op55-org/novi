import { dashboardRoutes, dashboardSnapshotSchema, questionRoutes } from "@novi/core";
import { and, asc, eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { HISTORY_DAYS, HISTORY_REVISIONS, pruneOldHistory } from "../src/content/history.ts";
import { jobs, revisions } from "../src/db/schema.ts";
import { addOwnedQuestion, documentOf } from "./support/dashboards.ts";
import { buildWorld, type World } from "./support/world.ts";

/**
 * The history of questions and dashboards is bounded: a dashboard's
 * snapshot names its own questions by id and revision, one thing keeps its
 * last hundred snapshots, and none older than a year but its last. Pruning
 * is done by jobs, never by the save.
 */

describe("history", () => {
  let world: World;
  beforeAll(async () => {
    world = await buildWorld();
  });
  afterAll(() => world.server.stop());

  const historyOf = async (kind: "question" | "dashboard", id: string) =>
    world.server.services.db
      .select({ revision: revisions.revision, snapshot: revisions.snapshot })
      .from(revisions)
      .where(and(eq(revisions.entityType, kind), eq(revisions.entityId, id)))
      .orderBy(asc(revisions.revision));
  const bytesOf = async (kind: "question" | "dashboard", id: string) => {
    const result = await world.server.services.db.execute(sql`
      select coalesce(sum(length(snapshot::text)), 0)::int as bytes from revisions
      where entity_type = ${kind} and entity_id = ${id}::uuid`);
    return Number((result as unknown as { rows: { bytes: number }[] }).rows[0]?.bytes);
  };

  it("names a dashboard's own questions by id and revision, so saves of its layout stay small", async () => {
    const board = await world.analyst.ok(dashboardRoutes.create, {
      body: { name: "Board", collectionId: world.ids.shared },
    });
    const pad = "x".repeat(100 * 1024);
    let latest = board;
    for (let index = 0; index < 3; index++) {
      latest = (
        await addOwnedQuestion(world.analyst, board.id, {
          name: `Own ${index}`,
          query: world.native(`select ${index} -- ${pad}`),
        })
      ).dashboard;
    }
    const before = await bytesOf("dashboard", board.id);
    // Ten saves that each move one card by a column.
    for (let index = 0; index < 10; index++) {
      const document = documentOf(latest);
      latest = await world.analyst.ok(dashboardRoutes.save, {
        params: { id: board.id },
        body: {
          ...document,
          cards: document.cards.map((card, at) =>
            at === 0 ? { ...card, x: (index % 2) + 1 } : card,
          ),
        },
      });
    }
    const added = (await bytesOf("dashboard", board.id)) - before;
    expect(added).toBeLessThan(10 * 4 * 1024);
    const last = (await historyOf("dashboard", board.id)).at(-1);
    const snapshot = dashboardSnapshotSchema.parse(last?.snapshot);
    expect(snapshot.version).toBe(2);
    expect(snapshot.questions).toEqual(
      latest.questions.map((question) => ({ id: question.id, revision: question.revision })),
    );
  });

  it("keeps one thing's last hundred snapshots, pruned by a job after the save", async () => {
    const made = await world.analyst.ok(questionRoutes.create, {
      body: { name: "Busy", collectionId: world.ids.shared, query: world.orders() },
    });
    let revision = made.revision;
    for (let index = 0; revision < HISTORY_REVISIONS; index++) {
      revision = (
        await world.analyst.ok(questionRoutes.update, {
          params: { id: made.id },
          body: { revision, description: `Change ${index}` },
        })
      ).revision;
    }
    const queued = () =>
      world.server.services.db
        .select({ id: jobs.id })
        .from(jobs)
        .where(eq(jobs.dedupeKey, `history:question:${made.id}`));
    // Up to the count, a save queues nothing.
    expect(await queued()).toEqual([]);
    for (let index = 0; index < 5; index++) {
      revision = (
        await world.analyst.ok(questionRoutes.update, {
          params: { id: made.id },
          body: { revision, description: `More ${index}` },
        })
      ).revision;
    }
    // The saves wrote every snapshot, and queued one job between them.
    expect((await historyOf("question", made.id)).length).toBe(HISTORY_REVISIONS + 5);
    expect(await queued()).toHaveLength(1);
    await world.server.services.jobs.runDue();
    const kept = await historyOf("question", made.id);
    expect(kept.map((row) => row.revision)).toEqual(
      Array.from(
        { length: HISTORY_REVISIONS },
        (_, index) => revision - HISTORY_REVISIONS + 1 + index,
      ),
    );
  });

  it("keeps nothing older than a year but each thing's last snapshot, which a change of place copies", async () => {
    const old = await world.analyst.ok(questionRoutes.create, {
      body: { name: "Old", collectionId: world.ids.shared, query: world.orders() },
    });
    const still = await world.analyst.ok(questionRoutes.create, {
      body: { name: "Untouched", collectionId: world.ids.shared, query: world.orders() },
    });
    const renamed = await world.analyst.ok(questionRoutes.update, {
      params: { id: old.id },
      body: { revision: old.revision, name: "Old, renamed" },
    });
    // What they have so far was written more than a year ago.
    await world.server.services.db.execute(sql`
      update revisions set created_at = created_at - make_interval(days => ${HISTORY_DAYS + 30})
      where entity_id in (${old.id}::uuid, ${still.id}::uuid)`);
    const recent = await world.analyst.ok(questionRoutes.update, {
      params: { id: old.id },
      body: { revision: renamed.revision, name: "Old, renamed again" },
    });
    // The hourly prune, run now.
    const services = world.server.services;
    await services.jobs.enqueue(services.db, { kind: "prune", dedupeKey: "prune" });
    await services.jobs.runDue();
    expect((await historyOf("question", old.id)).map((row) => row.revision)).toEqual([
      recent.revision,
    ]);
    // A thing not changed for longer than a year keeps its one snapshot, and a move copies it.
    expect((await historyOf("question", still.id)).map((row) => row.revision)).toEqual([1]);
    const moved = await world.analyst.ok(questionRoutes.move, {
      params: { id: still.id },
      body: { revision: still.revision, collectionId: world.ids.salesTeam },
    });
    const after = await historyOf("question", still.id);
    expect(after.map((row) => row.revision)).toEqual([1, moved.revision]);
    expect(after[1]?.snapshot).toMatchObject({
      name: "Untouched",
      collectionId: world.ids.salesTeam,
      archived: false,
    });
  });

  it("reads, to prune by age, only what it may remove, from where the batch before ended", async () => {
    const db = world.server.services.db;
    const now = world.server.clock.now();
    // What the tests before left to remove goes first.
    await pruneOldHistory(db, now);
    // 30,000 things unchanged for three years, and 20 with 100 old snapshots each.
    await db.execute(sql`
      insert into revisions (id, entity_type, entity_id, revision, snapshot, created_at)
      select gen_random_uuid(), 'question', gen_random_uuid(), 1, '{"version":1}'::jsonb,
        now() - interval '3 years' + (n || ' seconds')::interval
      from generate_series(1, 30000) as n`);
    await db.execute(sql`
      insert into revisions (id, entity_type, entity_id, revision, snapshot, created_at, superseded)
      select gen_random_uuid(), 'dashboard', t.id, r, '{"version":2,"questions":[]}'::jsonb,
        now() - interval '2 years' + (r || ' minutes')::interval, r < 100
      from (select gen_random_uuid() as id from generate_series(1, 20)) t, generate_series(1, 100) as r`);
    const first = await pruneOldHistory(db, now);
    expect(first).toEqual({ removed: 20 * 99, read: 20 * 99 });
    // With nothing left to remove, a sweep reads nothing.
    expect(await pruneOldHistory(db, now)).toEqual({ removed: 0, read: 0 });
  });

  it("never removes by age a question's snapshot that a dashboard's snapshot still there names", async () => {
    const board = await world.analyst.ok(dashboardRoutes.create, {
      body: { name: "Named", collectionId: world.ids.shared },
    });
    const own = await addOwnedQuestion(world.analyst, board.id, {
      name: "Own at one",
      query: world.orders(),
    });
    // The question changes in a later save, so its first snapshot is followed by another.
    const document = documentOf(own.dashboard);
    await world.analyst.ok(dashboardRoutes.save, {
      params: { id: board.id },
      body: {
        ...document,
        questions: (document.questions ?? []).map((question) => ({
          ...question,
          name: "Own at two",
        })),
      },
    });
    const db = world.server.services.db;
    // The question's snapshots are old; the dashboard's are not.
    await db.execute(sql`
      update revisions set created_at = created_at - make_interval(days => ${HISTORY_DAYS + 30})
      where entity_id = ${own.id}::uuid`);
    const named = async () => (await historyOf("question", own.id)).map((row) => row.revision);
    expect(await named()).toEqual([1, 2]);
    await pruneOldHistory(db, world.server.clock.now());
    // Its first is named by the dashboard's snapshot that added it, which is kept.
    expect(await named()).toEqual([1, 2]);
    // Once that one has gone too, so does the question's.
    await db.execute(sql`
      update revisions set created_at = created_at - make_interval(days => ${HISTORY_DAYS + 30})
      where entity_id = ${board.id}::uuid`);
    await pruneOldHistory(db, world.server.clock.now());
    await pruneOldHistory(db, world.server.clock.now());
    expect(await named()).toEqual([2]);
    const left = await historyOf("dashboard", board.id);
    for (const row of left) {
      const snapshot = dashboardSnapshotSchema.parse(row.snapshot);
      for (const question of snapshot.questions) {
        expect(await named()).toContain(question.revision);
      }
    }
  });
});
