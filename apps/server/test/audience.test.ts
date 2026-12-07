import {
  type CollectionAudience,
  collectionRoutes,
  EVERYONE_GROUP_ID,
  permissionRoutes,
  ROOT_COLLECTION_ID,
  searchRoutes,
} from "@novi/core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { contentGrants } from "../src/db/schema.ts";
import { createTestServer, makeGroup } from "./support/server.ts";
import { buildWorld, type World } from "./support/world.ts";

/**
 * Who can open what is in a collection: decided by the server from every
 * group's grants, and said wherever a collection is offered or shown (its
 * page, the tree, the picker's search).
 */

let world: World;

beforeAll(async () => {
  world = await buildWorld();
});
afterAll(() => world.server.stop());

const everyone: CollectionAudience = { kind: "everyone" };
const groups = (...names: string[]) => ({
  kind: "groups",
  groups: names.map((name) => ({ id: expect.any(String), name })),
  more: 0,
});

describe("who can open a collection", () => {
  it("says it for each collection as its grants decide, to whoever reads it", async () => {
    const cases: [string, string, unknown][] = [
      ["the root", ROOT_COLLECTION_ID, everyone],
      ["a collection that follows the root", world.ids.shared, everyone],
      ["one Everyone may not see but Analysts may", world.ids.finance, groups("Analysts")],
      // Analysts edit the root, which Sales team follows for them.
      ["one Sales and Analysts may see", world.ids.salesTeam, groups("Analysts", "Sales")],
      ["a personal collection", world.ids.viewerPersonal, { kind: "personal" }],
    ];
    for (const [what, id, audience] of cases) {
      const read = await world.admin.ok(collectionRoutes.get, { params: { id } });
      expect(read.audience, what).toEqual(audience);
    }
    // A member of Sales reads the same answer for the collection they may see.
    const seen = await world.seller.ok(collectionRoutes.get, {
      params: { id: world.ids.salesTeam },
    });
    expect(seen.audience).toEqual(groups("Analysts", "Sales"));
  });

  it("follows a sub-collection's own grant, and names at most three groups", async () => {
    const parent = await world.admin.ok(collectionRoutes.create, {
      body: { name: "Regional", parentId: world.ids.finance },
    });
    const names = ["Ops", "Legal", "Board", "Audit"];
    const made = await Promise.all(names.map((name) => makeGroup(world.admin, name)));
    const content = await world.admin.ok(permissionRoutes.content, {});
    await world.admin.ok(permissionRoutes.replaceContent, {
      body: {
        revision: content.revision,
        grants: [
          ...content.grants,
          ...made.map((groupId) => ({
            groupId,
            collectionId: parent.id,
            level: "view" as const,
          })),
        ],
      },
    });
    const read = await world.admin.ok(collectionRoutes.get, { params: { id: parent.id } });
    // Analysts follow Finance's grant; the four new groups have their own. By name, three named.
    expect(read.audience).toEqual({
      kind: "groups",
      groups: [
        { id: expect.any(String), name: "Analysts" },
        { id: expect.any(String), name: "Audit" },
        { id: expect.any(String), name: "Board" },
      ],
      more: 2,
    });
  });

  it("is in the tree a level at a time", async () => {
    const tops = await world.viewer.ok(collectionRoutes.tree, {});
    const byId = new Map(tops.collections.map((node) => [node.id, node.audience]));
    expect(byId.get(ROOT_COLLECTION_ID)).toEqual(everyone);
    expect(byId.get(world.ids.viewerPersonal)).toEqual({ kind: "personal" });
    const children = await world.analyst.ok(collectionRoutes.children, {
      params: { id: ROOT_COLLECTION_ID },
    });
    const finance = children.collections.find((node) => node.id === world.ids.finance);
    expect(finance?.audience).toEqual(groups("Analysts"));
  });
});

describe("searching collections", () => {
  it("finds those the person may see, each with where it is and who can open it", async () => {
    const found = await world.analyst.ok(searchRoutes.collections, { query: { q: "fin" } });
    expect(found.collections).toEqual([
      expect.objectContaining({
        id: world.ids.finance,
        name: "Finance",
        canEdit: false,
        audience: groups("Analysts"),
        path: [{ id: ROOT_COLLECTION_ID, name: "Our analytics" }],
      }),
    ]);
    // Someone who may not see Finance does not find it.
    const hidden = await world.viewer.ok(searchRoutes.collections, { query: { q: "fin" } });
    expect(hidden.collections).toEqual([]);
  });

  it("goes on a part at a time", async () => {
    for (let i = 0; i < 5; i++) {
      await world.admin.ok(collectionRoutes.create, {
        body: { name: `Paged ${i}`, parentId: world.ids.shared },
      });
    }
    const first = await world.admin.ok(searchRoutes.collections, {
      query: { q: "paged", limit: 3 },
    });
    expect(first.collections).toHaveLength(3);
    expect(first.nextCursor).not.toBeNull();
    const second = await world.admin.ok(searchRoutes.collections, {
      query: { q: "paged", limit: 3, cursor: first.nextCursor ?? "" },
    });
    expect([...first.collections, ...second.collections].map((each) => each.name)).toEqual([
      "Paged 0",
      "Paged 1",
      "Paged 2",
      "Paged 3",
      "Paged 4",
    ]);
    expect(second.collections[0]?.path.map((step) => step.name)).toEqual([
      "Our analytics",
      "Shared",
    ]);
  });
});

describe("a new installation", () => {
  it("lets everyone save in the root, as a grant an administrator sees and can narrow", async () => {
    const server = await createTestServer();
    try {
      const admin = await server.setupAdmin();
      const content = await admin.ok(permissionRoutes.content, {});
      expect(content.grants).toEqual([
        { groupId: EVERYONE_GROUP_ID, collectionId: ROOT_COLLECTION_ID, level: "edit" },
      ]);
      const person = await server.addUser(admin, { email: "casey@example.com", name: "Casey" });
      const root = await person.ok(collectionRoutes.get, { params: { id: ROOT_COLLECTION_ID } });
      expect(root.actions.edit).toBe(true);
      expect(root.audience).toEqual(everyone);
      const made = await person.ok(collectionRoutes.create, {
        body: { name: "Team", parentId: ROOT_COLLECTION_ID },
      });
      expect(made.audience).toEqual(everyone);

      await admin.ok(permissionRoutes.replaceContent, {
        body: {
          revision: content.revision,
          grants: [{ groupId: EVERYONE_GROUP_ID, collectionId: ROOT_COLLECTION_ID, level: "view" }],
        },
      });
      const narrowed = await person.ok(collectionRoutes.get, {
        params: { id: ROOT_COLLECTION_ID },
      });
      expect(narrowed.actions.edit).toBe(false);
    } finally {
      await server.stop();
    }
  });

  it("is the only place the grant is made: the migrations leave Everyone seeing the root", async () => {
    const server = await createTestServer();
    try {
      // Before setup, as an installation set up before has it.
      const grants = await server.services.db.select().from(contentGrants);
      expect(grants).toEqual([
        { groupId: EVERYONE_GROUP_ID, collectionId: ROOT_COLLECTION_ID, level: "view" },
      ]);
    } finally {
      await server.stop();
    }
  });
});
