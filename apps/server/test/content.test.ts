import { readFile } from "node:fs/promises";
import {
  type CardInput,
  col,
  collectionRoutes,
  dashboardRoutes,
  datasourceRoutes,
  groupRoutes,
  newId,
  permissionRoutes,
  questionRoutes,
  ROOT_COLLECTION_ID,
  searchRoutes,
  settingsRoutes,
  trashRoutes,
} from "@novi/core";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { auditEvents, revisions } from "../src/db/schema.ts";
import { addOwnedQuestion, documentOf } from "./support/dashboards.ts";
import { createTestServer, revisionOf, wholeTree } from "./support/server.ts";
import { buildWorld, type World } from "./support/world.ts";

let world: World;
const rev = (kind: "collection" | "question" | "dashboard", id: string) =>
  revisionOf(world.server, kind, id);

beforeAll(async () => {
  world = await buildWorld();
});
afterAll(() => world.server.stop());

describe("collections", () => {
  it("nests, renames, and lists with breadcrumbs", async () => {
    const parent = await world.analyst.ok(collectionRoutes.create, {
      body: { name: "Marketing", description: "Campaigns", parentId: world.ids.shared },
    });
    const child = await world.analyst.ok(collectionRoutes.create, {
      body: { name: "Paid", parentId: parent.id },
    });
    expect(child.path.map((step) => step.name)).toEqual(["Our analytics", "Shared", "Marketing"]);
    expect(child).toMatchObject({
      actions: { rename: true, edit: true, move: true, trash: true, restore: false, delete: false },
      archived: false,
      personalOwnerId: null,
    });
    const renamed = await world.analyst.ok(collectionRoutes.update, {
      params: { id: child.id },
      body: { revision: child.revision, name: "Paid media", description: "" },
    });
    expect(renamed).toMatchObject({ name: "Paid media", description: null, revision: 2 });
    const tree = { collections: await wholeTree(world.analyst) };
    expect(tree.collections.map((node) => node.name)).toEqual(
      expect.arrayContaining([
        "Our analytics",
        "Shared",
        "Marketing",
        "Paid media",
        "Ana Analyst's personal collection",
      ]),
    );
    expect(tree.collections.map((node) => node.name)).not.toContain(
      "Vic Viewer's personal collection",
    );
  });

  it("refuses a change over one its author did not read, and writes only what is sent", async () => {
    const made = await world.analyst.ok(collectionRoutes.create, {
      body: { name: "Forecasts", description: "Next quarter", parentId: world.ids.shared },
    });
    // Someone else changes the description first.
    const theirs = await world.admin.ok(collectionRoutes.update, {
      params: { id: made.id },
      body: { revision: made.revision, description: "Next two quarters" },
    });
    expect(theirs.revision).toBe(made.revision + 1);
    const late = await world.analyst.fails(
      collectionRoutes.update,
      { params: { id: made.id }, body: { revision: made.revision, name: "Projections" } },
      "conflict",
    );
    expect(late.message).toMatch(/since you opened it/);
    expect(await world.analyst.ok(collectionRoutes.get, { params: { id: made.id } })).toMatchObject(
      { name: "Forecasts", description: "Next two quarters" },
    );
    // Sent again over their revision, the name is written and their description kept.
    const renamed = await world.analyst.ok(collectionRoutes.update, {
      params: { id: made.id },
      body: { revision: theirs.revision, name: "Projections" },
    });
    expect(renamed).toMatchObject({
      name: "Projections",
      description: "Next two quarters",
      revision: theirs.revision + 1,
    });
    // Moving it raises the revision too, so a rename read before the move is refused.
    const moved = await world.analyst.ok(collectionRoutes.move, {
      params: { id: made.id },
      body: { revision: await rev("collection", made.id), parentId: world.ids.salesTeam },
    });
    expect(moved.revision).toBe(renamed.revision + 1);
    await world.analyst.fails(
      collectionRoutes.update,
      { params: { id: made.id }, body: { revision: renamed.revision, name: "Late" } },
      "conflict",
    );
  });

  it("moves only with edit at both ends, never into itself", async () => {
    const a = await world.analyst.ok(collectionRoutes.create, {
      body: { name: "A", parentId: world.ids.shared },
    });
    const b = await world.analyst.ok(collectionRoutes.create, {
      body: { name: "B", parentId: a.id },
    });
    await world.analyst.fails(
      collectionRoutes.move,
      { params: { id: a.id }, body: { revision: await rev("collection", a.id), parentId: b.id } },
      "invalid-request",
    );
    await world.analyst.fails(
      collectionRoutes.move,
      { params: { id: a.id }, body: { revision: await rev("collection", a.id), parentId: a.id } },
      "invalid-request",
    );
    // Finance is view-only for analysts.
    await world.analyst.fails(
      collectionRoutes.move,
      {
        params: { id: b.id },
        body: { revision: await rev("collection", b.id), parentId: world.ids.finance },
      },
      "forbidden",
    );
    const moved = await world.analyst.ok(collectionRoutes.move, {
      params: { id: b.id },
      body: { revision: await rev("collection", b.id), parentId: world.ids.shared },
    });
    expect(moved.parentId).toBe(world.ids.shared);
    // The seller may edit Sales team but not Shared, where B is.
    await world.seller.fails(
      collectionRoutes.move,
      {
        params: { id: b.id },
        body: { revision: await rev("collection", b.id), parentId: world.ids.salesTeam },
      },
      "forbidden",
    );
  });

  it("keeps the root and personal collections in place", async () => {
    await world.admin.fails(
      collectionRoutes.move,
      {
        params: { id: ROOT_COLLECTION_ID },
        body: { revision: await rev("collection", ROOT_COLLECTION_ID), parentId: world.ids.shared },
      },
      "forbidden",
    );
    await world.admin.fails(
      collectionRoutes.trash,
      {
        params: { id: ROOT_COLLECTION_ID },
        body: { revision: await rev("collection", ROOT_COLLECTION_ID) },
      },
      "forbidden",
    );
    await world.viewer.fails(
      collectionRoutes.trash,
      {
        params: { id: world.ids.viewerPersonal },
        body: { revision: await rev("collection", world.ids.viewerPersonal) },
      },
      "forbidden",
    );
    await world.viewer.fails(
      collectionRoutes.update,
      { params: { id: world.ids.viewerPersonal }, body: { revision: 1, name: "Mine" } },
      "forbidden",
    );
    const personal = await world.viewer.ok(collectionRoutes.get, {
      params: { id: world.ids.viewerPersonal },
    });
    expect(personal).toMatchObject({
      personalOwnerId: world.ids.viewer,
      actions: {
        rename: false,
        edit: true,
        move: false,
        trash: false,
        restore: false,
        delete: false,
      },
      parentId: null,
    });
  });

  it("trashes a collection with what it holds, and restores it", async () => {
    const box = await world.analyst.ok(collectionRoutes.create, {
      body: { name: "Old reports", parentId: world.ids.shared },
    });
    const inner = await world.analyst.ok(collectionRoutes.create, {
      body: { name: "Older", parentId: box.id },
    });
    const question = await world.analyst.ok(questionRoutes.create, {
      body: { name: "Stale numbers", collectionId: inner.id, query: world.orders() },
    });
    await world.analyst.ok(collectionRoutes.trash, {
      params: { id: box.id },
      body: { revision: await rev("collection", box.id) },
    });
    expect(
      (await world.analyst.ok(questionRoutes.get, { params: { id: question.id } })).archived,
    ).toBe(true);
    expect(
      (await world.analyst.ok(collectionRoutes.get, { params: { id: inner.id } })).archived,
    ).toBe(true);
    const shared = await world.analyst.ok(collectionRoutes.items, {
      params: { id: world.ids.shared },
    });
    expect(shared.items.map((item) => item.name)).not.toContain("Old reports");
    const trash = await world.analyst.ok(trashRoutes.list, {});
    expect(trash.items.map((item) => item.name)).toContain("Old reports");
    expect(trash.items.map((item) => item.name)).not.toContain("Older");
    // Nothing new goes into the trash.
    await world.analyst.fails(
      questionRoutes.create,
      { body: { name: "Into the bin", collectionId: inner.id, query: world.orders() } },
      "conflict",
    );
    // What is in the trash with its collection is not put there again.
    await world.analyst.fails(
      collectionRoutes.trash,
      { params: { id: inner.id }, body: { revision: await rev("collection", inner.id) } },
      "conflict",
    );
    await world.analyst.ok(collectionRoutes.restore, {
      params: { id: box.id },
      body: { revision: await rev("collection", box.id) },
    });
    // Put there first, it waits in the trash for its collection.
    await world.analyst.ok(collectionRoutes.trash, {
      params: { id: inner.id },
      body: { revision: await rev("collection", inner.id) },
    });
    await world.analyst.ok(collectionRoutes.trash, {
      params: { id: box.id },
      body: { revision: await rev("collection", box.id) },
    });
    const both = await world.analyst.ok(trashRoutes.list, {});
    expect(
      both.items
        .filter((item) => item.name.startsWith("Old"))
        .map((item) => [item.name, item.actions.restore])
        .sort(),
    ).toEqual([
      ["Old reports", true],
      ["Older", false],
    ]);
    const first = await world.analyst.fails(
      collectionRoutes.restore,
      { params: { id: inner.id }, body: { revision: await rev("collection", inner.id) } },
      "conflict",
    );
    expect(first.message).toMatch(/Restore that collection first/);
    await world.analyst.ok(collectionRoutes.restore, {
      params: { id: box.id },
      body: { revision: await rev("collection", box.id) },
    });
    await world.analyst.ok(collectionRoutes.restore, {
      params: { id: inner.id },
      body: { revision: await rev("collection", inner.id) },
    });
    expect(
      (await world.analyst.ok(questionRoutes.get, { params: { id: question.id } })).archived,
    ).toBe(false);
    expect((await world.viewer.call(trashRoutes.list, {})).status).toBe(200);
  });
});

