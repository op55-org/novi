import {
  collectionRoutes,
  EVERYONE_GROUP_ID,
  permissionRoutes,
  ROOT_COLLECTION_ID,
} from "@novi/core";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { MAX_COLLECTION_DEPTH } from "../src/content/collections.ts";
import { collections } from "../src/db/schema.ts";
import { openGatedDatabase } from "./support/gate.ts";
import {
  createTestServer,
  revisionOf,
  type TestClient,
  type TestServer,
  wholeTree,
} from "./support/server.ts";
import { buildWorld, type World } from "./support/world.ts";

/**
 * The shape of the collection tree: moves decided inside their own
 * transaction under one lock, a path that does not reach the top refused
 * to everyone, and a limit on how deep collections nest.
 */

describe("moves made at once", () => {
  it("cannot leave a cycle when two collections are moved into each other", async () => {
    const { database, gate } = await openGatedDatabase();
    const server = await createTestServer({ database });
    try {
      const admin = await server.setupAdmin();
      const rev = (kind: "collection", id: string) => revisionOf(server, kind, id);
      const a = await admin.ok(collectionRoutes.create, {
        body: { name: "A", parentId: ROOT_COLLECTION_ID },
      });
      const b = await admin.ok(collectionRoutes.create, {
        body: { name: "B", parentId: ROOT_COLLECTION_ID },
      });
      // A into B waits at its transaction while B into A runs whole.
      const held = gate.hold({ transaction: true });
      const first = admin.call(collectionRoutes.move, {
        params: { id: a.id },
        body: { revision: await rev("collection", a.id), parentId: b.id },
      });
      await held.reached;
      await admin.ok(collectionRoutes.move, {
        params: { id: b.id },
        body: { revision: await rev("collection", b.id), parentId: a.id },
      });
      held.release();
      const answer = await first;
      expect(answer.status).toBe(400);
      expect(answer.body).toMatchObject({ error: { code: "invalid-request" } });

      const rows = await server.services.db
        .select({ id: collections.id, parentId: collections.parentId })
        .from(collections);
      const parentOf = new Map(rows.map((row) => [row.id, row.parentId]));
      expect(parentOf.get(b.id)).toBe(a.id);
      expect(parentOf.get(a.id)).toBe(ROOT_COLLECTION_ID);
      const read = await admin.ok(collectionRoutes.get, { params: { id: b.id } });
      expect(read.path.map((step) => step.name)).toEqual(["Our analytics", "A"]);
    } finally {
      await server.stop();
    }
  });
});

describe("one collection of the tree", () => {
  it("is as its level lists it, and not there once in the trash", async () => {
    const world = await buildWorld();
    try {
      const { admin, viewer, ids } = world;
      const inside = await admin.ok(collectionRoutes.create, {
        body: { name: "Inside", parentId: ids.shared },
      });
      const node = (client: TestClient, id: string) =>
        client.ok(collectionRoutes.node, { params: { id } });
      for (const client of [admin, viewer]) {
        const { collections: level } = await client.ok(collectionRoutes.children, {
          params: { id: ROOT_COLLECTION_ID },
        });
        const listed = level.find((each) => each.id === ids.shared);
        expect(listed?.hasChildren).toBe(true);
        expect(await node(client, ids.shared)).toEqual(listed);
      }
      await admin.ok(collectionRoutes.trash, { params: { id: ids.shared }, body: { revision: 1 } });
      for (const id of [ids.shared, inside.id])
        await admin.fails(collectionRoutes.node, { params: { id } }, "not-found");
    } finally {
      await world.server.stop();
    }
  });
});

describe("a path that does not reach the top", () => {
  let world: World;
  let loopA: string;
  let loopB: string;
  let inside: string;

  beforeAll(async () => {
    world = await buildWorld();
    const a = await world.admin.ok(collectionRoutes.create, {
      body: { name: "Loop A", parentId: world.ids.shared },
    });
    const b = await world.admin.ok(collectionRoutes.create, {
      body: { name: "Loop B", parentId: a.id },
    });
    const c = await world.admin.ok(collectionRoutes.create, {
      body: { name: "Inside the loop", parentId: b.id },
    });
    loopA = a.id;
    loopB = b.id;
    inside = c.id;
    // A damaged tree no request can make: A's parent is B, whose parent is A.
    await world.server.services.db
      .update(collections)
      .set({ parentId: b.id })
      .where(eq(collections.id, a.id));
  });
  afterAll(() => world.server.stop());

  const cases: { who: keyof Pick<World, "admin" | "analyst" | "viewer">; what: string }[] = [
    { who: "admin", what: "loop" },
    { who: "analyst", what: "loop" },
    { who: "viewer", what: "loop" },
    { who: "admin", what: "inside" },
    { who: "analyst", what: "inside" },
    { who: "viewer", what: "inside" },
  ];

  it.each(cases)("is refused to $who reading $what", async ({ who, what }) => {
    const client: TestClient = world[who];
    const id = what === "loop" ? loopA : inside;
    await client.fails(collectionRoutes.get, { params: { id } }, "not-found");
    await client.fails(collectionRoutes.items, { params: { id } }, "not-found");
  });

  it.each(cases)("refuses $who changing $what", async ({ who, what }) => {
    const client: TestClient = world[who];
    const id = what === "loop" ? loopB : inside;
    await client.fails(
      collectionRoutes.create,
      { body: { name: "More", parentId: id } },
      "not-found",
    );
    const revision = await revisionOf(world.server, "collection", id);
    await client.fails(
      collectionRoutes.move,
      { params: { id }, body: { revision, parentId: world.ids.shared } },
      "not-found",
    );
    await client.fails(collectionRoutes.trash, { params: { id }, body: { revision } }, "not-found");
  });

  it("leaves the loop out of the tree", async () => {
    const ids = (await wholeTree(world.admin)).map((node) => node.id);
    expect(ids).not.toContain(loopA);
    expect(ids).not.toContain(inside);
    expect(ids).toContain(world.ids.shared);
  });
});

