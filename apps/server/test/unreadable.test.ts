import {
  collectionRoutes,
  dashboardRoutes,
  questionRoutes,
  searchRoutes,
  trashRoutes,
} from "@novi/core";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { revisionOf } from "./support/server.ts";
import { buildWorld, type World } from "./support/world.ts";

/**
 * A question or dashboard whose stored documents this version of Novi
 * cannot read fails only what reads it whole. A query of a version it does
 * not know, as a newer release would save it, is left out of listings by
 * their statements, so nothing reads it; a query of its own version that
 * does not parse is read, left out, and logged once. Its page and its card
 * say what is wrong to whoever may see it; and it can still be put away.
 */

const NEWER_QUESTION = {
  code: "unsupported",
  message: "This question was saved by a newer version of Novi. Update Novi to open it.",
};
const NEWER_DASHBOARD = {
  code: "unsupported",
  message: "This dashboard was saved by a newer version of Novi. Update Novi to open it.",
};

describe("a question saved by a newer version", () => {
  let world: World;
  beforeAll(async () => {
    world = await buildWorld();
    for (const id of [world.ids.ordersQuestion, world.ids.financeQuestion]) {
      await world.server.services.db.execute(
        sql`update questions set query = jsonb_set(query, '{version}', '2') where id = ${id}::uuid`,
      );
    }
  });
  afterAll(() => world.server.stop());

  it("is left out of every list by the list's own statement, which reads and logs nothing of it", async () => {
    const before = world.server.logs.lines.length;
    for (const client of [world.admin, world.viewer, world.analyst]) {
      const items = await client.ok(collectionRoutes.items, {
        params: { id: world.ids.shared },
        query: { limit: 100 },
      });
      expect(items.items.map((item) => item.id)).not.toContain(world.ids.ordersQuestion);
      expect(items.items.length).toBeGreaterThan(0);
      const found = await client.ok(searchRoutes.search, {});
      expect(found.items.map((item) => item.id)).not.toContain(world.ids.ordersQuestion);
      await client.ok(searchRoutes.recents, {});
      await client.ok(trashRoutes.list, {});
    }
    const logged = world.server.logs.lines
      .slice(before)
      .filter(
        (line) => line.msg === "A listing left out something this version of Novi cannot read.",
      );
    // Nothing was read to be left out: a listing has no word to log of it.
    expect(logged.filter((line) => line.id === world.ids.ordersQuestion)).toEqual([]);
  });

  it("says so when opened, and on its card, only to someone who may see where it is", async () => {
    for (const client of [world.admin, world.viewer]) {
      const opened = await client.call(questionRoutes.get, {
        params: { id: world.ids.ordersQuestion },
      });
      expect({ status: opened.status, body: opened.body }).toEqual({
        status: 501,
        body: { error: NEWER_QUESTION },
      });
      const board = await client.ok(dashboardRoutes.get, { params: { id: world.ids.dashboard } });
      const card = board.cards.find(
        (each) => each.kind === "question" && each.questionId === world.ids.ordersQuestion,
      );
      expect(card).toMatchObject({
        question: { available: false, message: NEWER_QUESTION.message },
      });
    }
    // In Finance, which the viewer may not see: as a question that does not exist.
    await world.viewer.fails(
      questionRoutes.get,
      { params: { id: world.ids.financeQuestion } },
      "not-found",
    );
    const analyst = await world.analyst.call(questionRoutes.get, {
      params: { id: world.ids.financeQuestion },
    });
    expect(analyst.body).toEqual({ error: NEWER_QUESTION });
  });

  it("is moved, put in the trash, and taken out by someone who may, reading only where it is", async () => {
    const id = world.ids.ordersQuestion;
    const revision = await revisionOf(world.server, "question", id);
    const renamed = await world.admin.call(questionRoutes.update, {
      params: { id },
      body: { revision, name: "x" },
    });
    expect(renamed.body).toEqual({ error: NEWER_QUESTION });
    const moved = await world.admin.ok(questionRoutes.move, {
      params: { id },
      body: { revision, collectionId: world.ids.finance },
    });
    expect(moved).toMatchObject({ outline: true, collectionId: world.ids.finance });
    const trashed = await world.admin.ok(questionRoutes.trash, {
      params: { id },
      body: { revision: moved.revision },
    });
    expect(trashed).toMatchObject({ outline: true, archived: true });
    const restored = await world.admin.ok(questionRoutes.restore, {
      params: { id },
      body: { revision: trashed.revision },
    });
    expect(restored).toMatchObject({ outline: true, archived: false, revision: revision + 3 });
    // Each change has its snapshot, the one before with the new place.
    const history = await world.server.services.db.execute(sql`
      select revision, snapshot->>'collectionId' as "collectionId", snapshot->>'archived' as archived
      from revisions where entity_type = 'question' and entity_id = ${id}::uuid
      order by revision`);
    expect((history as unknown as { rows: unknown[] }).rows.slice(-3)).toEqual([
      { revision: revision + 1, collectionId: world.ids.finance, archived: "false" },
      { revision: revision + 2, collectionId: world.ids.finance, archived: "true" },
      { revision: revision + 3, collectionId: world.ids.finance, archived: "false" },
    ]);
  });
});

