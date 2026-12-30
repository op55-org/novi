import {
  collectionRoutes,
  dashboardRoutes,
  EVERYONE_GROUP_ID,
  HOME_DASHBOARDS,
  metadataRoutes,
  newId,
  permissionRoutes,
  questionRoutes,
  ROOT_COLLECTION_ID,
  searchRoutes,
  trashRoutes,
} from "@novi/core";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { dashboards, recentViews } from "../src/db/schema.ts";
import {
  type Counted,
  type CountedDatabase,
  openCountedDatabase,
} from "./support/counted-database.ts";
import type { TestClient } from "./support/server.ts";
import { buildWorld, type World } from "./support/world.ts";

/**
 * What Home shows each person, and where things are as lists say it: the
 * place that comes with each, which tells equal names apart.
 */

let counted: CountedDatabase;
let world: World;
beforeAll(async () => {
  counted = await openCountedDatabase();
  world = await buildWorld({ database: counted.database });
});
afterAll(async () => {
  await world?.server.stop();
});

const home = (client: TestClient) => client.ok(searchRoutes.home, {});
const names = (items: readonly { name: string }[]) => items.map((item) => item.name);
const later = () => world.server.clock.advance(1000);
const personal = async (client: TestClient) => (await client.me()).user.personalCollectionId;

/** Makes a dashboard a moment after whatever came before it. */
async function dashboard(client: TestClient, name: string, collectionId: string): Promise<string> {
  later();
  return (await client.ok(dashboardRoutes.create, { body: { name, collectionId } })).id;
}

async function question(client: TestClient, name: string, collectionId: string): Promise<string> {
  later();
  return (
    await client.ok(questionRoutes.create, { body: { name, collectionId, query: world.orders() } })
  ).id;
}

const open = async (client: TestClient, kind: "dashboard" | "question", id: string) => {
  later();
  const routes = kind === "dashboard" ? dashboardRoutes : questionRoutes;
  await client.ok(routes.get, { params: { id } });
};

describe("Home", () => {
  it("shows someone new the shared dashboards and questions they may see, last changed first", async () => {
    await dashboard(world.analyst, "Orders this week", world.ids.shared);
    await dashboard(world.admin, "Budget", world.ids.finance);
    await dashboard(world.analyst, "My sketch", await personal(world.analyst));
    await dashboard(world.viewer, "Vic's own", await personal(world.viewer));
    const trashed = await dashboard(world.analyst, "Thrown away", world.ids.shared);
    await world.analyst.ok(dashboardRoutes.trash, {
      params: { id: trashed },
      body: { revision: 1 },
    });
    await question(world.analyst, "My own question", await personal(world.analyst));

    const viewer = await home(world.viewer);
    expect(names(viewer.dashboards)).toEqual(["Orders this week", "Overview"]);
    expect(viewer.moreDashboards).toBe(false);
    expect(viewer.opened).toEqual([]);
    // Neither what is in Finance, nor what reads salaries.
    expect(names(viewer.changed)).not.toContain("Revenue");
    expect(names(viewer.changed)).not.toContain("Salaries");
    expect(names(viewer.changed)).toContain("Orders by region");
    const changed = viewer.changed.map((item) => item.updatedAt);
    expect(changed).toEqual([...changed].sort().reverse());
    expect(viewer.changed.every((item) => item.type === "question")).toBe(true);

    // An analyst sees Finance too; neither sees what is in someone's own items.
    expect(names((await home(world.analyst)).dashboards)).toEqual([
      "Budget",
      "Orders this week",
      "Overview",
    ]);
    expect(names((await home(world.analyst)).changed)).not.toContain("My own question");
  });

  it("puts what the person opened first, and lists nothing twice", async () => {
    await open(world.viewer, "dashboard", world.ids.dashboard);
    let viewer = await home(world.viewer);
    expect(names(viewer.dashboards)).toEqual(["Overview", "Orders this week"]);
    // Only what is above was opened, so what changed stays to look at.
    expect(viewer.opened).toEqual([]);
    expect(viewer.changed.length).toBeGreaterThan(0);

    const own = await dashboard(world.viewer, "Vic's plan", await personal(world.viewer));
    await open(world.viewer, "dashboard", own);
    await world.viewer.ok(collectionRoutes.get, { params: { id: world.ids.shared } });
    await open(world.viewer, "question", world.ids.ordersQuestion);
    viewer = await home(world.viewer);
    expect(names(viewer.opened)).toEqual(["Orders by region", "Vic's plan"]);
    expect(viewer.opened[0]?.openedAt).toBe(world.server.clock.now().toISOString());
    expect(viewer.changed).toEqual([]);
    // What one person opens is not another's.
    expect((await home(world.seller)).opened).toEqual([]);
  });

  it("leaves out what the person opened and may no longer see", async () => {
    const { ids, admin, viewer } = world;
    const box = await admin.ok(collectionRoutes.create, {
      body: { name: "Closing", parentId: ROOT_COLLECTION_ID },
    });
    const board = await dashboard(admin, "Closing soon", box.id);
    const asked = await question(admin, "Closing question", box.id);
    await open(viewer, "dashboard", board);
    await open(viewer, "question", asked);
    const before = await home(viewer);
    expect(names(before.dashboards)[0]).toBe("Closing soon");
    expect(names(before.opened)[0]).toBe("Closing question");

    const content = await admin.ok(permissionRoutes.content, {});
    await admin.ok(permissionRoutes.replaceContent, {
      body: {
        revision: content.revision,
        grants: [
          ...content.grants,
          { groupId: EVERYONE_GROUP_ID, collectionId: box.id, level: "none" },
        ],
      },
    });
    const after = JSON.stringify(await home(viewer));
    expect(after).not.toContain("Closing");
    expect(after).toContain(ids.dashboard);
  });

  it("lists eight dashboards and says that there are more, in as many statements as for few", async () => {
    const few = await counted.measure(() => home(world.seller));
    expect(few.value.moreDashboards).toBe(false);
    for (let n = 0; n < HOME_DASHBOARDS + 4; n++) {
      await dashboard(world.analyst, `Board ${n}`, world.ids.shared);
    }
    const many = await counted.measure(() => home(world.seller));
    expect(many.value.dashboards).toHaveLength(HOME_DASHBOARDS);
    expect(many.value.dashboards[0]?.name).toBe(`Board ${HOME_DASHBOARDS + 3}`);
    expect(many.value.moreDashboards).toBe(true);
    expect(many.statements).toBe(few.statements);
  });
});

