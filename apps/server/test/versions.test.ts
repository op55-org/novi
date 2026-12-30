import {
  dashboardRoutes,
  historyRoutes,
  newId,
  permissionRoutes,
  questionRoutes,
} from "@novi/core";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { pruneHistoryOf } from "../src/content/history.ts";
import { CLUSTER_DATABASES } from "./support/cluster.ts";
import { addOwnedQuestion, documentOf } from "./support/dashboards.ts";
import { type FreshDatabase, freshDatabase, testSession, watch } from "./support/postgres.ts";
import { buildWorld, type World } from "./support/world.ts";

describe.each(CLUSTER_DATABASES)("seeing history and restoring it on %s", (kind) => {
  let world: World;
  let database: FreshDatabase | undefined;
  beforeAll(async () => {
    database = kind === "postgres" ? await freshDatabase() : undefined;
    world = await buildWorld(database ? { database: await database.open() } : {});
  });
  afterAll(async () => {
    await world?.server.stop();
    await database?.drop();
  });

  const create = async () =>
    world.analyst.ok(questionRoutes.create, {
      body: { name: "Orders", query: world.orders(), collectionId: world.ids.shared },
    });
  const board = async () =>
    world.analyst.ok(dashboardRoutes.create, {
      body: { name: "Team", collectionId: world.ids.shared },
    });

  it.each([
    ["viewer", "ordersQuestion", 200, 403],
    ["analyst", "ordersQuestion", 200, 409],
    ["viewer", "financeQuestion", 404, 404],
    ["viewer", "salariesQuestion", 404, 404],
    ["signed out", "ordersQuestion", 401, 401],
  ] as const)("%s on %s", async (who, key, read, write) => {
    const client = who === "signed out" ? world.server.client() : world[who];
    const params = { id: world.ids[key], kind: "question" as const };
    expect((await client.call(historyRoutes.list, { params })).status).toBe(read);
    expect(
      (await client.call(historyRoutes.get, { params: { ...params, version: 1 } })).status,
    ).toBe(read);
    expect(
      (
        await client.call(questionRoutes.restoreVersion, {
          params: { id: params.id },
          body: { revision: 90, version: 1 },
        })
      ).status,
    ).toBe(write);
  });

  it("says a move out of someone's own items as each reader calls them", async () => {
    const { analyst, admin, ids } = world;
    const made = await analyst.ok(questionRoutes.create, {
      body: {
        name: "Moving",
        query: world.orders(),
        collectionId: (await analyst.me()).user.personalCollectionId,
      },
    });
    const params = { id: made.id, kind: "question" as const };
    await analyst.ok(questionRoutes.move, {
      params: { id: made.id },
      body: { revision: made.revision, collectionId: ids.shared },
    });
    const said = async (client: typeof analyst) =>
      (await client.ok(historyRoutes.list, { params })).entries[0]?.changes;
    expect(await said(analyst)).toEqual(["Moved from My items to Shared"]);
    expect(await said(admin)).toEqual(["Moved from Ana Analyst's personal collection to Shared"]);
  });

  it("keeps a list with its reader and thing, and uses the neighbour across the page", async () => {
    const { id } = await create();
    const params = { kind: "question" as const, id };
    await world.admin.ok(questionRoutes.update, {
      params: { id },
      body: { name: "Totals", revision: 1 },
    });
    const first = await world.viewer.ok(historyRoutes.list, { params, query: { limit: 1 } });
    expect(first.entries).toMatchObject([
      { revision: 2, changes: ["Renamed “Orders” to “Totals”"], by: { name: "Ada Admin" } },
    ]);
    const cursor = first.nextCursor ?? "";
    const last = await world.viewer.ok(historyRoutes.list, { params, query: { cursor } });
    expect(last).toMatchObject({
      nextCursor: null,
      entries: [{ revision: 1, by: { id: world.ids.analyst } }],
    });
    await world.admin.fails(historyRoutes.list, { params, query: { cursor } }, "invalid-request");
    await world.viewer.fails(
      historyRoutes.list,
      { params: { ...params, id: world.ids.ordersQuestion }, query: { cursor } },
      "invalid-request",
    );
    await world.viewer.fails(
      historyRoutes.list,
      { params, query: { cursor: `x${cursor.slice(1, 40)}abc${cursor.slice(43)}` } },
      "invalid-request",
    );
  });

  it("keeps the current place without naming a restricted collection, and refuses in the trash as an edit is", async () => {
    const { id } = await create();
    const params = { id };
    await world.admin.ok(questionRoutes.move, {
      params,
      body: { revision: 1, collectionId: world.ids.finance },
    });
    await world.viewer.fails(historyRoutes.list, { params: { id, kind: "question" } }, "not-found");
    await world.admin.ok(questionRoutes.move, {
      params,
      body: { revision: 2, collectionId: world.ids.salesTeam },
    });
    await world.admin.ok(questionRoutes.trash, { params, body: { revision: 3 } });
    const list = await world.seller.ok(historyRoutes.list, { params: { id, kind: "question" } });
    expect(JSON.stringify(list)).not.toContain("Finance");
    expect(list.entries[1]?.changes.join()).toContain("a collection you cannot see");
    const version = { params: { id, kind: "question" as const, version: 1 } };
    expect(await world.seller.ok(historyRoutes.get, version)).toMatchObject({ canRestore: false });
    const refused = await world.seller.fails(
      questionRoutes.restoreVersion,
      { params, body: { revision: 4, version: 1 } },
      "conflict",
    );
    expect(refused.message).toBe("This question is in the trash. Restore it before changing it.");
    expect(await world.admin.ok(questionRoutes.get, { params })).toMatchObject({
      archived: true,
      revision: 4,
    });
    await world.admin.ok(questionRoutes.restore, { params, body: { revision: 4 } });
    expect(await world.seller.ok(historyRoutes.get, version)).toMatchObject({ canRestore: true });
    const restored = await world.seller.ok(questionRoutes.restoreVersion, {
      params,
      body: { revision: 5, version: 1 },
    });
    expect(restored).toMatchObject({
      archived: false,
      collectionId: world.ids.salesTeam,
      revision: 6,
    });
  });

  it("refuses unknown snapshot versions, and reads a stored name a save would refuse", async () => {
    const { id } = await create();
    const params = { id, kind: "question" as const };
    await world.admin.ok(questionRoutes.update, {
      params: { id },
      body: { revision: 1, name: "Today" },
    });
    const set = async (patch: object) =>
      world.server.services.db.execute(
        sql`update revisions set snapshot=snapshot || ${JSON.stringify(patch)}::jsonb where entity_id=${id}::uuid and revision=1`,
      );
    await set({ name: "Old\nname" });
    expect(
      await world.admin.ok(historyRoutes.get, { params: { ...params, version: 1 } }),
    ).toMatchObject({ question: { name: "Old\nname" } });
    await world.admin.fails(
      questionRoutes.restoreVersion,
      { params: { id }, body: { version: 1, revision: 2 } },
      "invalid-request",
    );
    await set({ version: 99 });
    expect((await world.admin.ok(historyRoutes.list, { params })).entries[1]).toMatchObject({
      available: false,
      changes: [],
    });
    await world.admin.fails(
      historyRoutes.get,
      { params: { ...params, version: 1 } },
      "unsupported",
    );
    await world.admin.fails(
      questionRoutes.restoreVersion,
      { params: { id }, body: { version: 1, revision: 2 } },
      "unsupported",
    );
  });

  it("does not disclose a query someone cannot see today or restore it without SQL access", async () => {
    const { id } = await world.admin.ok(questionRoutes.create, {
      body: {
        name: "Was SQL",
        collectionId: world.ids.salesTeam,
        query: world.native("select 'private'"),
      },
    });
    await world.admin.ok(questionRoutes.update, {
      params: { id },
      body: { revision: 1, query: world.orders() },
    });
    const history = await world.seller.ok(historyRoutes.list, { params: { id, kind: "question" } });
    expect(JSON.stringify(history)).not.toContain("private");
    expect(history.entries[1]?.available).toBe(false);
    await world.seller.fails(
      historyRoutes.get,
      { params: { kind: "question", id, version: 1 } },
      "not-found",
    );
    await world.seller.fails(
      questionRoutes.restoreVersion,
      { params: { id }, body: { version: 1, revision: 2 } },
      "not-found",
    );
  });

  it("checks native permission even when restoring identical SQL", async () => {
    const params = { id: world.ids.source };
    const data = await world.admin.ok(permissionRoutes.data, { params });
    const changed = await world.admin.ok(permissionRoutes.replaceData, {
      params,
      body: {
        revision: data.revision,
        grants: data.grants.map((grant) =>
          grant.groupId === world.ids.analysts ? { ...grant, native: false } : grant,
        ),
      },
    });
    try {
      const id = world.ids.nativeQuestion;
      expect(
        (
          await world.analyst.ok(historyRoutes.get, {
            params: { id, kind: "question", version: 1 },
          })
        ).kind,
      ).toBe("question");
      await world.analyst.fails(
        questionRoutes.restoreVersion,
        { params: { id }, body: { revision: 1, version: 1 } },
        "forbidden",
      );
    } finally {
      await world.admin.ok(permissionRoutes.replaceData, {
        params,
        body: { revision: changed.revision, grants: data.grants },
      });
    }
  });

  it("reads the embedded questions of a version 1 dashboard without needing a later document", async () => {
    const { id } = await board();
    const own = await addOwnedQuestion(world.analyst, id, { name: "First", query: world.orders() });
    const db = world.server.services.db;
    const embedded = own.dashboard.questions.map((q) => ({ ...q, name: "Embedded" }));
    await db.execute(
      sql`update revisions set snapshot=snapshot || ${JSON.stringify({ version: 1, questions: embedded })}::jsonb where entity_id=${id}::uuid and revision=2`,
    );
    const read = await world.analyst.ok(historyRoutes.get, {
      params: { id, kind: "dashboard", version: 2 },
    });
    expect(read).toMatchObject({ dashboard: { questions: [{ name: "Embedded" }] } });
    const saved = await world.analyst.ok(dashboardRoutes.restoreVersion, {
      params: { id },
      body: { revision: 2, version: 2 },
    });
    expect(saved.questions[0]?.name).toBe("Embedded");
  });

  it("allows only one restore from the same current revision", async () => {
    const { id } = await create();
    const params = { id };
    await world.admin.ok(questionRoutes.update, {
      params,
      body: { revision: 1, query: world.table("customers") },
    });
    const before = await world.viewer.ok(historyRoutes.list, { params: { kind: "question", id } });
    expect(before.entries[0]?.query).toMatchObject({
      before: expect.stringMatching(/orders/i),
      after: expect.stringMatching(/customers/i),
    });
    const restore = () =>
      world.analyst.call(questionRoutes.restoreVersion, {
        params,
        body: { revision: 2, version: 1 },
      });
    // Hold the row until both requests have validated the same current
    // revision and are waiting to write. PGlite serializes its transactions.
    const session = database ? await testSession(database.url) : null;
    try {
      await session?.query("begin");
      await session?.query("select 1 from questions where id=$1 for update", [id]);
      const requests = [watch(restore()), watch(restore())];
      if (session) {
        expect(
          await session.settledOrWaiting(() => requests.some((request) => request.settled()), 2),
        ).toBe(false);
        await session.query("rollback");
      }
      const replies = await Promise.all(requests.map((request) => request.promise));
      expect(replies.map((result) => result.status).sort()).toEqual([200, 409]);
    } finally {
      await session?.end();
    }
    const history = await world.viewer.ok(historyRoutes.list, { params: { kind: "question", id } });
    expect(history.entries.map((row) => row.revision)).toEqual([3, 2, 1]);
    expect(history.entries[0]?.restoredFrom).toBe(history.entries[2]?.at);
    expect((await world.admin.ok(questionRoutes.get, { params })).query).toEqual(world.orders());
  });

  it("reads only the named version of an owned question, even when removed, and brings it back atomically", async () => {
    const { id } = await board();
    const params = { id };
    const own = await addOwnedQuestion(world.analyst, id, {
      name: "Orders",
      query: world.orders(),
    });
    const changed = await world.analyst.ok(dashboardRoutes.save, {
      params,
      body: {
        ...documentOf(own.dashboard),
        questions: own.dashboard.questions.map((q) => ({
          ...q,
          name: "New",
          query: world.table("customers"),
        })),
      },
    });
    await world.analyst.ok(dashboardRoutes.save, {
      params,
      body: { ...documentOf(changed), cards: [], questions: [] },
    });
    const history = await world.viewer.ok(historyRoutes.list, {
      params: { kind: "dashboard", id },
    });
    expect(history.entries[0]?.changes).toContain("Removed 1 card (“New”)");
    const past = await world.viewer.ok(historyRoutes.get, {
      params: { kind: "dashboard", id, version: 2 },
    });
    expect(past).toMatchObject({
      canRestore: false,
      dashboard: { questions: [{ name: "Orders", revision: 1, query: world.orders() }] },
    });
    await world.viewer.fails(
      dashboardRoutes.restoreVersion,
      { params, body: { revision: 4, version: 2 } },
      "forbidden",
    );
    const result = await world.analyst.ok(dashboardRoutes.restoreVersion, {
      params,
      body: { revision: 4, version: 2 },
    });
    expect(result).toMatchObject({
      revision: 5,
      questions: [{ id: own.id, name: "Orders", query: world.orders(), revision: 4 }],
    });
    await world.analyst.fails(
      dashboardRoutes.restoreVersion,
      { params, body: { revision: 4, version: 2 } },
      "conflict",
    );
  });

  it("hides unavailable titles and refuses to add a card from the trash", async () => {
    const { id } = await board();
    const params = { id };
    const q = await create();
    const initial = await world.admin.ok(dashboardRoutes.get, { params });
    const saved = await world.admin.ok(dashboardRoutes.save, {
      params,
      body: {
        ...documentOf(initial),
        cards: [
          {
            kind: "question",
            questionId: q.id,
            id: newId(),
            x: 0,
            y: 0,
            w: 6,
            h: 4,
            tabId: null,
            overrides: { title: "Secret" },
          },
        ],
      },
    });
    await world.admin.ok(dashboardRoutes.save, {
      params,
      body: { ...documentOf(saved), cards: [] },
    });
    await world.admin.ok(questionRoutes.trash, { params: { id: q.id }, body: { revision: 1 } });
    const past = await world.viewer.ok(historyRoutes.get, {
      params: { kind: "dashboard", id, version: 2 },
    });
    expect(JSON.stringify(past)).not.toContain("Secret");
    expect(
      JSON.stringify(
        await world.viewer.ok(historyRoutes.list, { params: { kind: "dashboard", id } }),
      ),
    ).not.toContain("Secret");
    const refusal = await world.analyst.fails(
      dashboardRoutes.restoreVersion,
      { params, body: { revision: 3, version: 2 } },
      "invalid-request",
    );
    expect(refusal.message).toContain("trash");
    expect((await world.admin.ok(dashboardRoutes.get, { params })).revision).toBe(3);
  });

  it("keeps a hidden card as it is today, without describing even its old overrides", async () => {
    const { id } = await world.admin.ok(dashboardRoutes.create, {
      body: { name: "Team", collectionId: world.ids.salesTeam },
    });
    const params = { id };
    const initial = await world.admin.ok(dashboardRoutes.get, { params });
    const card = {
      id: newId(),
      kind: "question" as const,
      questionId: world.ids.financeQuestion,
      tabId: null,
      x: 0,
      y: 0,
      w: 12,
      h: 5,
    };
    const first = await world.admin.ok(dashboardRoutes.save, {
      params,
      body: { ...documentOf(initial), cards: [{ ...card, overrides: { title: "Old title" } }] },
    });
    await world.admin.ok(dashboardRoutes.save, {
      params,
      body: { ...documentOf(first), cards: [{ ...card, overrides: { title: "Present title" } }] },
    });
    await world.server.services.db.execute(
      sql`update revisions set snapshot=jsonb_set(snapshot,'{cards,0,overrides,title}',to_jsonb(${"Old\ntitle"}::text)) where entity_id=${id}::uuid and revision=2`,
    );
    const part = await world.seller.ok(historyRoutes.list, { params: { kind: "dashboard", id } });
    expect(part.entries[0]?.changes).toEqual([]);
    const saved = await world.seller.ok(dashboardRoutes.restoreVersion, {
      params,
      body: { revision: 3, version: 2 },
    });
    expect(saved.cards[0]).toMatchObject({ question: { available: false }, overrides: {} });
    expect((await world.admin.ok(dashboardRoutes.get, { params })).cards[0]).toMatchObject({
      overrides: { title: "Present title" },
    });
  });

  it("never substitutes the live question for an unreadable owned revision or saves part of a dashboard", async () => {
    const { id } = await board();
    const params = { id };
    const own = await addOwnedQuestion(world.analyst, id, {
      name: "Orders",
      query: world.orders(),
    });
    await world.analyst.ok(dashboardRoutes.save, {
      params,
      body: {
        ...documentOf(own.dashboard),
        name: "Today",
        questions: own.dashboard.questions.map((q) => ({ ...q, name: "Today’s orders" })),
      },
    });
    const db = world.server.services.db;
    await db.execute(
      sql`update revisions set snapshot=jsonb_set(snapshot,'{version}', '99') where entity_id=${own.id}::uuid and revision=1`,
    );
    const past = await world.viewer.ok(historyRoutes.get, {
      params: { id, kind: "dashboard", version: 2 },
    });
    expect(past).toMatchObject({
      dashboard: {
        cards: [{ question: { available: false, message: "This version cannot be shown." } }],
        questions: [],
      },
    });
    await world.admin.fails(
      dashboardRoutes.restoreVersion,
      { params, body: { revision: 3, version: 2 } },
      "unsupported",
    );
    expect(await world.admin.ok(dashboardRoutes.get, { params })).toMatchObject({
      name: "Today",
      revision: 3,
      questions: [{ name: "Today’s orders", revision: 2 }],
    });
    await db.execute(
      sql`update questions set query=jsonb_set(query,'{version}','99') where id=${own.id}::uuid`,
    );
    expect(
      await world.viewer.ok(historyRoutes.get, { params: { id, kind: "dashboard", version: 3 } }),
    ).toMatchObject({
      dashboard: {
        cards: [
          { question: { available: false, message: expect.stringContaining("newer version") } },
        ],
        questions: [],
      },
    });
  });

  it("refuses a restore on a dashboard in the trash, and of its own question alone", async () => {
    const { id } = await board();
    const own = await addOwnedQuestion(world.analyst, id, {
      name: "Orders",
      query: world.orders(),
    });
    await world.analyst.fails(
      questionRoutes.restoreVersion,
      { params: { id: own.id }, body: { revision: 1, version: 1 } },
      "invalid-request",
    );
    const params = { id };
    await world.admin.ok(dashboardRoutes.trash, { params, body: { revision: 2 } });
    expect(
      await world.analyst.ok(historyRoutes.get, { params: { id, kind: "dashboard", version: 2 } }),
    ).toMatchObject({ canRestore: false });
    const refused = await world.analyst.fails(
      dashboardRoutes.restoreVersion,
      { params, body: { revision: 3, version: 2 } },
      "conflict",
    );
    expect(refused.message).toBe("This dashboard is in the trash. Restore it before changing it.");
    await world.admin.ok(dashboardRoutes.restore, { params, body: { revision: 3 } });
    const restored = await world.analyst.ok(dashboardRoutes.restoreVersion, {
      params,
      body: { revision: 4, version: 2 },
    });
    expect(restored).toMatchObject({
      revision: 5,
      archived: false,
      collectionId: world.ids.shared,
    });
  });

  it("refuses a missing table before writing", async () => {
    const { id } = await create();
    await world.admin.ok(questionRoutes.update, {
      params: { id },
      body: { revision: 1, query: world.table("customers") },
    });
    await world.server.services.db.execute(
      sql`update revisions set snapshot=jsonb_set(snapshot,'{query,source,table}', '"gone"') where entity_id=${id}::uuid and revision=1`,
    );
    const failed = await world.admin.call(questionRoutes.restoreVersion, {
      params: { id },
      body: { revision: 2, version: 1 },
    });
    expect(failed.body).toMatchObject({ error: { message: expect.stringMatching(/gone|table/i) } });
    expect((await world.admin.ok(questionRoutes.get, { params: { id } })).revision).toBe(2);
  });

  it("restores the oldest kept while pruning, and retains the date after it goes", async () => {
    const { id } = await create();
    const db = world.server.services.db;
    await db.execute(sql`insert into revisions(id,entity_type,entity_id,revision,snapshot,created_at)
      select gen_random_uuid(),entity_type,entity_id,i,snapshot,created_at from revisions,generate_series(2,101) i where entity_id=${id}::uuid`);
    await db.execute(sql`update questions set revision=101 where id=${id}::uuid`);
    await pruneHistoryOf(db, "question", id);
    await world.admin.fails(
      questionRoutes.restoreVersion,
      { params: { id }, body: { revision: 101, version: 1 } },
      "not-found",
    );
    const [restored] = await Promise.all([
      world.admin.ok(questionRoutes.restoreVersion, {
        params: { id },
        body: { revision: 101, version: 2 },
      }),
      pruneHistoryOf(db, "question", id),
    ]);
    expect(restored.revision).toBe(102);
    await pruneHistoryOf(db, "question", id);
    const part = await world.admin.ok(historyRoutes.list, { params: { id, kind: "question" } });
    expect(part.entries[0]?.restoredFrom).toBeTruthy();
    expect(part.entries).toHaveLength(10);
    expect(
      (
        await world.admin.ok(questionRoutes.restoreVersion, {
          params: { id },
          body: { revision: 102, version: 50 },
        })
      ).revision,
    ).toBe(103);
  });
});
