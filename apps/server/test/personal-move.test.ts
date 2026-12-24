import {
  collectionRoutes,
  dashboardRoutes,
  datasourceRoutes,
  EVERYONE_GROUP_ID,
  newId,
  permissionRoutes,
  questionRoutes,
  searchRoutes,
  userRoutes,
} from "@novi/core";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { documentOf } from "./support/dashboards.ts";
import { makeGroup, revisionOf, type TestClient } from "./support/server.ts";
import { buildWorld, type World } from "./support/world.ts";

/**
 * Moving a collection, or putting it in the trash or taking it out, takes
 * away or hands over everything inside it: it needs edit on every
 * collection in it, at any depth. A collection that carries grants, or
 * holds one that does, does not go into a personal collection, which is
 * its owner's whatever the grants: its sharing is taken off first.
 */

describe("a collection that holds what its mover may not see", () => {
  let world: World;
  let eve: TestClient;
  let bob: TestClient;
  let editors: string;
  let financeTeam: { id: string };
  let boardOnly: { id: string };
  let plan: { id: string };
  let acme: { id: string };

  /** What each may open of what is inside "Board only". */
  const opens = async (client: TestClient) => ({
    collection: (await client.call(collectionRoutes.get, { params: { id: boardOnly.id } })).status,
    dashboard: (await client.call(dashboardRoutes.get, { params: { id: plan.id } })).status,
    question: (await client.call(questionRoutes.get, { params: { id: acme.id } })).status,
  });

  beforeAll(async () => {
    world = await buildWorld();
    editors = await makeGroup(world.admin, "Editors");
    const board = await makeGroup(world.admin, "Board");
    eve = await world.server.addUser(world.admin, {
      email: "eve@example.com",
      name: "Eve Editor",
      groupIds: [editors],
    });
    bob = await world.server.addUser(world.admin, {
      email: "bob@example.com",
      name: "Bob Board",
      groupIds: [board],
    });
    financeTeam = await world.admin.ok(collectionRoutes.create, {
      body: { name: "Finance team", parentId: world.ids.shared },
    });
    boardOnly = await world.admin.ok(collectionRoutes.create, {
      body: { name: "Board only", parentId: financeTeam.id },
    });
    plan = await world.admin.ok(dashboardRoutes.create, {
      body: { name: "Merger plan", collectionId: boardOnly.id },
    });
    await world.admin.ok(dashboardRoutes.save, {
      params: { id: plan.id },
      body: {
        ...documentOf(await world.admin.ok(dashboardRoutes.get, { params: { id: plan.id } })),
        cards: [
          {
            id: newId(),
            tabId: null,
            kind: "text",
            text: "Offer for Acme: 2bn",
            x: 0,
            y: 0,
            w: 6,
            h: 2,
          },
        ],
      },
    });
    acme = await world.admin.ok(questionRoutes.create, {
      body: { name: "Acme revenue", collectionId: boardOnly.id, query: world.orders() },
    });
    const content = await world.admin.ok(permissionRoutes.content, {});
    await world.admin.ok(permissionRoutes.replaceContent, {
      body: {
        revision: content.revision,
        grants: [
          ...content.grants,
          { groupId: editors, collectionId: world.ids.shared, level: "edit" },
          { groupId: editors, collectionId: boardOnly.id, level: "none" },
          { groupId: EVERYONE_GROUP_ID, collectionId: boardOnly.id, level: "none" },
          { groupId: board, collectionId: boardOnly.id, level: "view" },
        ],
      },
    });
  });
  afterAll(() => world.server.stop());

  it("is not moved into its mover's personal collection, nor put in the trash, and says so", async () => {
    const before = { eve: await opens(eve), bob: await opens(bob) };
    expect(before).toEqual({
      eve: { collection: 404, dashboard: 404, question: 404 },
      bob: { collection: 200, dashboard: 200, question: 200 },
    });
    const seen = await eve.ok(collectionRoutes.get, { params: { id: financeTeam.id } });
    // What the answer offers is what the routes allow.
    expect(seen.actions).toMatchObject({ rename: true, edit: true, move: false, trash: false });
    const personal = (await eve.me()).user.personalCollectionId;
    const moved = await eve.fails(
      collectionRoutes.move,
      { params: { id: financeTeam.id }, body: { revision: seen.revision, parentId: personal } },
      "forbidden",
    );
    expect(moved.message).toBe(
      "This collection holds collections you cannot change, so you cannot move it. Ask an administrator.",
    );
    expect(moved.message).not.toContain("Board");
    await eve.fails(
      collectionRoutes.move,
      {
        params: { id: financeTeam.id },
        body: { revision: seen.revision, parentId: world.ids.shared },
      },
      "forbidden",
    );
    await eve.fails(
      collectionRoutes.trash,
      { params: { id: financeTeam.id }, body: { revision: seen.revision } },
      "forbidden",
    );
    // Nothing changed hands.
    expect({ eve: await opens(eve), bob: await opens(bob) }).toEqual(before);
    // The listing says the same as the collection's own page.
    const listed = await eve.ok(collectionRoutes.items, { params: { id: world.ids.shared } });
    expect(listed.items.find((item) => item.id === financeTeam.id)?.actions).toMatchObject({
      move: false,
      trash: false,
    });
  });

  it("holds the same two levels down", async () => {
    const outer = await world.admin.ok(collectionRoutes.create, {
      body: { name: "Outer", parentId: world.ids.shared },
    });
    const middle = await world.admin.ok(collectionRoutes.create, {
      body: { name: "Middle", parentId: outer.id },
    });
    const deep = await world.admin.ok(collectionRoutes.create, {
      body: { name: "Deep", parentId: middle.id },
    });
    const content = await world.admin.ok(permissionRoutes.content, {});
    await world.admin.ok(permissionRoutes.replaceContent, {
      body: {
        revision: content.revision,
        grants: [...content.grants, { groupId: editors, collectionId: deep.id, level: "view" }],
      },
    });
    const seen = await eve.ok(collectionRoutes.get, { params: { id: outer.id } });
    expect(seen.actions).toMatchObject({ move: false, trash: false });
    await eve.fails(
      collectionRoutes.move,
      {
        params: { id: outer.id },
        body: { revision: seen.revision, parentId: (await eve.me()).user.personalCollectionId },
      },
      "forbidden",
    );
    // The middle one holds it too; a sibling that holds nothing of the kind moves.
    expect((await eve.ok(collectionRoutes.get, { params: { id: middle.id } })).actions.move).toBe(
      false,
    );
  });

  it("does not go into anyone's personal collection while it carries sharing, an administrator's either", async () => {
    const revision = await revisionOf(world.server, "collection", financeTeam.id);
    const refused = await world.admin.fails(
      collectionRoutes.move,
      {
        params: { id: financeTeam.id },
        body: { revision, parentId: (await world.admin.me()).user.personalCollectionId },
      },
      "invalid-request",
    );
    expect(refused.message).toBe(
      "This collection has its own sharing, or holds a collection that does. Remove that sharing before making it personal.",
    );
    expect(await opens(bob)).toEqual({ collection: 200, dashboard: 200, question: 200 });
    // Within the shared tree it moves.
    await world.admin.ok(collectionRoutes.move, {
      params: { id: financeTeam.id },
      body: { revision, parentId: world.ids.finance },
    });
    const back = await revisionOf(world.server, "collection", financeTeam.id);
    await world.admin.ok(collectionRoutes.move, {
      params: { id: financeTeam.id },
      body: { revision: back, parentId: world.ids.shared },
    });
  });

  it("moves into its mover's own collection when they made all of it, and becomes theirs alone", async () => {
    const drafts = await eve.ok(collectionRoutes.create, {
      body: { name: "Eve's drafts", parentId: world.ids.shared },
    });
    const inside = await eve.ok(collectionRoutes.create, {
      body: { name: "Zebra notes", parentId: drafts.id },
    });
    const personal = (await eve.me()).user.personalCollectionId;
    await eve.ok(collectionRoutes.move, {
      params: { id: drafts.id },
      body: { revision: drafts.revision, parentId: personal },
    });
    expect(
      (await eve.ok(collectionRoutes.get, { params: { id: inside.id } })).personalOwnerId,
    ).toBe((await eve.me()).user.id);
    // It left the shared tree with what it holds: others find it no more.
    const found = await world.analyst.ok(searchRoutes.search, { query: { q: "Zebra" } });
    expect(found.items).toEqual([]);
    await world.analyst.fails(collectionRoutes.get, { params: { id: inside.id } }, "not-found");
  });

  it("stays, once its owner is deactivated, with an administrator who can hand on what it holds", async () => {
    const lena = await world.server.addUser(world.admin, {
      email: "lena@example.com",
      name: "Lena Leaver",
      groupIds: [editors, world.ids.analysts],
    });
    const { user } = await lena.me();
    const kept = await lena.ok(questionRoutes.create, {
      body: {
        name: "Lena's numbers",
        collectionId: user.personalCollectionId,
        query: world.orders(),
      },
    });
    const person = await world.admin.ok(userRoutes.get, { params: { id: user.id } });
    await world.admin.ok(userRoutes.update, {
      params: { id: user.id },
      body: { revision: person.revision, active: false },
    });

    // Where her page's link leads, for the administrator and for a colleague.
    const params = { id: person.personalCollectionId };
    expect((await world.admin.ok(collectionRoutes.get, { params })).name).toBe(
      "Lena Leaver's personal collection",
    );
    const held = await world.admin.ok(collectionRoutes.items, { params });
    expect(held.items.map((item) => item.id)).toEqual([kept.id]);
    await eve.fails(collectionRoutes.get, { params }, "not-found");

    await world.admin.ok(questionRoutes.move, {
      params: { id: kept.id },
      body: { revision: kept.revision, collectionId: world.ids.shared },
    });
    expect((await eve.ok(questionRoutes.get, { params: { id: kept.id } })).name).toBe(
      "Lena's numbers",
    );
  });

  it("comes back from the trash only for someone who may edit all of it", async () => {
    const box = await world.admin.ok(collectionRoutes.create, {
      body: { name: "Box", parentId: world.ids.shared },
    });
    const lid = await world.admin.ok(collectionRoutes.create, {
      body: { name: "Lid", parentId: box.id },
    });
    const trashed = await eve.ok(collectionRoutes.trash, {
      params: { id: box.id },
      body: { revision: box.revision },
    });
    expect(trashed.actions.restore).toBe(true);
    // Meanwhile someone closes what is inside to Eve.
    const content = await world.admin.ok(permissionRoutes.content, {});
    await world.admin.ok(permissionRoutes.replaceContent, {
      body: {
        revision: content.revision,
        grants: [...content.grants, { groupId: editors, collectionId: lid.id, level: "view" }],
      },
    });
    expect((await eve.ok(collectionRoutes.get, { params: { id: box.id } })).actions.restore).toBe(
      false,
    );
    await eve.fails(
      collectionRoutes.restore,
      { params: { id: box.id }, body: { revision: trashed.revision } },
      "forbidden",
    );
  });

  it("moves a dashboard or a question only between collections its mover may edit, personal ones included", async () => {
    const board = await eve.ok(dashboardRoutes.create, {
      body: { name: "Eve's board", collectionId: world.ids.shared },
    });
    const theirs = (await world.analyst.me()).user.personalCollectionId;
    // Someone else's personal collection answers as one that does not exist.
    await eve.fails(
      dashboardRoutes.move,
      { params: { id: board.id }, body: { revision: board.revision, collectionId: theirs } },
      "not-found",
    );
    const mine = (await eve.me()).user.personalCollectionId;
    const moved = await eve.ok(dashboardRoutes.move, {
      params: { id: board.id },
      body: { revision: board.revision, collectionId: mine },
    });
    expect(moved.collectionId).toBe(mine);
    // A question in Board only, which Eve may not see, she may not move into hers.
    await eve.fails(
      questionRoutes.move,
      {
        params: { id: acme.id },
        body: { revision: await revisionOf(world.server, "question", acme.id), collectionId: mine },
      },
      "not-found",
    );
  });
});