describe("a long past of openings", () => {
  /** Notes that the person opened each dashboard, all at one instant. */
  const openedAt = (userId: string, ids: readonly string[], viewedAt: Date) =>
    world.server.services.db
      .insert(recentViews)
      .values(
        ids.map((entityId) => ({ userId, entityType: "dashboard" as const, entityId, viewedAt })),
      );

  it("reaches back past whatever is gone since, however much was opened at one time", async () => {
    const { admin, seller, ids } = world;
    const mine = await personal(seller);
    const userId = (await seller.me()).user.id;
    const kept: string[] = [];
    const gone: string[] = [];
    for (let n = 0; n < 60; n++) {
      if (n % 12 === 0) kept.push(await dashboard(seller, `Kept ${n}`, mine));
      else gone.push(await dashboard(admin, `Gone ${n}`, ids.salesTeam));
    }
    later();
    await openedAt(userId, [...kept, ...gone], world.server.clock.now());
    const { revision } = await admin.ok(collectionRoutes.get, { params: { id: ids.salesTeam } });
    await admin.ok(collectionRoutes.trash, { params: { id: ids.salesTeam }, body: { revision } });

    const opened = (await home(seller)).opened.map((item) => item.id);
    expect([...opened].sort()).toEqual([...kept].sort());
    const picked = await seller.ok(searchRoutes.recents, { query: { type: "dashboard" } });
    expect(picked.items.map((item) => item.id).sort()).toEqual([...kept].sort());
  });

  it("is read no further once a list without a next part is full", async () => {
    const { viewer, ids } = world;
    const [template] = await world.server.services.db
      .select()
      .from(dashboards)
      .where(eq(dashboards.id, ids.dashboard));
    if (!template) throw new Error("Nothing to copy.");
    // Twenty to see, the last opened, and more than one part of what is in the trash after them.
    const collectionId = await personal(viewer);
    const now = world.server.clock.now();
    const many = Array.from({ length: 300 }, (_, n) => ({
      ...template,
      id: newId(),
      collectionId,
      name: `Own ${n}`,
      archivedAt: n < 20 ? null : now,
    }));
    await world.server.services.db.insert(dashboards).values(many);
    later();
    const userId = (await viewer.me()).user.id;
    const at = (from: number, to: number) => many.slice(from, to).map((row) => row.id);
    await openedAt(userId, at(20, 300), world.server.clock.now());
    later();
    await openedAt(userId, at(0, 20), world.server.clock.now());

    // Its own reading, not the lists that join or leave out what was opened.
    const partsOf = (work: Counted) =>
      work.queries.filter(({ text }) => /^select "entity_type"/.test(text)).length;
    const shown = await counted.measure(() => home(viewer));
    expect(shown.value.opened).toHaveLength(10);
    expect(partsOf(shown)).toBe(1);
    const picked = await counted.measure(() =>
      viewer.ok(searchRoutes.recents, { query: { type: "dashboard" } }),
    );
    expect(picked.value.items).toHaveLength(20);
    expect(partsOf(picked)).toBe(1);
  });

  it("is joined to the dashboards once, not looked up for each", async () => {
    const { analyst, ids } = world;
    const [template] = await world.server.services.db
      .select()
      .from(dashboards)
      .where(eq(dashboards.id, ids.dashboard));
    if (!template) throw new Error("Nothing to copy.");
    const many = Array.from({ length: 400 }, (_, n) => ({
      ...template,
      id: newId(),
      name: `Of many ${n}`,
    }));
    await world.server.services.db.insert(dashboards).values(many);
    later();
    const each = many.map((row) => row.id);
    await openedAt((await analyst.me()).user.id, each, world.server.clock.now());
    await counted.client.exec("analyze recent_views; analyze dashboards; analyze collections");

    const read = await counted.measure(() => home(analyst));
    const list = read.queries.find(({ text }) => /inner join "recent_views"/.test(text));
    if (!list) throw new Error("The dashboards opened were not read.");
    expect(await counted.lookUps(list, "recent_views")).toBe(1);
  });
});