describe("questions", () => {
  it("saves revisions and refuses a stale one", async () => {
    const created = await world.analyst.ok(questionRoutes.create, {
      body: {
        name: "Orders",
        description: "All of them",
        collectionId: world.ids.shared,
        query: world.orders(),
        visualization: { type: "table", settings: { "table.pageSize": 50 } },
      },
    });
    expect(created).toMatchObject({
      revision: 1,
      createdBy: { name: "Ana Analyst" },
      updatedBy: { name: "Ana Analyst" },
      datasourceId: world.ids.source,
      archived: false,
    });
    const first = await world.analyst.ok(questionRoutes.update, {
      params: { id: created.id },
      body: { revision: 1, name: "All orders", visualization: { type: "bar", settings: {} } },
    });
    expect(first.revision).toBe(2);
    const error = await world.admin.fails(
      questionRoutes.update,
      { params: { id: created.id }, body: { revision: 1, name: "Mine wins" } },
      "conflict",
    );
    expect(error.message).toMatch(/Reload/);
    const second = await world.admin.ok(questionRoutes.update, {
      params: { id: created.id },
      body: { revision: 2, description: null },
    });
    expect(second).toMatchObject({
      revision: 3,
      name: "All orders",
      description: null,
      updatedBy: { name: "Ada Admin" },
    });
    const saved = await world.server.services.db
      .select()
      .from(revisions)
      .where(eq(revisions.entityId, created.id));
    expect(saved.map((revision) => revision.revision).sort()).toEqual([1, 2, 3]);
  });

  it("refuses unknown query versions and malformed queries", async () => {
    await world.analyst.fails(
      questionRoutes.create,
      {
        body: {
          name: "Future",
          collectionId: world.ids.shared,
          query: { ...world.orders(), version: 2 } as unknown as ReturnType<World["orders"]>,
        },
      },
      "invalid-request",
    );
    await world.analyst.fails(
      questionRoutes.create,
      { body: { name: "Nowhere", query: world.orders() } as never },
      "invalid-request",
    );
    // A source that does not exist is answered as one the person may not see.
    await world.analyst.fails(
      questionRoutes.create,
      {
        body: {
          name: "Gone",
          collectionId: world.ids.shared,
          query: { ...world.orders(), datasourceId: newId() },
        },
      },
      "not-found",
    );
  });

  it("moves between collections with edit at both ends", async () => {
    const question = await world.analyst.ok(questionRoutes.create, {
      body: { name: "Movable", collectionId: world.ids.shared, query: world.orders() },
    });
    await world.analyst.fails(
      questionRoutes.move,
      {
        params: { id: question.id },
        body: { revision: await rev("question", question.id), collectionId: world.ids.finance },
      },
      "forbidden",
    );
    const moved = await world.analyst.ok(questionRoutes.move, {
      params: { id: question.id },
      body: { revision: await rev("question", question.id), collectionId: world.ids.salesTeam },
    });
    expect(moved.collectionId).toBe(world.ids.salesTeam);
  });

  it("goes to the trash and comes back", async () => {
    const question = await world.analyst.ok(questionRoutes.create, {
      body: { name: "Disposable", collectionId: world.ids.shared, query: world.orders() },
    });
    await world.viewer.fails(
      questionRoutes.trash,
      { params: { id: question.id }, body: { revision: await rev("question", question.id) } },
      "forbidden",
    );
    await world.analyst.ok(questionRoutes.trash, {
      params: { id: question.id },
      body: { revision: await rev("question", question.id) },
    });
    expect((await world.analyst.ok(trashRoutes.list, {})).items.map((item) => item.id)).toContain(
      question.id,
    );
    const restored = await world.analyst.ok(questionRoutes.restore, {
      params: { id: question.id },
      body: { revision: await rev("question", question.id) },
    });
    expect(restored.archived).toBe(false);
  });
});