describe("a collection in the trash that carries sharing, under a personal collection", () => {
  it("does not come back there until its sharing is taken off", async () => {
    const world = await buildWorld();
    try {
      const { admin } = world;
      const kept = await admin.ok(collectionRoutes.create, {
        body: { name: "Kept", parentId: world.ids.shared },
      });
      const content = await admin.ok(permissionRoutes.content, {});
      const withGrant = [
        ...content.grants,
        { groupId: world.ids.sales, collectionId: kept.id, level: "view" as const },
      ];
      await admin.ok(permissionRoutes.replaceContent, {
        body: { revision: content.revision, grants: withGrant },
      });
      await admin.ok(collectionRoutes.trash, {
        params: { id: kept.id },
        body: { revision: await revisionOf(world.server, "collection", kept.id) },
      });
      // What no route makes, as a release before the rule could have left it: the trashed
      // collection's place is now inside a personal collection, with its grant.
      const personal = world.ids.viewerPersonal;
      const db = world.server.services.db;
      await db.execute(sql`
        update collections set parent_id = ${personal}::uuid,
          path = (select path from collections where id = ${personal}::uuid) || id,
          personal_owner_id = ${world.ids.viewer}::uuid
        where id = ${kept.id}::uuid`);
      const revision = await revisionOf(world.server, "collection", kept.id);
      const refused = await admin.fails(
        collectionRoutes.restore,
        { params: { id: kept.id }, body: { revision } },
        "invalid-request",
      );
      expect(refused.message).toBe(
        "This collection has its own sharing, or holds a collection that does. Remove that sharing before making it personal.",
      );
      const now = await admin.ok(permissionRoutes.content, {});
      await admin.ok(permissionRoutes.replaceContent, {
        body: {
          revision: now.revision,
          grants: now.grants.filter((grant) => grant.collectionId !== kept.id),
        },
      });
      await admin.ok(collectionRoutes.restore, { params: { id: kept.id }, body: { revision } });
    } finally {
      await world.server.stop();
    }
  });
});

