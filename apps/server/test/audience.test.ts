import {
  ADMIN_GROUP_ID,
  type CollectionAudience,
  collectionRoutes,
  dashboardRoutes,
  datasourceRoutes,
  EVERYONE_GROUP_ID,
  type GroupOverlap,
  newId,
  overlapOf,
  permissionRoutes,
  questionRoutes,
  ROOT_COLLECTION_ID,
  searchRoutes,
} from "@novi/core";
import { ne, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { rowsOf } from "../src/db/database.ts";
import {
  contentGrants,
  groups as groupRows,
  memberships,
  signInProviders,
  users,
} from "../src/db/schema.ts";
import { documentOf } from "./support/dashboards.ts";
import { mulberry32 } from "./support/random.ts";
import { providerRow } from "./support/rows.ts";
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

describe("who can open a question or a dashboard", () => {
  it("is who can open its collection, and each card's question says its own", async () => {
    const shared = await world.admin.ok(questionRoutes.get, {
      params: { id: world.ids.ordersQuestion },
    });
    expect(shared.audience).toEqual(everyone);
    const finance = await world.admin.ok(questionRoutes.get, {
      params: { id: world.ids.financeQuestion },
    });
    expect(finance.audience).toEqual(groups("Analysts"));
    const board = await world.admin.ok(dashboardRoutes.get, {
      params: { id: world.ids.dashboard },
    });
    expect(board.audience).toEqual(everyone);
    // A card shows the Finance question: its readers are not all among who can open it.
    const moved = await world.admin.ok(dashboardRoutes.save, {
      params: { id: world.ids.dashboard },
      body: {
        ...documentOf(board),
        cards: [
          ...documentOf(board).cards,
          {
            id: newId(),
            tabId: null,
            kind: "question",
            questionId: world.ids.financeQuestion,
            x: 0,
            y: 20,
            w: 6,
            h: 4,
          },
        ],
      },
    });
    const audiences = moved.cards.flatMap((card) =>
      card.kind === "question" &&
      card.question.available &&
      card.questionId === world.ids.financeQuestion
        ? [card.question.audience]
        : [],
    );
    expect(audiences).toEqual([groups("Analysts")]);
  });
});

describe("somewhere shared to put things", () => {
  it("is said with the tree: for who may add to a collection that is not personal", async () => {
    const cases: [string, typeof world.viewer, boolean][] = [
      ["someone who may only see the shared collections", world.viewer, false],
      ["a member of a group that edits the root", world.analyst, true],
      ["a member of a group that edits one collection", world.seller, true],
      ["an administrator", world.admin, true],
    ];
    for (const [who, client, expected] of cases) {
      const tree = await client.ok(collectionRoutes.tree, {});
      expect(tree.canAddShared, who).toBe(expected);
    }
  });

  it("is not a collection in the trash", async () => {
    const server = await createTestServer();
    try {
      const admin = await server.setupAdmin();
      const group = await makeGroup(admin, "Ops");
      const person = await server.addUser(admin, {
        email: "ops@example.com",
        name: "Ops",
        groupIds: [group],
      });
      const place = await admin.ok(collectionRoutes.create, {
        body: { name: "Ops", parentId: ROOT_COLLECTION_ID },
      });
      const content = await admin.ok(permissionRoutes.content, {});
      await admin.ok(permissionRoutes.replaceContent, {
        body: {
          revision: content.revision,
          grants: [
            { groupId: EVERYONE_GROUP_ID, collectionId: ROOT_COLLECTION_ID, level: "view" },
            { groupId: group, collectionId: place.id, level: "edit" },
          ],
        },
      });
      expect((await person.ok(collectionRoutes.tree, {})).canAddShared).toBe(true);
      await admin.ok(collectionRoutes.trash, {
        params: { id: place.id },
        body: { revision: place.revision },
      });
      expect((await person.ok(collectionRoutes.tree, {})).canAddShared).toBe(false);
    } finally {
      await server.stop();
    }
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

describe("whose members are in which groups", () => {
  it("is read with a data source's grants: the groups that hold all of a group's members, and some", async () => {
    const server = await createTestServer();
    try {
      const admin = await server.setupAdmin();
      const team = await makeGroup(admin, "Team");
      const region = await makeGroup(admin, "Region");
      const one = await makeGroup(admin, "One");
      const add = (email: string, groupIds: string[]) =>
        server.addUser(admin, { email, name: email, groupIds });
      await add("a@example.com", [team, region, one]);
      await add("b@example.com", [team, region]);
      await add("c@example.com", [region]);
      const source = await admin.ok(datasourceRoutes.create, {
        body: {
          name: "Shop",
          engine: "fake",
          settings: { host: "shop", database: "shop", password: "right" },
          access: "none",
        },
      });
      const read = await admin.ok(permissionRoutes.data, { params: { id: source.id } });
      const of = (groupId: string) => overlapOf(read.overlaps, groupId);
      // Everyone in Team is in Region; One's only member is in both; Region has someone in neither.
      expect(of(team)).toEqual({ groupId: team, within: [region], sharing: [one] });
      expect(of(one)).toEqual({ groupId: one, within: [team, region].sort(), sharing: [] });
      expect(of(region)).toEqual({ groupId: region, within: [], sharing: [one, team].sort() });
    } finally {
      await server.stop();
    }
  });

  describe("whoever is in them", () => {
    const GROUPS = 80;
    /** More than the sets of groups that are read at once. */
    const PEOPLE = 600;
    /** Which of the groups, by their number, each person is in. */
    type Shape = (person: number, random: () => number) => number[];
    const each = Array.from({ length: GROUPS }, (_, group) => group);
    const shapes: [string, Shape][] = [
      ["many groups that share people", (_, random) => each.filter(() => random() < 0.1)],
      [
        "few people in nearly every group",
        (n, random) => (n < 5 ? each.filter(() => random() < 0.9) : []),
      ],
      ["groups of people of their own", (n) => [n % GROUPS]],
      [
        "many such groups, and some that share people",
        (n, random) => (n < 60 ? [n] : each.slice(60).filter(() => random() < 0.3)),
      ],
      ["each group within the next", (n) => each.slice(n)],
      ["several people in the same groups", (n) => each.filter((group) => group % 7 === n % 7)],
    ];
    let world: World;
    let groupIds: string[];
    let userIds: string[];
    let providerId: string;

    beforeAll(async () => {
      world = await buildWorld();
      const { db, clock } = world.server.services;
      const stamps = { createdAt: clock.now(), updatedAt: clock.now() };
      groupIds = each.map(() => newId());
      userIds = Array.from({ length: PEOPLE }, () => newId());
      await db.insert(groupRows).values(groupIds.map((id) => ({ id, name: id, ...stamps })));
      await db.insert(users).values(
        userIds.map((id) => ({
          id,
          email: `${id}@example.com`,
          name: id,
          sortKey: id,
          attributes: {},
          ...stamps,
        })),
      );
      const provider = providerRow("Company sign-in");
      await db.insert(signInProviders).values(provider);
      providerId = provider.id;
    });
    afterAll(() => world?.server.stop());

    /** The same, by the pairs of groups that each person is in, counted by the database. */
    const byPairs = async (): Promise<Map<string, GroupOverlap>> => {
      const rows = rowsOf(
        await world.server.services.db.execute(sql`
          with m as (
            select distinct group_id, user_id from memberships
            where group_id <> ${ADMIN_GROUP_ID}::uuid
          )
          select a.group_id::text as id, b.group_id::text as other,
            count(*) = (select count(*) from m where group_id = a.group_id) as every
          from m a join m b on a.user_id = b.user_id and a.group_id <> b.group_id
          group by a.group_id, b.group_id order by other`),
      );
      const found = new Map<string, { groupId: string; within: string[]; sharing: string[] }>();
      for (const row of rows) {
        const groupId = String(row.id);
        const overlap = found.get(groupId) ?? { groupId, within: [], sharing: [] };
        (row.every === true ? overlap.within : overlap.sharing).push(String(row.other));
        found.set(groupId, overlap);
      }
      return found;
    };

    it.each(shapes)("says of every pair what counting its people says: %s", async (_, shape) => {
      const { admin, server, ids } = world;
      const { db, clock } = server.services;
      const random = mulberry32(7);
      const rows = userIds.flatMap((userId, person) =>
        shape(person, random).map((group) => ({
          groupId: groupIds[group] ?? "",
          userId,
          origin: "manual",
          createdAt: clock.now(),
        })),
      );
      await db.delete(memberships).where(ne(memberships.groupId, ADMIN_GROUP_ID));
      await db.insert(memberships).values(rows);
      // Some are administrators besides, and of some a provider says what an administrator did.
      const some = <T>(all: readonly T[]) => all.filter(() => random() < 0.2);
      await db
        .insert(memberships)
        .values(some(rows).map((row) => ({ ...row, origin: providerId, providerId })));
      await db
        .insert(memberships)
        .values(some(rows).map((row) => ({ ...row, groupId: ADMIN_GROUP_ID })))
        .onConflictDoNothing();

      const { overlaps } = await admin.ok(permissionRoutes.data, { params: { id: ids.source } });
      const pairs = await byPairs();
      for (const id of [...groupIds, ids.analysts, ADMIN_GROUP_ID]) {
        expect(overlapOf(overlaps, id)).toEqual(pairs.get(id));
      }
      expect(overlaps).toHaveLength(pairs.size);
    });
  });
});
