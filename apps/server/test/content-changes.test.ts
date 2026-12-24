import {
  type ContentActions,
  col,
  collectionRoutes,
  dashboardRoutes,
  dashboardSnapshotSchema,
  groupRoutes,
  newId,
  permissionRoutes,
  questionRoutes,
  questionSnapshotSchema,
  ROOT_COLLECTION_ID,
  searchRoutes,
  trashRoutes,
} from "@novi/core";
import { and, asc, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { revisions } from "../src/db/schema.ts";
import { addOwnedQuestion, documentOf } from "./support/dashboards.ts";
import { askPreview, confirmDeletion } from "./support/deletions.ts";
import { openGatedDatabase } from "./support/gate.ts";
import { revisionOf, type TestClient } from "./support/server.ts";
import { buildWorld, type World } from "./support/world.ts";

/**
 * Changes to collections, dashboards, and questions: one rule for what is
 * in the trash, moves and the trash that take and raise the revision, a
 * place decided again inside the change's own transaction, answers that
 * show a question only to who may see it, and what each person may do as
 * the routes decide it.
 */

type Kind = "collection" | "question" | "dashboard";

const routes = {
  collection: collectionRoutes,
  question: questionRoutes,
  dashboard: dashboardRoutes,
} as const;

/** Moves, trashes, or restores as a screen does, with the revision it read. */
async function change(
  world: World,
  client: TestClient,
  kind: Kind,
  action: "move" | "trash" | "restore",
  id: string,
  to?: string,
) {
  const revision = await revisionOf(world.server, kind, id);
  const route = routes[kind][action];
  const body =
    action !== "move"
      ? { revision }
      : kind === "collection"
        ? { revision, parentId: to ?? ROOT_COLLECTION_ID }
        : { revision, collectionId: to ?? ROOT_COLLECTION_ID };
  return client.call(route as typeof collectionRoutes.trash, { params: { id }, body } as never);
}

describe("what is in the trash", () => {
  let world: World;
  beforeAll(async () => {
    world = await buildWorld();
  });
  afterAll(() => world.server.stop());

  it("counts a card's question whose collection is in the trash as in the trash, as its page and runs do", async () => {
    const box = await world.analyst.ok(collectionRoutes.create, {
      body: { name: "Box", parentId: world.ids.shared },
    });
    const boxed = await world.analyst.ok(questionRoutes.create, {
      body: { name: "Boxed", collectionId: box.id, query: world.orders() },
    });
    const board = await world.analyst.ok(dashboardRoutes.create, {
      body: { name: "Shows boxed", collectionId: world.ids.shared },
    });
    const card = {
      id: newId(),
      tabId: null,
      kind: "question" as const,
      questionId: boxed.id,
      x: 0,
      y: 0,
      w: 4,
      h: 4,
    };
    const shown = await world.analyst.ok(dashboardRoutes.save, {
      params: { id: board.id },
      body: { ...documentOf(board), cards: [card] },
    });
    await world.analyst.ok(collectionRoutes.trash, {
      params: { id: box.id },
      body: { revision: box.revision },
    });
    expect(
      (await world.analyst.ok(questionRoutes.get, { params: { id: boxed.id } })).archived,
    ).toBe(true);
    const read = await world.analyst.ok(dashboardRoutes.get, { params: { id: board.id } });
    expect(read.cards[0]).toMatchObject({
      question: {
        available: false,
        message: "The collection this question is in is in the trash.",
      },
    });
    // A new card for it is refused, as for a question in the trash itself, saying why.
    const other = await world.analyst.ok(dashboardRoutes.create, {
      body: { name: "Another", collectionId: world.ids.shared },
    });
    expect(
      await world.analyst.fails(
        dashboardRoutes.save,
        {
          params: { id: other.id },
          body: { ...documentOf(other), cards: [{ ...card, id: newId() }] },
        },
        "invalid-request",
      ),
    ).toEqual({
      code: "invalid-request",
      message:
        "The collection this question is in is in the trash. Take its card off the dashboard to save it.",
    });
    // The card it had stays, unjudged, through a save of the rest.
    const saved = await world.analyst.ok(dashboardRoutes.save, {
      params: { id: board.id },
      body: { ...documentOf(read), name: "Shows boxed, renamed" },
    });
    expect(saved.cards.map((each) => each.id)).toEqual(shown.cards.map((each) => each.id));
  });

  it("counts a question whose dashboard is in the trash as in the trash, everywhere", async () => {
    const board = await world.analyst.ok(dashboardRoutes.create, {
      body: { name: "Weekly board", collectionId: world.ids.shared },
    });
    const own = await addOwnedQuestion(world.analyst, board.id, {
      name: "Weekly numbers",
      query: world.orders(),
    });
    await world.analyst.ok(questionRoutes.get, { params: { id: own.id } });
    // A dashboard's own question is found through its dashboard, never apart from it.
    const found = await world.analyst.ok(searchRoutes.search, { query: { q: "Weekly numbers" } });
    expect(found.items.map((item) => item.id)).not.toContain(own.id);

    await world.analyst.ok(dashboardRoutes.trash, {
      params: { id: board.id },
      body: { revision: own.dashboard.revision },
    });
    const read = await world.analyst.ok(questionRoutes.get, { params: { id: own.id } });
    expect(read.archived).toBe(true);
    expect(read.actions).toEqual({
      rename: false,
      edit: false,
      move: false,
      trash: false,
      restore: false,
      delete: false,
    });
    const after = await world.analyst.ok(searchRoutes.search, { query: { q: "Weekly numbers" } });
    expect(after.items.map((item) => item.id)).not.toContain(own.id);
    const recents = await world.analyst.ok(searchRoutes.recents, {});
    expect(recents.items.map((item) => item.id)).not.toContain(own.id);
    // Neither is it changed through the question's own route, which says where it is changed.
    const refused = await world.analyst.fails(
      questionRoutes.update,
      { params: { id: own.id }, body: { revision: read.revision, name: "Renamed" } },
      "invalid-request",
    );
    expect(refused.message).toMatch(/on the dashboard/);
  });

  it("brings nothing back under something still in the trash, and says to restore that first", async () => {
    const folder = await world.analyst.ok(collectionRoutes.create, {
      body: { name: "Archive", parentId: world.ids.shared },
    });
    const board = await world.analyst.ok(dashboardRoutes.create, {
      body: { name: "Old board", collectionId: folder.id },
    });
    const question = await world.analyst.ok(questionRoutes.create, {
      body: { name: "Old question", collectionId: folder.id, query: world.orders() },
    });
    const own = await addOwnedQuestion(world.analyst, board.id, {
      name: "Old card",
      query: world.orders(),
    });
    // Its card taken off, the dashboard's save puts it in the trash.
    await world.analyst.ok(dashboardRoutes.save, {
      params: { id: board.id },
      body: { ...documentOf(own.dashboard), cards: [], questions: [] },
    });
    expect((await world.analyst.ok(questionRoutes.get, { params: { id: own.id } })).archived).toBe(
      true,
    );
    expect((await change(world, world.analyst, "question", "trash", question.id)).status).toBe(200);
    expect((await change(world, world.analyst, "dashboard", "trash", board.id)).status).toBe(200);
    expect((await change(world, world.analyst, "collection", "trash", folder.id)).status).toBe(200);

    for (const [kind, id, words] of [
      ["question", question.id, /collection this question is in .* Restore that collection first/],
      ["dashboard", board.id, /collection this dashboard is in .* Restore that collection first/],
    ] as const) {
      const refused = await change(world, world.analyst, kind, "restore", id);
      expect(refused.body).toMatchObject({ error: { code: "conflict" } });
      expect((refused.body as { error: { message: string } }).error.message).toMatch(words);
    }
    expect((await change(world, world.analyst, "collection", "restore", folder.id)).status).toBe(
      200,
    );
    expect((await change(world, world.analyst, "dashboard", "restore", board.id)).status).toBe(200);
    // A dashboard's own question comes back only with a save of its dashboard.
    const ownRestore = await change(world, world.analyst, "question", "restore", own.id);
    expect(ownRestore.body).toMatchObject({ error: { code: "invalid-request" } });
    expect((await change(world, world.analyst, "question", "restore", question.id)).status).toBe(
      200,
    );
  });

  it("refuses to restore what is not in the trash", async () => {
    for (const [kind, id] of [
      ["question", world.ids.ordersQuestion],
      ["dashboard", world.ids.dashboard],
      ["collection", world.ids.shared],
    ] as const) {
      const refused = await change(world, world.admin, kind, "restore", id);
      expect(refused.body, kind).toMatchObject({
        error: { code: "conflict", message: `This ${kind} is not in the trash.` },
      });
    }
  });
});

describe("a move, the trash, and a restore", () => {
  let world: World;
  beforeAll(async () => {
    world = await buildWorld();
  });
  afterAll(() => world.server.stop());

  it.each(["collection", "question", "dashboard"] as const)(
    "take the %s's revision, raise it, and answer with it",
    async (kind) => {
      const made =
        kind === "collection"
          ? await world.analyst.ok(collectionRoutes.create, {
              body: { name: "Moving", parentId: world.ids.shared },
            })
          : kind === "question"
            ? await world.analyst.ok(questionRoutes.create, {
                body: { name: "Moving", collectionId: world.ids.shared, query: world.orders() },
              })
            : await world.analyst.ok(dashboardRoutes.create, {
                body: { name: "Moving", collectionId: world.ids.shared },
              });
      const id = made.id;
      const route = routes[kind];
      const to =
        kind === "collection"
          ? { parentId: world.ids.salesTeam }
          : { collectionId: world.ids.salesTeam };
      const moved = (await world.analyst.ok(route.move as typeof collectionRoutes.move, {
        params: { id },
        body: { revision: made.revision, ...to } as never,
      })) as { revision: number; id: string };
      expect(moved).toMatchObject({ id, revision: made.revision + 1 });
      // A change read before the move is refused.
      await world.analyst.fails(
        route.trash as typeof collectionRoutes.trash,
        { params: { id }, body: { revision: made.revision } },
        "conflict",
      );
      const trashed = (await world.analyst.ok(route.trash as typeof collectionRoutes.trash, {
        params: { id },
        body: { revision: moved.revision },
      })) as { revision: number; archived: boolean; actions: ContentActions };
      expect(trashed).toMatchObject({ revision: moved.revision + 1, archived: true });
      expect(trashed.actions.restore).toBe(true);
      const restored = (await world.analyst.ok(route.restore as typeof collectionRoutes.restore, {
        params: { id },
        body: { revision: trashed.revision },
      })) as { revision: number; archived: boolean };
      expect(restored).toMatchObject({ revision: trashed.revision + 1, archived: false });
    },
  );
});

describe("a change decided on its place as its own transaction sees it", () => {
  it("refuses a save that waited while its collection was moved where the saver may not edit", async () => {
    const { database, gate } = await openGatedDatabase();
    const world = await buildWorld({ database });
    try {
      const team = await world.analyst.ok(collectionRoutes.create, {
        body: { name: "Team", parentId: world.ids.shared },
      });
      const question = await world.analyst.ok(questionRoutes.create, {
        body: { name: "Team numbers", collectionId: team.id, query: world.orders() },
      });

      // The rename waits at its transaction; meanwhile Team moves into Finance (view for analysts).
      const held = gate.hold({ transaction: true });
      const renaming = world.analyst.call(questionRoutes.update, {
        params: { id: question.id },
        body: { revision: question.revision, name: "Renamed" },
      });
      await held.reached;
      await world.admin.ok(collectionRoutes.move, {
        params: { id: team.id },
        body: { revision: team.revision, parentId: world.ids.finance },
      });
      held.release();
      expect((await renaming).body).toMatchObject({ error: { code: "forbidden" } });

      // So does a dashboard's save that waited while its collection moved there.
      const other = await world.analyst.ok(collectionRoutes.create, {
        body: { name: "Other team", parentId: world.ids.shared },
      });
      const otherBoard = await world.analyst.ok(dashboardRoutes.create, {
        body: { name: "Other board", collectionId: other.id },
      });
      const saving = gate.hold({ transaction: true });
      const saved = world.analyst.call(dashboardRoutes.save, {
        params: { id: otherBoard.id },
        body: {
          revision: otherBoard.revision,
          name: "Renamed board",
          description: null,
          parameters: [],
          tabs: [],
          cards: [],
        },
      });
      await saving.reached;
      await world.admin.ok(collectionRoutes.move, {
        params: { id: other.id },
        body: { revision: other.revision, parentId: world.ids.finance },
      });
      saving.release();
      expect((await saved).body).toMatchObject({ error: { code: "forbidden" } });
      expect(
        (await world.admin.ok(dashboardRoutes.get, { params: { id: otherBoard.id } })).name,
      ).toBe("Other board");
      const read = await world.admin.ok(questionRoutes.get, { params: { id: question.id } });
      expect(read.name).toBe("Team numbers");
    } finally {
      await world.server.stop();
    }
  });

  it("refuses a move that waited while its destination went to the trash", async () => {
    const { database, gate } = await openGatedDatabase();
    const world = await buildWorld({ database });
    try {
      const target = await world.analyst.ok(collectionRoutes.create, {
        body: { name: "Target", parentId: world.ids.shared },
      });
      const question = await world.analyst.ok(questionRoutes.create, {
        body: { name: "Mover", collectionId: world.ids.shared, query: world.orders() },
      });
      const held = gate.hold({ transaction: true });
      const moving = world.analyst.call(questionRoutes.move, {
        params: { id: question.id },
        body: { revision: question.revision, collectionId: target.id },
      });
      await held.reached;
      await world.admin.ok(collectionRoutes.trash, {
        params: { id: target.id },
        body: { revision: target.revision },
      });
      held.release();
      expect((await moving).body).toMatchObject({ error: { code: "conflict" } });
      const read = await world.admin.ok(questionRoutes.get, { params: { id: question.id } });
      expect(read.collectionId).toBe(world.ids.shared);
    } finally {
      await world.server.stop();
    }
  });
});

describe("what a change answers", () => {
  let world: World;
  let editor: TestClient;

  beforeAll(async () => {
    world = await buildWorld();
    // Editors may edit Shared, and see data as Everyone does: not salaries.
    const editors = await world.admin.ok(groupRoutes.create, { body: { name: "Editors" } });
    editor = await world.server.addUser(world.admin, {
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
  });
  afterAll(() => world.server.stop());

  it("is the question's outline, without its query, to someone who may not see its data", async () => {
    const id = world.ids.salariesQuestion;
    await editor.fails(questionRoutes.get, { params: { id } }, "forbidden");
    const answers = [
      await editor.ok(questionRoutes.update, {
        params: { id },
        body: { revision: await revisionOf(world.server, "question", id), name: "Pay" },
      }),
      await editor.ok(questionRoutes.move, {
        params: { id },
        body: {
          revision: await revisionOf(world.server, "question", id),
          collectionId: world.ids.shared,
        },
      }),
      await editor.ok(questionRoutes.trash, {
        params: { id },
        body: { revision: await revisionOf(world.server, "question", id) },
      }),
      await editor.ok(questionRoutes.restore, {
        params: { id },
        body: { revision: await revisionOf(world.server, "question", id) },
      }),
    ];
    for (const answer of answers) {
      expect(answer).toMatchObject({ outline: true, id, name: "Pay" });
      const text = JSON.stringify(answer);
      expect(text).not.toContain("salaries");
      expect(text).not.toContain("query");
      expect(text).not.toContain("visualization");
    }
    // Someone who may see it gets the question.
    const full = await world.admin.ok(questionRoutes.update, {
      params: { id },
      body: { revision: await revisionOf(world.server, "question", id), name: "Salaries" },
    });
    expect("outline" in full).toBe(false);
    expect(full).toMatchObject({ name: "Salaries", query: { source: { table: "salaries" } } });
  });
});

describe("what each person may do", () => {
  let world: World;
  beforeAll(async () => {
    world = await buildWorld();
  });
  afterAll(() => world.server.stop());

  interface Thing {
    kind: Kind;
    id: string;
    /** Where a move sends it: where it is, so a move changes nothing else. */
    parent: string;
  }
  const collection = async (name: string, parentId: string): Promise<Thing> => ({
    kind: "collection",
    id: (await world.admin.ok(collectionRoutes.create, { body: { name, parentId } })).id,
    parent: parentId,
  });
  /** What each row is about; made again for every attempt where a change could alter it. */
  const things: Record<string, (client: TestClient) => Promise<Thing>> = {
    "a collection in Shared": () => collection(`In Shared ${newId()}`, world.ids.shared),
    Finance: async () => ({
      kind: "collection",
      id: world.ids.finance,
      parent: ROOT_COLLECTION_ID,
    }),
    "Sales team": async () => ({
      kind: "collection",
      id: world.ids.salesTeam,
      parent: ROOT_COLLECTION_ID,
    }),
    "the root": async () => ({
      kind: "collection",
      id: ROOT_COLLECTION_ID,
      parent: ROOT_COLLECTION_ID,
    }),
    "their own personal collection": async (client) => {
      const id = (await client.me()).user.personalCollectionId;
      return { kind: "collection", id, parent: id };
    },
    "a collection in the trash": async () => {
      const made = await collection(`Binned ${newId()}`, world.ids.shared);
      await change(world, world.admin, "collection", "trash", made.id);
      return made;
    },
    "a collection in one in the trash": async () => {
      const outer = await collection(`Outer ${newId()}`, world.ids.shared);
      const inner = await collection(`Inner ${newId()}`, outer.id);
      await change(world, world.admin, "collection", "trash", outer.id);
      return inner;
    },
    "a question in Shared": async () => ({
      kind: "question",
      id: (
        await world.admin.ok(questionRoutes.create, {
          body: { name: `Q ${newId()}`, collectionId: world.ids.shared, query: world.orders() },
        })
      ).id,
      parent: world.ids.shared,
    }),
    "a question in Sales team": async () => ({
      kind: "question",
      id: (
        await world.admin.ok(questionRoutes.create, {
          body: { name: `Q ${newId()}`, collectionId: world.ids.salesTeam, query: world.orders() },
        })
      ).id,
      parent: world.ids.salesTeam,
    }),
    "a dashboard in Shared": async () => ({
      kind: "dashboard",
      id: (
        await world.admin.ok(dashboardRoutes.create, {
          body: { name: `D ${newId()}`, collectionId: world.ids.shared },
        })
      ).id,
      parent: world.ids.shared,
    }),
    "a dashboard in the trash": async () => {
      const id = (
        await world.admin.ok(dashboardRoutes.create, {
          body: { name: `D ${newId()}`, collectionId: world.ids.shared },
        })
      ).id;
      await change(world, world.admin, "dashboard", "trash", id);
      return { kind: "dashboard", id, parent: world.ids.shared };
    },
  };

  const no: ContentActions = {
    rename: false,
    edit: false,
    move: false,
    trash: false,
    restore: false,
    delete: false,
  };
  const all: ContentActions = {
    rename: true,
    edit: true,
    move: true,
    trash: true,
    restore: false,
    delete: false,
  };
  const cases: {
    who: "admin" | "analyst" | "seller" | "viewer";
    what: keyof typeof things;
    may: ContentActions;
  }[] = [
    { who: "analyst", what: "a collection in Shared", may: all },
    { who: "viewer", what: "a collection in Shared", may: no },
    { who: "analyst", what: "Finance", may: no },
    // Edit on Sales team and view on the root above it: renamed, not moved or trashed.
    { who: "seller", what: "Sales team", may: { ...no, rename: true, edit: true } },
    { who: "admin", what: "the root", may: { ...no, rename: true, edit: true } },
    { who: "viewer", what: "their own personal collection", may: { ...no, edit: true } },
    {
      who: "analyst",
      what: "a collection in the trash",
      may: { ...no, restore: true, delete: true },
    },
    { who: "analyst", what: "a collection in one in the trash", may: no },
    { who: "analyst", what: "a question in Shared", may: all },
    { who: "viewer", what: "a question in Shared", may: no },
    { who: "seller", what: "a question in Sales team", may: all },
    { who: "analyst", what: "a dashboard in Shared", may: all },
    {
      who: "analyst",
      what: "a dashboard in the trash",
      may: { ...no, restore: true, delete: true },
    },
  ];

  it.each(cases)("$who on $what", async ({ who, what, may }) => {
    const client = world[who];
    const make = () => things[what]!(client);
    const thing = await make();
    const read =
      thing.kind === "collection"
        ? await client.ok(collectionRoutes.get, { params: { id: thing.id } })
        : thing.kind === "question"
          ? await client.ok(questionRoutes.get, { params: { id: thing.id } })
          : await client.ok(dashboardRoutes.get, { params: { id: thing.id } });
    expect(read.actions).toEqual(may);

    // Each action, tried on a thing as it was read, is done exactly when the answer offered it.
    const attempt = async (action: keyof ContentActions, on: Thing) => {
      const revision = await revisionOf(world.server, on.kind, on.id);
      if (action === "rename") {
        return on.kind === "dashboard"
          ? client.call(dashboardRoutes.save, {
              params: { id: on.id },
              body: {
                revision,
                name: "Renamed",
                description: null,
                parameters: [],
                tabs: [],
                cards: [],
              },
            })
          : client.call(routes[on.kind].update as typeof collectionRoutes.update, {
              params: { id: on.id },
              body: { revision, description: "Changed" },
            });
      }
      if (action === "edit") return null;
      if (action === "delete") {
        const asked = await askPreview(client, on.kind, on.id);
        const seal = asked.status === 200 ? (asked.body as { seal: string }).seal : "not shown one";
        return confirmDeletion(client, on.kind, on.id, { revision, seal });
      }
      return change(world, client, on.kind, action, on.id, on.parent);
    };
    for (const action of ["rename", "move", "trash", "restore", "delete"] as const) {
      const answer = await attempt(action, await make());
      expect({ action, done: answer?.status === 200 }).toEqual({ action, done: may[action] });
    }
  });

  it("lists items with the same actions their own answers carry", async () => {
    const listed = await world.seller.ok(collectionRoutes.items, {
      params: { id: ROOT_COLLECTION_ID },
    });
    const salesTeam = listed.items.find((item) => item.id === world.ids.salesTeam);
    expect(salesTeam?.actions).toEqual({ ...no, rename: true, edit: true });
    await things["a collection in the trash"]!(world.analyst);
    const trash = await world.analyst.ok(trashRoutes.list, {});
    const binned = trash.items.find((item) => item.name.startsWith("Binned"));
    expect(binned?.actions).toEqual({ ...no, restore: true, delete: true });
  });
});

describe("the history of revisions", () => {
  let world: World;
  beforeAll(async () => {
    world = await buildWorld();
  });
  afterAll(() => world.server.stop());

  const history = async (kind: "question" | "dashboard", id: string) =>
    world.server.services.db
      .select()
      .from(revisions)
      .where(and(eq(revisions.entityType, kind), eq(revisions.entityId, id)))
      .orderBy(asc(revisions.revision));

  it("keeps a question's document at every revision, made, changed, moved, and trashed", async () => {
    const made = await world.analyst.ok(questionRoutes.create, {
      body: { name: "History", collectionId: world.ids.shared, query: world.orders() },
    });
    const renamed = await world.analyst.ok(questionRoutes.update, {
      params: { id: made.id },
      body: { revision: made.revision, name: "Story", description: "Told twice" },
    });
    const moved = await world.analyst.ok(questionRoutes.move, {
      params: { id: made.id },
      body: { revision: renamed.revision, collectionId: world.ids.salesTeam },
    });
    await world.analyst.ok(questionRoutes.trash, {
      params: { id: made.id },
      body: { revision: moved.revision },
    });
    const rows = await history("question", made.id);
    expect(rows.map((row) => row.revision)).toEqual([1, 2, 3, 4]);
    const snapshots = rows.map((row) => questionSnapshotSchema.parse(row.snapshot));
    expect(
      snapshots.map((snapshot) => [snapshot.name, snapshot.collectionId, snapshot.archived]),
    ).toEqual([
      ["History", world.ids.shared, false],
      ["Story", world.ids.shared, false],
      ["Story", world.ids.salesTeam, false],
      ["Story", world.ids.salesTeam, true],
    ]);
    expect(snapshots[1]).toMatchObject({
      version: 1,
      description: "Told twice",
      dashboardId: null,
      query: world.orders(),
      visualization: { type: "auto", settings: {} },
    });
  });

  it("keeps a dashboard's document at every revision, made and saved", async () => {
    const made = await world.analyst.ok(dashboardRoutes.create, {
      body: { name: "Chronicle", collectionId: world.ids.shared },
    });
    const card = {
      id: newId(),
      tabId: null,
      kind: "question" as const,
      questionId: world.ids.ordersQuestion,
      x: 0,
      y: 0,
      w: 6,
      h: 4,
      overrides: { title: "Orders" },
      wiring: [
        {
          parameterId: "region",
          target: { type: "column" as const, stage: 0, column: col("region") },
        },
      ],
    };
    const parameters = [{ id: "region", name: "Region", slug: "region", type: "text" as const }];
    const saved = await world.analyst.ok(dashboardRoutes.save, {
      params: { id: made.id },
      body: {
        revision: made.revision,
        name: "Chronicle",
        description: "Every week",
        parameters,
        tabs: [],
        cards: [card],
      },
    });
    await world.analyst.ok(dashboardRoutes.move, {
      params: { id: made.id },
      body: { revision: saved.revision, collectionId: world.ids.salesTeam },
    });
    const rows = await history("dashboard", made.id);
    expect(rows.map((row) => row.revision)).toEqual([1, 2, 3]);
    const snapshots = rows.map((row) => dashboardSnapshotSchema.parse(row.snapshot));
    expect(snapshots[0]).toEqual({
      version: 2,
      name: "Chronicle",
      description: null,
      collectionId: world.ids.shared,
      parameters: [],
      tabs: [],
      cards: [],
      questions: [],
      archived: false,
    });
    expect(snapshots[1]).toEqual({
      version: 2,
      name: "Chronicle",
      description: "Every week",
      collectionId: world.ids.shared,
      parameters,
      tabs: [],
      cards: [card],
      questions: [],
      archived: false,
    });
    expect(snapshots[2]?.collectionId).toBe(world.ids.salesTeam);
  });

  it("refuses a snapshot of another version, not guessing at it", () => {
    expect(
      questionSnapshotSchema.safeParse({
        version: 2,
        name: "Later",
        description: null,
        collectionId: null,
        dashboardId: null,
        query: { type: "native", version: 1, datasourceId: newId(), text: "select 1", tags: [] },
        visualization: { type: "auto", settings: {} },
        resultColumns: [],
        archived: false,
      }).success,
    ).toBe(false);
  });
});