describe("dashboards", () => {
  const card = (questionId: string, x = 0, tabId: string | null = null): CardInput => ({
    id: newId(),
    tabId,
    kind: "question",
    questionId,
    x,
    y: 0,
    w: 6,
    h: 4,
  });

  it("saves the whole document with tabs, cards, parameters, and wiring", async () => {
    const created = await world.analyst.ok(dashboardRoutes.create, {
      body: { name: "Sales", collectionId: world.ids.shared },
    });
    expect(created).toMatchObject({
      revision: 1,
      cards: [],
      tabs: [],
      parameters: [],
      actions: { rename: true, edit: true, move: true, trash: true, restore: false, delete: false },
    });
    const tab = { id: newId(), name: "Summary" };
    const second = { id: newId(), name: "Details" };
    const saved = await world.analyst.ok(dashboardRoutes.save, {
      params: { id: created.id },
      body: {
        revision: 1,
        name: "Sales overview",
        description: "Weekly numbers",
        parameters: [{ id: "p1", name: "Region", slug: "region", type: "text", multiple: true }],
        tabs: [tab, second],
        cards: [
          {
            ...card(world.ids.ordersQuestion, 0, tab.id),
            overrides: { title: "Orders", visualization: { type: "line", settings: {} } },
            wiring: [
              { parameterId: "p1", target: { type: "column", stage: 0, column: col("region") } },
            ],
          } as CardInput,
          {
            id: newId(),
            tabId: second.id,
            kind: "heading",
            text: "Details",
            x: 0,
            y: 0,
            w: 24,
            h: 1,
          },
          {
            id: newId(),
            tabId: second.id,
            kind: "link",
            url: "https://example.com/report",
            title: "Source",
            x: 0,
            y: 1,
            w: 6,
            h: 1,
          },
        ],
      },
    });
    expect(saved).toMatchObject({ revision: 2, name: "Sales overview", tabs: [tab, second] });
    expect(saved.cards.map((entry) => entry.kind).sort()).toEqual(["heading", "link", "question"]);
    const read = await world.viewer.ok(dashboardRoutes.get, { params: { id: created.id } });
    const question = read.cards.find((entry) => entry.kind === "question");
    expect(question).toMatchObject({
      tabId: tab.id,
      question: { available: true, name: "Orders by region", ownedByDashboard: false },
      overrides: { title: "Orders" },
      wiring: [{ parameterId: "p1" }],
    });
    await world.analyst.fails(
      dashboardRoutes.save,
      {
        params: { id: created.id },
        body: { revision: 1, name: "Late", description: null, parameters: [], tabs: [], cards: [] },
      },
      "conflict",
    );
  });

  it("refuses documents that do not hold together", async () => {
    const created = await world.analyst.ok(dashboardRoutes.create, {
      body: { name: "Checks", collectionId: world.ids.shared },
    });
    const save = (body: Partial<Parameters<typeof makeDocument>[0]>) =>
      world.analyst.call(dashboardRoutes.save, {
        params: { id: created.id },
        body: makeDocument(body),
      });
    const code = async (body: Partial<Parameters<typeof makeDocument>[0]>) =>
      ((await save(body)).body as { error?: { code: string } }).error?.code;
    expect(await code({ cards: [{ ...card(world.ids.ordersQuestion), x: 20, w: 6 }] })).toBe(
      "invalid-request",
    );
    expect(await code({ cards: [{ ...card(world.ids.ordersQuestion), tabId: newId() }] })).toBe(
      "invalid-request",
    );
    expect(
      await code({
        cards: [
          {
            ...card(world.ids.ordersQuestion),
            wiring: [{ parameterId: "missing", target: { type: "tag", name: "x" } }],
          } as CardInput,
        ],
      }),
    ).toBe("invalid-request");
    expect(
      await code({
        cards: [
          {
            id: newId(),
            tabId: null,
            kind: "link",
            url: "javascript:alert(1)",
            x: 0,
            y: 0,
            w: 2,
            h: 1,
          },
        ],
      }),
    ).toBe("invalid-request");
    // A card id another dashboard holds: the write finds it is not this dashboard's.
    const other = await world.admin.ok(dashboardRoutes.get, {
      params: { id: world.ids.dashboard },
    });
    expect(
      await code({ cards: [{ ...card(world.ids.ordersQuestion), id: other.cards[0]!.id }] }),
    ).toBe("conflict");
    expect(
      (await world.admin.ok(dashboardRoutes.get, { params: { id: world.ids.dashboard } })).cards,
    ).toEqual(other.cards);
    // A question the saver may not see: one in someone else's personal collection.
    const private_ = await world.admin.ok(questionRoutes.create, {
      body: { name: "Private", collectionId: world.ids.viewerPersonal, query: world.orders() },
    });
    expect(await code({ cards: [card(private_.id)] })).toBe("forbidden");
  });

  it("keeps a card the saver may not see as it was, wherever they move it", async () => {
    const before = await world.admin.ok(dashboardRoutes.get, {
      params: { id: world.ids.dashboard },
    });
    // Editors may edit Shared, but their data access is Everyone's: not salaries, not native SQL.
    const editors = await world.admin.ok(groupRoutes.create, { body: { name: "Editors" } });
    const editor = await world.server.addUser(world.admin, {
      email: "editor@example.com",
      name: "Eddie Editor",
      groupIds: [editors.id],
    });
    const content = await world.admin.ok(permissionRoutes.content, {});
    await world.admin.ok(permissionRoutes.replaceContent, {
      body: {
        revision: content.revision,
        grants: [
          ...content.grants,
          { groupId: editors.id, collectionId: world.ids.shared, level: "edit" },
        ],
      },
    });
    const seen = await editor.ok(dashboardRoutes.get, { params: { id: world.ids.dashboard } });
    const hidden = seen.cards.filter(
      (entry) => entry.kind === "question" && !entry.question.available,
    );
    expect(hidden).toHaveLength(2);
    // The editor moves every card down a row and sends the placeholders back as they got them.
    const document = {
      revision: seen.revision,
      name: seen.name,
      description: seen.description,
      parameters: seen.parameters,
      tabs: seen.tabs,
      cards: seen.cards.map((entry) => {
        const layout = {
          id: entry.id,
          tabId: entry.tabId,
          x: entry.x,
          y: entry.y + 1,
          w: entry.w,
          h: entry.h,
        };
        if (entry.kind === "question")
          return {
            ...layout,
            kind: "question" as const,
            questionId: entry.questionId,
            overrides: entry.overrides,
            wiring: entry.wiring,
          };
        if (entry.kind === "link") return { ...layout, kind: "link" as const, url: entry.url };
        return { ...layout, kind: entry.kind, text: entry.text };
      }),
    };
    await editor.ok(dashboardRoutes.save, { params: { id: world.ids.dashboard }, body: document });
    const after = await world.admin.ok(dashboardRoutes.get, {
      params: { id: world.ids.dashboard },
    });
    for (const entry of after.cards) {
      const original = before.cards.find((candidate) => candidate.id === entry.id)!;
      expect(entry.y).toBe(original.y + 1);
      if (entry.kind === "question" && original.kind === "question") {
        expect(entry.overrides).toEqual(original.overrides);
        expect(entry.wiring).toEqual(original.wiring);
        expect(entry.questionId).toBe(original.questionId);
      }
    }
    // Pointing a placeholder at another question they cannot see is refused.
    const swapped = {
      ...document,
      revision: after.revision,
      cards: document.cards.map((entry) =>
        entry.kind === "question" && entry.questionId === world.ids.ordersQuestion
          ? { ...entry, questionId: world.ids.financeQuestion }
          : entry,
      ),
    };
    await editor.fails(
      dashboardRoutes.save,
      { params: { id: world.ids.dashboard }, body: swapped },
      "forbidden",
    );
  });

  it("owns questions made on it, changed only by its save, which trashes them when no card shows them", async () => {
    const board = await world.analyst.ok(dashboardRoutes.create, {
      body: { name: "Owned", collectionId: world.ids.shared },
    });
    // Made only by the dashboard's save; the question route points there.
    const refused = await world.analyst.fails(
      questionRoutes.create,
      { body: { name: "Only here", dashboardId: board.id, query: world.orders() } },
      "invalid-request",
    );
    expect(refused.message).toMatch(/made on the dashboard/);
    const own = await addOwnedQuestion(world.analyst, board.id, {
      name: "Only here",
      query: world.orders(),
    });
    const read = await world.analyst.ok(questionRoutes.get, { params: { id: own.id } });
    expect(read).toMatchObject({
      collectionId: null,
      dashboardId: board.id,
      revision: 1,
      actions: {
        rename: false,
        edit: false,
        move: false,
        trash: false,
        restore: false,
        delete: false,
      },
    });
    for (const [route, body] of [
      [questionRoutes.update, { revision: 1, name: "Renamed" }],
      [questionRoutes.move, { revision: 1, collectionId: world.ids.shared }],
      [questionRoutes.trash, { revision: 1 }],
    ] as const) {
      await world.analyst.fails(
        route as typeof questionRoutes.trash,
        { params: { id: own.id }, body: body as { revision: number } },
        "invalid-request",
      );
    }
    expect(own.dashboard.cards[0]).toMatchObject({
      question: { available: true, ownedByDashboard: true },
    });
    expect(own.dashboard.questions).toEqual([
      {
        id: own.id,
        name: "Only here",
        description: null,
        query: world.orders(),
        visualization: { type: "auto", settings: {} },
        revision: 1,
      },
    ]);
    // Another dashboard cannot show it.
    const other = await world.analyst.ok(dashboardRoutes.create, {
      body: { name: "Thief", collectionId: world.ids.shared },
    });
    await world.analyst.fails(
      dashboardRoutes.save,
      { params: { id: other.id }, body: makeDocument({ revision: 1, cards: [card(own.id)] }) },
      "invalid-request",
    );
    // Its access follows the dashboard's collection.
    await world.viewer.ok(questionRoutes.get, { params: { id: own.id } });
    await world.analyst.ok(dashboardRoutes.save, {
      params: { id: board.id },
      body: { ...documentOf(own.dashboard), cards: [], questions: [] },
    });
    expect((await world.analyst.ok(questionRoutes.get, { params: { id: own.id } })).archived).toBe(
      true,
    );
    // Moving the dashboard moves the question's access with it.
    await world.admin.ok(dashboardRoutes.move, {
      params: { id: board.id },
      body: { revision: await rev("dashboard", board.id), collectionId: world.ids.finance },
    });
    await world.viewer.fails(questionRoutes.get, { params: { id: own.id } }, "not-found");
  });

  it("goes to the trash and comes back", async () => {
    const board = await world.analyst.ok(dashboardRoutes.create, {
      body: { name: "Temporary", collectionId: world.ids.shared },
    });
    await world.analyst.ok(dashboardRoutes.trash, {
      params: { id: board.id },
      body: { revision: await rev("dashboard", board.id) },
    });
    await world.analyst.fails(
      dashboardRoutes.save,
      { params: { id: board.id }, body: makeDocument({ revision: 1 }) },
      "conflict",
    );
    const restored = await world.analyst.ok(dashboardRoutes.restore, {
      params: { id: board.id },
      body: { revision: await rev("dashboard", board.id) },
    });
    expect(restored.archived).toBe(false);
  });
});