describe("where a thing is", () => {
  it("comes with it by name, whatever list it is in", async () => {
    const { admin, analyst, viewer, ids } = world;
    const mine = await personal(analyst);
    const inOwn = await question(analyst, "Margin", mine);
    await question(analyst, "Margin", ids.shared);
    const found = await analyst.ok(searchRoutes.search, { query: { q: "margin" } });
    expect(found.items.map((item) => item.place)).toEqual([
      { type: "collection", id: ids.shared, name: "Shared" },
      { type: "collection", id: mine, name: "Ana Analyst's personal collection" },
    ]);

    const data = await analyst.ok(metadataRoutes.questions, {
      params: { id: ids.source },
      query: { q: "margin" },
    });
    expect(data.questions.map((each) => each.place.name).sort()).toEqual([
      "Ana Analyst's personal collection",
      "Shared",
    ]);

    // An administrator who opened a colleague's own question sees whose it is.
    await open(admin, "question", inOwn);
    expect((await home(admin)).opened[0]?.place).toEqual({
      type: "collection",
      id: mine,
      name: "Ana Analyst's personal collection",
    });

    const board = await dashboard(analyst, "Old board", ids.shared);
    await analyst.ok(dashboardRoutes.trash, { params: { id: board }, body: { revision: 1 } });
    const trash = await analyst.ok(trashRoutes.list, {});
    expect(trash.items.find((item) => item.id === board)?.place?.name).toBe("Shared");

    // The root is at the top, in nothing.
    const [root] = (await viewer.ok(searchRoutes.search, { query: { q: "our analytics" } })).items;
    expect(root).toMatchObject({ id: ROOT_COLLECTION_ID, place: null });
  });

  it("is not named to someone who may not see it", async () => {
    const { admin, viewer, ids } = world;
    const inside = await admin.ok(collectionRoutes.create, {
      body: { name: "Published figures", parentId: ids.finance },
    });
    const content = await admin.ok(permissionRoutes.content, {});
    await admin.ok(permissionRoutes.replaceContent, {
      body: {
        revision: content.revision,
        grants: [
          ...content.grants,
          { groupId: EVERYONE_GROUP_ID, collectionId: inside.id, level: "view" },
        ],
      },
    });
    const placeFor = async (client: TestClient) =>
      (await client.ok(searchRoutes.search, { query: { q: "published figures" } })).items[0]?.place;
    expect(await placeFor(viewer)).toEqual({ type: "collection", id: ids.finance, name: null });
    expect(await placeFor(admin)).toEqual({ type: "collection", id: ids.finance, name: "Finance" });
  });
});

describe("a search among equal matches", () => {
  it("gives dashboards before questions and shared things before the person's own, part by part", async () => {
    const { analyst, ids } = world;
    const mine = await personal(analyst);
    await question(analyst, "Churn", mine);
    await question(analyst, "Churn", ids.shared);
    await dashboard(analyst, "Churn", mine);
    await dashboard(analyst, "Churn", ids.shared);
    // A name that only starts with the words comes after every one that is them.
    await dashboard(analyst, "Churn by month", ids.shared);
    const order: string[] = [];
    let cursor: string | undefined;
    do {
      const part = await analyst.ok(searchRoutes.search, {
        query: { q: "churn", limit: 2, ...(cursor ? { cursor } : {}) },
      });
      for (const { name, type, collectionId } of part.items)
        order.push(`${name}, ${type}, ${collectionId === mine ? "own" : "shared"}`);
      cursor = part.nextCursor ?? undefined;
    } while (cursor);
    expect(order).toEqual([
      "Churn, dashboard, shared",
      "Churn, dashboard, own",
      "Churn, question, shared",
      "Churn, question, own",
      "Churn by month, dashboard, shared",
    ]);
  });
});