describe("making a collection private when it holds a colleague's work", () => {
  it("is refused in the same words whether what stops it is seen or hidden, and says nothing of what", async () => {
    const world = await buildWorld();
    try {
      const { admin, analyst, ids } = world;
      const personal = (await analyst.me()).user.personalCollectionId;
      // A source the analyst may not use, so a question on it is hidden from them.
      const other = await admin.ok(datasourceRoutes.create, {
        body: {
          name: "Other",
          engine: "fake",
          settings: { host: "other", database: "other", password: "right" },
          access: "none",
        },
      });
      await world.server.services.jobs.runDue();
      const box = async (name: string) =>
        (
          await analyst.ok(collectionRoutes.create, {
            body: { name, parentId: ids.shared },
          })
        ).id;
      const theirs = await box("All mine");
      await analyst.ok(questionRoutes.create, {
        body: { name: "Mine", collectionId: theirs, query: world.orders() },
      });
      // What stops each one: a colleague's question they see, one they may not see (and several),
      // one two levels down they may not see, and a colleague's dashboard.
      const seen = await box("Holds a seen question");
      await admin.ok(questionRoutes.create, {
        body: { name: "Seen", collectionId: seen, query: world.orders() },
      });
      const onOther = {
        ...world.orders(),
        datasourceId: other.id,
        source: { type: "table" as const, schema: "public", table: "orders" },
      };
      const hidden = await box("Holds a hidden question");
      await admin.ok(questionRoutes.create, {
        body: { name: "Hidden", collectionId: hidden, query: onOther },
      });
      const many = await box("Holds many hidden");
      for (const name of ["One", "Two", "Three"]) {
        await admin.ok(questionRoutes.create, {
          body: { name, collectionId: many, query: onOther },
        });
      }
      const deep = await box("Holds one deep down");
      const inner = (
        await analyst.ok(collectionRoutes.create, { body: { name: "Inner", parentId: deep } })
      ).id;
      await admin.ok(questionRoutes.create, {
        body: { name: "Deep", collectionId: inner, query: onOther },
      });
      const boarded = await box("Holds a colleague's dashboard");
      await admin.ok(dashboardRoutes.create, { body: { name: "Board", collectionId: boarded } });
      // The analyst lists what they may see in each.
      const items = await analyst.ok(collectionRoutes.items, { params: { id: hidden } });
      expect(items.items).toEqual([]);

      const answers = new Map<string, string[]>();
      for (const [what, id] of [
        ["a seen question", seen],
        ["a hidden question", hidden],
        ["several hidden", many],
        ["one deep down", deep],
        ["a colleague's dashboard", boarded],
      ] as const) {
        const preview = await analyst.ok(collectionRoutes.movePreview, {
          params: { id },
          query: { to: personal },
        });
        const moved = await analyst.call(collectionRoutes.move, {
          params: { id },
          body: { revision: await revisionOf(world.server, "collection", id), parentId: personal },
        });
        const told = JSON.stringify({
          allowed: preview.allowed,
          refusal: preview.refusal,
          move: { status: moved.status, body: moved.body },
        });
        answers.set(told, [...(answers.get(told) ?? []), what]);
      }
      expect([...answers.values()]).toEqual([
        [
          "a seen question",
          "a hidden question",
          "several hidden",
          "one deep down",
          "a colleague's dashboard",
        ],
      ]);
      expect(JSON.parse([...answers.keys()][0] ?? "{}")).toEqual({
        allowed: false,
        refusal: "Only the person who made it or an administrator can make this private.",
        move: {
          status: 403,
          body: {
            error: {
              code: "forbidden",
              message: "Only the person who made it or an administrator can make this private.",
            },
          },
        },
      });
      // What they made alone goes.
      const mine = await analyst.call(collectionRoutes.move, {
        params: { id: theirs },
        body: {
          revision: await revisionOf(world.server, "collection", theirs),
          parentId: personal,
        },
      });
      expect(mine.status).toBe(200);
    } finally {
      await world.server.stop();
    }
  });
});