describe("how deep collections nest", () => {
  let server: TestServer;
  let admin: TestClient;

  const rev = (kind: "collection", id: string) => revisionOf(server, kind, id);

  beforeAll(async () => {
    server = await createTestServer();
    admin = await server.setupAdmin();
  });
  afterAll(() => server.stop());

  it("refuses a collection deeper than the limit, made or moved there", async () => {
    let parent = ROOT_COLLECTION_ID;
    const chain: string[] = [];
    for (let depth = 1; depth <= MAX_COLLECTION_DEPTH; depth++) {
      const made = await admin.ok(collectionRoutes.create, {
        body: { name: `Level ${depth}`, parentId: parent },
      });
      chain.push(made.id);
      parent = made.id;
    }
    const error = await admin.fails(
      collectionRoutes.create,
      { body: { name: "One too deep", parentId: parent } },
      "invalid-request",
    );
    expect(error.message).toContain(`${MAX_COLLECTION_DEPTH} levels`);

    // A collection with one inside it fits under the next to last level, not the last.
    const pair = await admin.ok(collectionRoutes.create, {
      body: { name: "Pair", parentId: ROOT_COLLECTION_ID },
    });
    await admin.ok(collectionRoutes.create, { body: { name: "Pair's child", parentId: pair.id } });
    await admin.fails(
      collectionRoutes.move,
      {
        params: { id: pair.id },
        body: { revision: await rev("collection", pair.id), parentId: chain.at(-2)! },
      },
      "invalid-request",
    );
    await admin.ok(collectionRoutes.move, {
      params: { id: pair.id },
      body: { revision: await rev("collection", pair.id), parentId: chain.at(-3)! },
    });
  });
});

describe("a path through a collection the person may not see", () => {
  let world: World;
  let open: string;

  beforeAll(async () => {
    world = await buildWorld();
    // Inside Finance, which only Analysts may see, a collection everyone may.
    const made = await world.admin.ok(collectionRoutes.create, {
      body: { name: "Open books", parentId: world.ids.finance },
    });
    open = made.id;
    const content = await world.admin.ok(permissionRoutes.content, {});
    await world.admin.ok(permissionRoutes.replaceContent, {
      body: {
        revision: content.revision,
        grants: [
          ...content.grants,
          { groupId: EVERYONE_GROUP_ID, collectionId: open, level: "view" },
        ],
      },
    });
  });
  afterAll(() => world.server.stop());

  const cases: { who: "admin" | "analyst" | "viewer"; path: (string | null)[] }[] = [
    { who: "admin", path: ["Our analytics", "Finance"] },
    { who: "analyst", path: ["Our analytics", "Finance"] },
    { who: "viewer", path: ["Our analytics", null] },
  ];

  it.each(cases)("names to $who only what they may see", async ({ who, path }) => {
    const read = await world[who].ok(collectionRoutes.get, { params: { id: open } });
    expect(read.path.map((step) => step.name)).toEqual(path);
    expect(read.path[1]?.id).toBe(world.ids.finance);
    expect(JSON.stringify(read).includes("Finance")).toBe(who !== "viewer");
  });
});

describe("whether a collection holds one", () => {
  let world: World;
  let holder: string;
  let inner: string;

  beforeAll(async () => {
    world = await buildWorld();
    holder = (
      await world.admin.ok(collectionRoutes.create, {
        body: { name: "Holder", parentId: world.ids.shared },
      })
    ).id;
    // Its only collection, which Analysts may see and nobody else.
    inner = (
      await world.admin.ok(collectionRoutes.create, { body: { name: "Inner", parentId: holder } })
    ).id;
    const content = await world.admin.ok(permissionRoutes.content, {});
    await world.admin.ok(permissionRoutes.replaceContent, {
      body: {
        revision: content.revision,
        grants: [
          ...content.grants,
          { groupId: EVERYONE_GROUP_ID, collectionId: inner, level: "none" },
          { groupId: world.ids.analysts, collectionId: inner, level: "view" },
        ],
      },
    });
  });
  afterAll(() => world.server.stop());

  /** The holder as `who` finds it in the tree, under Shared. */
  async function holderAs(who: "admin" | "analyst" | "viewer") {
    const part = await world[who].ok(collectionRoutes.children, {
      params: { id: world.ids.shared },
      query: { limit: 100 },
    });
    return part.collections.find((node) => node.id === holder);
  }

  it.each([
    { who: "admin", holds: true },
    { who: "analyst", holds: true },
    { who: "viewer", holds: false },
  ] as const)("says $holds to $who, counting only what they may see", async ({ who, holds }) => {
    expect((await holderAs(who))?.hasChildren).toBe(holds);
    const children = await world[who].ok(collectionRoutes.children, {
      params: { id: holder },
      query: {},
    });
    expect(children.collections.length > 0).toBe(holds);
  });

  it("counts nothing in the trash", async () => {
    await world.admin.ok(collectionRoutes.trash, {
      params: { id: inner },
      body: { revision: await revisionOf(world.server, "collection", inner) },
    });
    expect((await holderAs("admin"))?.hasChildren).toBe(false);
    expect((await holderAs("analyst"))?.hasChildren).toBe(false);
  });
});