describe("search and recent items", () => {
  it("finds names and descriptions among what the person may see", async () => {
    const found = await world.viewer.ok(searchRoutes.search, { query: { q: "orders" } });
    const names = found.items.map((item) => item.name);
    expect(names).toContain("Orders by region");
    expect(names).not.toContain("Revenue");
    expect(names).not.toContain("Salaries");
    const analyst = await world.analyst.ok(searchRoutes.search, { query: { q: "REVENUE" } });
    expect(analyst.items.map((item) => item.name)).toEqual(["Revenue"]);
    const typed = await world.analyst.ok(searchRoutes.search, {
      query: { q: "a", type: "dashboard", limit: 2 },
    });
    expect(typed.items.every((item) => item.type === "dashboard")).toBe(true);
    expect(typed.items.length).toBeLessThanOrEqual(2);
  });

  it("lists what the person may see, the most recently changed first, when given no words", async () => {
    world.server.clock.advance(1000);
    const newest = await world.analyst.ok(questionRoutes.create, {
      body: { name: "Newest of all", collectionId: world.ids.shared, query: world.orders() },
    });
    const listed = await world.analyst.ok(searchRoutes.search, { query: { type: "question" } });
    expect(listed.items[0]?.id).toBe(newest.id);
    expect(listed.items.every((item) => item.type === "question")).toBe(true);
    const changed = listed.items.map((item) => item.updatedAt);
    expect(changed).toEqual([...changed].sort().reverse());
    // The same limits of sight as a search with words.
    const viewer = await world.viewer.ok(searchRoutes.search, { query: {} });
    const names = viewer.items.map((item) => item.name);
    expect(names).toContain("Orders by region");
    expect(names).not.toContain("Revenue");
    expect(names).not.toContain("Salaries");
  });

  it("treats wildcards in the words literally", async () => {
    await world.analyst.ok(questionRoutes.create, {
      body: { name: "Margin 100%", collectionId: world.ids.shared, query: world.orders() },
    });
    expect(
      (await world.analyst.ok(searchRoutes.search, { query: { q: "100%" } })).items.map(
        (item) => item.name,
      ),
    ).toEqual(["Margin 100%"]);
    expect(
      (await world.analyst.ok(searchRoutes.search, { query: { q: "%" } })).items.map(
        (item) => item.name,
      ),
    ).toEqual(["Margin 100%"]);
    expect((await world.analyst.ok(searchRoutes.search, { query: { q: "_" } })).items).toEqual([]);
  });

  it("lists recently opened items, newest first, while they stay visible", async () => {
    world.server.clock.advance(1000);
    await world.viewer.ok(questionRoutes.get, { params: { id: world.ids.viaQuestion } });
    world.server.clock.advance(1000);
    await world.viewer.ok(dashboardRoutes.get, { params: { id: world.ids.dashboard } });
    const recents = await world.viewer.ok(searchRoutes.recents, {});
    expect(recents.items.slice(0, 2).map((item) => item.id)).toEqual([
      world.ids.dashboard,
      world.ids.viaQuestion,
    ]);
    const questions = await world.viewer.ok(searchRoutes.recents, { query: { type: "question" } });
    expect(questions.items[0]?.id).toBe(world.ids.viaQuestion);
    expect(questions.items.every((item) => item.type === "question")).toBe(true);
  });
});

