import { collectionRoutes, newId, searchRoutes, trashRoutes } from "@novi/core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type CountedDatabase, openCountedDatabase } from "./support/counted-database.ts";
import { type CollectionRowInput, insertCollections as insertRows } from "./support/rows.ts";
import { revisionOf } from "./support/server.ts";
import { buildWorld, type World } from "./support/world.ts";

/**
 * Seventy thousand collections, inserted directly: fifty thousand named
 * "Orders" in one person's personal collection (what anyone may make of
 * their own), and twenty thousand shared, under twenty collections in
 * Shared. The tree, a search, and a move answer at that size, and nobody's
 * personal collection is read for anyone else.
 */

/** Collections inserted as rows, their keys and paths made as the server makes them. */
function insertCollections(world: World, rows: CollectionRowInput[]) {
  return insertRows(world.server.services.db, rows, world.server.clock.now());
}

describe("seventy thousand collections", () => {
  let counted: CountedDatabase;
  let world: World;
  /** One of the twenty in Shared, holding a thousand. */
  let crowded: string;

  beforeAll(async () => {
    counted = await openCountedDatabase();
    world = await buildWorld({ database: counted.database });
    const buried = Array.from({ length: 50_000 }, () => ({
      id: newId(),
      parentId: world.ids.viewerPersonal,
      personalOwnerId: world.ids.viewer,
      name: "Orders",
    }));
    const tops = Array.from({ length: 20 }, (_, index) => ({
      id: newId(),
      parentId: world.ids.shared,
      personalOwnerId: null,
      name: `Region ${index + 1}`,
    }));
    const below = tops.flatMap((top) =>
      Array.from({ length: 1000 }, (_, index) => ({
        id: newId(),
        parentId: top.id,
        personalOwnerId: null,
        name: `Team ${index + 1}`,
      })),
    );
    await insertCollections(world, [...buried, ...tops, ...below]);
    crowded = tops[0]?.id ?? "";
    await counted.client.query("analyze");
  });
  afterAll(() => world.server.stop());

  it("answers the tree a level at a time, reading no one else's personal collection", async () => {
    const tops = await counted.measure(() => world.analyst.ok(collectionRoutes.tree, {}));
    expect(tops.value.collections.map((node) => node.name)).toEqual([
      "Our analytics",
      "Ana Analyst's personal collection",
    ]);
    expect(tops.value.collections[0]?.hasChildren).toBe(true);
    expect(tops.rows).toBeLessThan(100);

    const shared = await counted.measure(() =>
      world.analyst.ok(collectionRoutes.children, {
        params: { id: world.ids.shared },
        query: { limit: 50 },
      }),
    );
    expect(shared.value.collections.map((node) => node.name).slice(0, 3)).toEqual([
      "Region 1",
      "Region 2",
      "Region 3",
    ]);
    expect(shared.value.collections.every((node) => node.hasChildren)).toBe(true);
    expect(shared.rows).toBeLessThan(500);

    const crowd = await counted.measure(() =>
      world.analyst.ok(collectionRoutes.children, {
        params: { id: crowded },
        query: { limit: 100 },
      }),
    );
    expect(crowd.value.collections).toHaveLength(100);
    expect(crowd.value.collections.slice(0, 3).map((node) => node.name)).toEqual([
      "Team 1",
      "Team 2",
      "Team 3",
    ]);
    expect(crowd.value.nextCursor).not.toBeNull();
    expect(JSON.stringify(crowd.value).length).toBeLessThan(40_000);
    expect(crowd.rows).toBeLessThan(1000);

    // The owner reads their own, a part at a time.
    const own = await world.viewer.ok(collectionRoutes.children, {
      params: { id: world.ids.viewerPersonal },
      query: { limit: 100 },
    });
    expect(own.collections).toHaveLength(100);
    // Someone else may not.
    await world.analyst.fails(
      collectionRoutes.children,
      { params: { id: world.ids.viewerPersonal } },
      "not-found",
    );
  });

  it("finds what a search asks for first, however much someone put in their own collection", async () => {
    const found = await counted.measure(() =>
      world.analyst.ok(searchRoutes.search, { query: { q: "orders" } }),
    );
    expect(found.value.items.map((item) => item.name)).toEqual([
      "Orders by customer",
      "Orders by region",
    ]);
    expect(found.value.nextCursor).toBeNull();
    expect(found.byTable.collections?.rows ?? 0).toBeLessThan(100);
    // The trash, for an administrator too, reads no one else's personal collection.
    const trash = await counted.measure(() => world.admin.ok(trashRoutes.list, {}));
    expect(trash.value.nextCursor).toBeNull();
    expect(trash.rows).toBeLessThan(200);
  });

  it("moves a collection holding a thousand, and what it holds goes with it", async () => {
    const revision = await revisionOf(world.server, "collection", crowded);
    const moved = await counted.measure(() =>
      world.admin.ok(collectionRoutes.move, {
        params: { id: crowded },
        body: { revision, parentId: world.ids.finance },
      }),
    );
    expect(moved.value.parentId).toBe(world.ids.finance);
    // Work that grows with what it holds, not with every collection there is.
    expect(moved.rows).toBeLessThan(10_000);
    const children = await world.admin.ok(collectionRoutes.children, {
      params: { id: crowded },
      query: { limit: 1 },
    });
    expect(children.collections[0]?.name).toBe("Team 1");
  });
});