describe("a question whose query is of this version and does not parse", () => {
  let world: World;
  beforeAll(async () => {
    world = await buildWorld();
    // The version this release writes, with a source no query has.
    await world.server.services.db.execute(
      sql`update questions set query = jsonb_set(query, '{source}', '"nowhere"')
        where id = ${world.ids.ordersQuestion}::uuid`,
    );
  });
  afterAll(() => world.server.stop());

  it("is read by a listing, left out, and logged once", async () => {
    const before = world.server.logs.lines.length;
    for (const client of [world.admin, world.viewer, world.analyst]) {
      for (let again = 0; again < 2; again++) {
        const items = await client.ok(collectionRoutes.items, {
          params: { id: world.ids.shared },
          query: { limit: 100 },
        });
        expect(items.items.map((item) => item.id)).not.toContain(world.ids.ordersQuestion);
        expect(items.items.length).toBeGreaterThan(0);
      }
    }
    const logged = world.server.logs.lines
      .slice(before)
      .filter(
        (line) => line.msg === "A listing left out something this version of Novi cannot read.",
      );
    expect(logged.filter((line) => line.id === world.ids.ordersQuestion)).toEqual([
      expect.objectContaining({ level: "warn", kind: "question", id: world.ids.ordersQuestion }),
    ]);
  });
});

describe("a dashboard saved by a newer version", () => {
  let world: World;
  beforeAll(async () => {
    world = await buildWorld();
    await world.server.services.db.execute(
      sql`update dashboards set parameters = '[{"version": 2}]' where id = ${world.ids.dashboard}::uuid`,
    );
  });
  afterAll(() => world.server.stop());

  it("says so when opened, stays listed, and is put away by someone who may", async () => {
    const id = world.ids.dashboard;
    const opened = await world.viewer.call(dashboardRoutes.get, { params: { id } });
    expect(opened.body).toEqual({ error: NEWER_DASHBOARD });
    const items = await world.viewer.ok(collectionRoutes.items, {
      params: { id: world.ids.shared },
      query: { limit: 100 },
    });
    expect(items.items.map((item) => item.id)).toContain(id);
    const revision = await revisionOf(world.server, "dashboard", id);
    const trashed = await world.admin.ok(dashboardRoutes.trash, {
      params: { id },
      body: { revision },
    });
    expect(trashed).toMatchObject({ outline: true, archived: true, revision: revision + 1 });
    const restored = await world.admin.ok(dashboardRoutes.restore, {
      params: { id },
      body: { revision: trashed.revision },
    });
    expect(restored).toMatchObject({ outline: true, archived: false });
  });
});

describe("a table whose field this version cannot read", () => {
  let world: World;
  beforeAll(async () => {
    world = await buildWorld();
    await world.server.services.db.execute(
      sql`update fields set edited = '{}'::jsonb where table_id = ${world.ids.salaries}::uuid`,
    );
  });
  afterAll(() => world.server.stop());

  const read = async (ids: string[]) =>
    (await world.analyst.ok(questionRoutes.read, { body: { ids } })).questions;

  it("refuses the question that reads it, as reading it alone does, and none beside it", async () => {
    const { ordersQuestion, salariesQuestion, viaQuestion } = world.ids;
    const alone = await world.analyst.call(questionRoutes.get, {
      params: { id: salariesQuestion },
    });
    expect(alone.body).toMatchObject({ error: { code: "forbidden" } });
    const together = await read([ordersQuestion, salariesQuestion, viaQuestion]);
    expect(together).toMatchObject([
      { question: { id: ordersQuestion } },
      { id: salariesQuestion, ...(alone.body as object) },
      { question: { id: viaQuestion } },
    ]);
  });

  it("leaves a list and a dashboard whose question reads it as they are for the rest", async () => {
    const { dashboard, finance, ordersQuestion, salariesQuestion, shared } = world.ids;
    const items = await world.analyst.ok(collectionRoutes.items, {
      params: { id: shared },
      query: { limit: 100 },
    });
    const listed = items.items.map((item) => item.id);
    expect(listed).toContain(ordersQuestion);
    expect(listed).not.toContain(salariesQuestion);
    // Its question is moved where the viewer may not go: nothing of it is read for them.
    await world.server.services.db.execute(
      sql`update questions set collection_id = ${finance}::uuid where id = ${salariesQuestion}::uuid`,
    );
    for (const person of [world.viewer, world.analyst]) {
      const opened = await person.ok(dashboardRoutes.get, { params: { id: dashboard } });
      const shown = opened.cards.flatMap((card) =>
        card.kind === "question" ? [[card.questionId, card.question.available]] : [],
      );
      expect(shown).toContainEqual([ordersQuestion, true]);
      expect(shown).toContainEqual([salariesQuestion, false]);
    }
  });
});