describe("settings and audit", () => {
  it("lets administrators change instance settings", async () => {
    const held = world.server.services.pipeline.limits;
    const limits = {
      downloadRows: held.downloadMaxRows,
      downloadBytes: held.downloadMaxBytes,
      downloadRowBytes: held.downloadMaxRowBytes,
      downloadMs: held.downloadTimeoutMs,
      combineValues: held.combineValues,
    };
    expect(await world.viewer.ok(settingsRoutes.get, {})).toEqual({
      siteName: "Novi",
      reportTimeZone: "UTC",
      weekStart: 1,
      runsKeptDays: 90,
      auditKeptDays: 730,
      trashKeptDays: null,
      largeTablePeriod: { amount: 30, unit: "day" },
      baseMap: null,
      revision: 0,
      limits,
    });
    await world.viewer.fails(
      settingsRoutes.update,
      { body: { revision: 0, siteName: "Mine" } },
      "forbidden",
    );
    await world.admin.fails(
      settingsRoutes.update,
      { body: { revision: 0, reportTimeZone: "Mars/Olympus" } },
      "invalid-request",
    );
    expect(
      await world.admin.ok(settingsRoutes.update, {
        body: { revision: 0, siteName: "Acme BI", weekStart: 0 },
      }),
    ).toEqual({
      siteName: "Acme BI",
      reportTimeZone: "UTC",
      weekStart: 0,
      runsKeptDays: 90,
      auditKeptDays: 730,
      trashKeptDays: null,
      largeTableRows: 10_000_000,
      largeTablePeriod: { amount: 30, unit: "day" },
      baseMap: null,
      revision: 1,
      limits,
    });
  });

  it("says its release to administrators alone", async () => {
    const { version } = JSON.parse(
      await readFile(new URL("../package.json", import.meta.url), "utf8"),
    ) as { version: string };
    expect(await world.admin.ok(settingsRoutes.release, {})).toEqual({ release: version });
    await world.viewer.fails(settingsRoutes.release, {}, "forbidden");
    expect((await world.server.client().call(settingsRoutes.release, {})).status).toBe(401);
  });

  it("says the limits the server holds downloads and combined questions to", async () => {
    const server = await createTestServer({
      runLimits: {
        downloadMaxRows: 2500,
        downloadMaxBytes: 5_000_000,
        downloadMaxRowBytes: 70_000,
        downloadTimeoutMs: 90_000,
        combineValues: 4000,
      },
    });
    try {
      const admin = await server.setupAdmin();
      expect((await admin.ok(settingsRoutes.get, {})).limits).toEqual({
        downloadRows: 2500,
        downloadBytes: 5_000_000,
        downloadRowBytes: 70_000,
        downloadMs: 90_000,
        combineValues: 4000,
      });
    } finally {
      await server.stop();
    }
  });

  it("refuses a settings change over one its author did not read, and keeps the other", async () => {
    const read = await world.admin.ok(settingsRoutes.get, {});
    // Another administrator changes the time zone first.
    await world.admin.ok(settingsRoutes.update, {
      body: { revision: read.revision, reportTimeZone: "Europe/Podgorica" },
    });
    await world.admin.fails(
      settingsRoutes.update,
      { body: { revision: read.revision, siteName: "Late BI" } },
      "conflict",
    );
    const now = await world.admin.ok(settingsRoutes.administer, {});
    expect(now).toMatchObject({
      siteName: read.siteName,
      reportTimeZone: "Europe/Podgorica",
      revision: read.revision + 1,
    });
    // Only what is sent changes.
    expect(
      await world.admin.ok(settingsRoutes.update, {
        body: { revision: now.revision, siteName: "Late BI" },
      }),
    ).toEqual({ ...now, siteName: "Late BI", revision: now.revision + 1 });
  });

  it("records every change with who made it", async () => {
    const events = await world.server.services.db.select().from(auditEvents);
    const actions = new Set(events.map((event) => event.action));
    for (const action of [
      "datasource.create",
      "permissions.replace-data",
      "permissions.replace-content",
      "collection.create",
      "collection.move",
      "collection.trash",
      "collection.restore",
      "question.create",
      "question.update",
      "question.move",
      "question.trash",
      "question.restore",
      "dashboard.create",
      "dashboard.update",
      "dashboard.move",
      "dashboard.trash",
      "dashboard.restore",
      "settings.update",
    ]) {
      expect(actions, action).toContain(action);
    }
    expect(
      events.every((event) => (event.actorType === "user" ? event.actorId !== null : true)),
    ).toBe(true);
    expect((await world.admin.ok(datasourceRoutes.list, {})).datasources).toHaveLength(1);
  });
});

/** A dashboard document with defaults for what a test leaves out. */
function makeDocument(parts: { revision?: number; name?: string; cards?: CardInput[] }) {
  return {
    revision: parts.revision ?? 1,
    name: parts.name ?? "Checks",
    description: null,
    parameters: [],
    tabs: [],
    cards: parts.cards ?? [],
  };
}

describe("a filter removed by someone who cannot see every card wired to it", () => {
  let world: World;
  beforeAll(async () => {
    world = await buildWorld();
  });
  afterAll(() => world.server.stop());

  it("is refused whole, and the card they cannot see keeps every wire", async () => {
    // Editors may edit Shared, but read data as Everyone does: not salaries.
    const editors = await world.admin.ok(groupRoutes.create, { body: { name: "Editors" } });
    const editor = await world.server.addUser(world.admin, {
      email: "editor@example.com",
      name: "Eddie Editor",
      groupIds: [editors.id],
    });
    const content = await world.admin.ok(permissionRoutes.content, {});
    await world.admin.ok(permissionRoutes.replaceContent, {
      body: {
        revision: content.revision,
        grants: [
          ...content.grants,
          { groupId: editors.id, collectionId: world.ids.shared, level: "edit" },
        ],
      },
    });
    // The salaries card is wired to both filters.
    const before = await world.admin.ok(dashboardRoutes.get, {
      params: { id: world.ids.dashboard },
    });
    const salaries = before.cards.find(
      (card) => card.kind === "question" && card.questionId === world.ids.salariesQuestion,
    );
    if (salaries?.kind !== "question") throw new Error("No salaries card.");
    const amountWire = salaries.wiring[0];
    const gradeWire = {
      parameterId: "grade",
      target: { type: "column" as const, stage: 0, column: col("id") },
    };
    const wired = await world.admin.ok(dashboardRoutes.save, {
      params: { id: world.ids.dashboard },
      body: {
        ...documentOf(before),
        parameters: [
          ...before.parameters,
          { id: "grade", name: "Grade", slug: "grade", type: "number" },
        ],
        cards: documentOf(before).cards.map((card) =>
          card.id === salaries.id && card.kind === "question"
            ? { ...card, wiring: [...(card.wiring ?? []), gradeWire] }
            : card,
        ),
      },
    });

    const seen = await editor.ok(dashboardRoutes.get, { params: { id: world.ids.dashboard } });
    expect(seen.cards.find((card) => card.id === salaries.id)).toMatchObject({
      question: { available: false },
    });
    const document = documentOf(seen);
    const refused = await editor.fails(
      dashboardRoutes.save,
      {
        params: { id: world.ids.dashboard },
        body: {
          ...document,
          parameters: document.parameters.filter((parameter) => parameter.id !== "amount"),
          cards: document.cards.map((card) =>
            card.kind === "question"
              ? {
                  ...card,
                  wiring: (card.wiring ?? []).filter((wire) => wire.parameterId !== "amount"),
                }
              : card,
          ),
        },
      },
      "forbidden",
    );
    // The filter may apply to the card they cannot see: whether it does is not theirs to learn.
    expect(refused).toMatchObject({
      message:
        "This dashboard has cards you do not have access to, and this filter may apply to them. Ask someone who can see every card to change or remove it; you can add a filter of your own.",
      details: { parameterId: "amount" },
    });
    expect(wired.revision).toBe(seen.revision);

    const after = await world.admin.ok(dashboardRoutes.get, {
      params: { id: world.ids.dashboard },
    });
    expect(after.revision).toBe(wired.revision);
    expect(after.parameters).toEqual(wired.parameters);
    expect(after.cards.find((card) => card.id === salaries.id)).toMatchObject({
      wiring: [amountWire, gradeWire],
    });
    expect(amountWire?.parameterId).toBe("amount");
    // What is stored reads back as a document the dashboard's own save accepts.
    await world.admin.ok(dashboardRoutes.save, {
      params: { id: world.ids.dashboard },
      body: documentOf(after),
    });
  });
});
