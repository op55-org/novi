import {
  type ContentActions,
  collectionRoutes,
  dashboardRoutes,
  EVERYONE_GROUP_ID,
  newId,
  permissionRoutes,
  questionRoutes,
  ROOT_COLLECTION_ID,
  trashRoutes,
} from "@novi/core";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { addOwnedQuestion, documentOf } from "./support/dashboards.ts";
import { makeGroup, revisionOf, type TestClient } from "./support/server.ts";
import { buildWorld, type World } from "./support/world.ts";

/**
 * What `actions` says a person may do to a collection, dashboard, or
 * question, against what the routes then do, for each kind of person and
 * each place a thing can be. Each action is tried for real and undone by an
 * administrator; any difference between what was said and what was done
 * is a failure. Deleting for good cannot be undone: its preview, decided as
 * the deletion is, stands for it here (`deletion-access.test.ts` deletes).
 */

type Kind = "collection" | "dashboard" | "question";
type Action = keyof ContentActions;
const ACTIONS: Action[] = ["rename", "edit", "move", "trash", "restore", "delete"];
const routesOf = {
  collection: collectionRoutes,
  dashboard: dashboardRoutes,
  question: questionRoutes,
};

interface Thing {
  label: string;
  kind: Kind;
  id: string;
  /** The collection it is listed in, to read its actions from when its page is refused. */
  parent: string | null;
  /** Where a move takes it, for the person moving. */
  moveTo: (client: TestClient) => Promise<string>;
}

describe("what `actions` says against what the routes do", () => {
  let world: World;
  let admin: TestClient;
  /** Each thing, by the name its test has, and who tries what on it. */
  const table = new Map<string, { item: Thing; people: { who: string; client: TestClient }[] }>();
  /** Someone who may edit a collection but not one inside it, and that collection. */
  let allButOne: { client: TestClient; id: string };
  let ownQuestions: string[];

  beforeAll(async () => {
    world = await buildWorld();
    admin = world.admin;
    const group = async (name: string) => {
      const id = await makeGroup(admin, name);
      const client = await world.server.addUser(admin, {
        email: `${name.toLowerCase().replace(/\W/g, "")}@example.com`,
        name,
        groupIds: [id],
      });
      return { id, client };
    };
    const A = await group("EditItemViewParent");
    const B = await group("EditParentViewItem");
    const B0 = await group("EditParentNoItem");
    const E = await group("EditAllButOneInside");
    const V = await group("ViewOnly");
    const N = await group("NoAccess");

    const P = await admin.ok(collectionRoutes.create, {
      body: { name: "P", parentId: ROOT_COLLECTION_ID },
    });
    const elsewhere = await admin.ok(collectionRoutes.create, {
      body: { name: "Elsewhere", parentId: ROOT_COLLECTION_ID },
    });
    const inP = (name: string) =>
      admin.ok(collectionRoutes.create, { body: { name, parentId: P.id } });
    const C = await inP("C");
    const Ct = await inP("C in the trash");
    const H = await inP("H");
    const H2 = await admin.ok(collectionRoutes.create, { body: { name: "H2", parentId: H.id } });
    const grantsFor = (collectionId: string, levels: Record<string, "none" | "view" | "edit">) =>
      Object.entries(levels).map(([groupId, level]) => ({ groupId, collectionId, level }));
    const content = await admin.ok(permissionRoutes.content, {});
    const itemGrants = {
      [A.id]: "edit",
      [B.id]: "view",
      [B0.id]: "none",
      [V.id]: "view",
    } as const;
    await admin.ok(permissionRoutes.replaceContent, {
      body: {
        revision: content.revision,
        grants: [
          ...content.grants,
          ...grantsFor(P.id, {
            [EVERYONE_GROUP_ID]: "none",
            [A.id]: "view",
            [B.id]: "edit",
            [B0.id]: "edit",
            [E.id]: "edit",
            [V.id]: "view",
          }),
          ...grantsFor(elsewhere.id, {
            [A.id]: "edit",
            [B.id]: "edit",
            [B0.id]: "edit",
            [E.id]: "edit",
          }),
          ...grantsFor(C.id, itemGrants),
          ...grantsFor(Ct.id, itemGrants),
          ...grantsFor(H2.id, { [E.id]: "view" }),
        ],
      },
    });

    const question = async (name: string, collectionId: string) =>
      (
        await admin.ok(questionRoutes.create, {
          body: { name, collectionId, query: world.orders() },
        })
      ).id;
    const dashboard = async (name: string, collectionId: string) =>
      (await admin.ok(dashboardRoutes.create, { body: { name, collectionId } })).id;
    const trash = async (kind: Kind, id: string) => {
      const revision = await revisionOf(world.server, kind, id);
      await admin.ok(routesOf[kind].trash as typeof collectionRoutes.trash, {
        params: { id },
        body: { revision },
      });
    };

    const D = await dashboard("D", C.id);
    const Q = await question("Q", C.id);
    const O = await addOwnedQuestion(admin, D, { name: "O own", query: world.orders() });
    const Dt = await dashboard("D in the trash", C.id);
    const Od = await addOwnedQuestion(admin, Dt, {
      name: "O of a trashed dashboard",
      query: world.orders(),
    });
    await trash("dashboard", Dt);
    const Qt = await question("Q in the trash", C.id);
    await trash("question", Qt);
    // An own question whose card was removed: it went to the trash with the save.
    const Dr = await dashboard("D that lost a card", C.id);
    const Ot = await addOwnedQuestion(admin, Dr, {
      name: "O whose card went",
      query: world.orders(),
    });
    await admin.ok(dashboardRoutes.save, {
      params: { id: Dr },
      body: { ...documentOf(Ot.dashboard), cards: [], questions: [] },
    });
    const Dc = await dashboard("D in C in the trash", Ct.id);
    const Qc = await question("Q in C in the trash", Ct.id);
    await trash("collection", Ct.id);

    const personal = world.ids.viewerPersonal;
    const Pc = (
      await world.viewer.ok(collectionRoutes.create, { body: { name: "Mine", parentId: personal } })
    ).id;
    const Pq = (
      await admin.ok(questionRoutes.create, {
        body: { name: "My question", collectionId: personal, query: world.orders() },
      })
    ).id;
    const Pd = (
      await world.viewer.ok(dashboardRoutes.create, {
        body: { name: "My board", collectionId: personal },
      })
    ).id;

    const theirOwn = async (client: TestClient) => (await client.me()).user.personalCollectionId;
    const toElsewhere = async () => elsewhere.id;
    const thing = (
      label: string,
      kind: Kind,
      id: string,
      parent: string | null,
      moveTo: Thing["moveTo"] = kind === "collection" ? toElsewhere : theirOwn,
    ): Thing => ({ label, kind, id, parent, moveTo });
    const things: Thing[] = [
      thing("collection C (in P)", "collection", C.id, P.id),
      thing("collection H, holding H2", "collection", H.id, P.id),
      thing("dashboard in C", "dashboard", D, C.id),
      thing("question in C", "question", Q, C.id),
      thing("own question of the dashboard in C", "question", O.id, null),
      thing("collection in the trash (in P)", "collection", Ct.id, null),
      thing("dashboard in the trash", "dashboard", Dt, null),
      thing("question in the trash", "question", Qt, null),
      thing("own question whose card was removed", "question", Ot.id, null),
      thing("own question of a dashboard in the trash", "question", Od.id, null),
      thing("dashboard in a collection in the trash", "dashboard", Dc, null),
      thing("question in a collection in the trash", "question", Qc, null),
    ];
    const personalThings: Thing[] = [
      thing("personal collection (top)", "collection", personal, null, theirOwn),
      thing("collection in a personal collection", "collection", Pc, personal, theirOwn),
      thing("question in a personal collection", "question", Pq, personal),
      thing("dashboard in a personal collection", "dashboard", Pd, personal),
    ];
    const rootThings: Thing[] = [
      thing("the root collection", "collection", ROOT_COLLECTION_ID, null),
    ];
    const people: { who: string; client: TestClient }[] = [
      { who: "administrator", client: admin },
      { who: "edit on item, view on parent", client: A.client },
      { who: "edit on parent, view on item", client: B.client },
      { who: "edit on parent, none on item", client: B0.client },
      { who: "edit on all but one inside", client: E.client },
      { who: "view only", client: V.client },
      { who: "no access", client: N.client },
    ];
    const personalPeople: { who: string; client: TestClient }[] = [
      { who: "owner", client: world.viewer },
      { who: "someone else", client: world.analyst },
      { who: "administrator", client: admin },
    ];
    const rootPeople: { who: string; client: TestClient }[] = [
      { who: "administrator", client: admin },
      { who: "analyst (edit on the root)", client: world.analyst },
      { who: "viewer", client: world.viewer },
    ];

    for (const item of things) table.set(item.label, { item, people });
    for (const item of personalThings) table.set(item.label, { item, people: personalPeople });
    for (const item of rootThings) table.set(item.label, { item, people: rootPeople });
    allButOne = { client: E.client, id: H.id };
    ownQuestions = [O.id, Ot.id, Od.id];
  });
  afterAll(() => world.server.stop());

  let disagreements: string[] = [];
  beforeEach(() => {
    disagreements = [];
  });

  const said = async (client: TestClient, item: Thing): Promise<ContentActions | null> => {
    const got = await client.call(routesOf[item.kind].get as typeof collectionRoutes.get, {
      params: { id: item.id },
    });
    if (got.status === 200) return (got.body as { actions: ContentActions }).actions;
    if (item.parent) {
      const listed = await client.call(collectionRoutes.items, {
        params: { id: item.parent },
        query: { limit: 100 },
      });
      if (listed.status === 200) {
        const found = (
          listed.body as { items: { id: string; actions: ContentActions }[] }
        ).items.find((each) => each.id === item.id);
        if (found) return found.actions;
      }
    }
    return null;
  };

  /** Tries an action as the person; an administrator undoes what it did. */
  const attempt = async (client: TestClient, item: Thing, action: Action): Promise<number> => {
    const { id, kind } = item;
    const revision = await revisionOf(world.server, kind, id);
    const before = await admin.call(routesOf[kind].get as typeof collectionRoutes.get, {
      params: { id },
    });
    const place =
      kind === "collection"
        ? (before.body as { parentId: string | null }).parentId
        : (before.body as { collectionId: string | null }).collectionId;
    if (action === "rename") {
      if (kind === "dashboard") {
        const read = await admin.ok(dashboardRoutes.get, { params: { id } });
        return (
          await client.call(dashboardRoutes.save, {
            params: { id },
            body: { ...documentOf(read), name: `${read.name}!` },
          })
        ).status;
      }
      return (
        await client.call(routesOf[kind].update as typeof collectionRoutes.update, {
          params: { id },
          body: { revision, description: `described ${newId()}` },
        })
      ).status;
    }
    if (action === "edit") {
      if (kind === "collection") {
        return (
          await client.call(collectionRoutes.create, {
            body: { name: `made ${newId()}`, parentId: id },
          })
        ).status;
      }
      if (kind === "dashboard") {
        const read = await admin.ok(dashboardRoutes.get, { params: { id } });
        const document = documentOf(read);
        return (
          await client.call(dashboardRoutes.save, {
            params: { id },
            body: {
              ...document,
              cards: [
                ...document.cards,
                {
                  id: newId(),
                  tabId: read.tabs[0]?.id ?? null,
                  kind: "text",
                  text: "note",
                  x: 12,
                  y: 50,
                  w: 4,
                  h: 2,
                },
              ],
            },
          })
        ).status;
      }
      return (
        await client.call(questionRoutes.update, {
          params: { id },
          body: { revision, visualization: { type: "table", settings: { a: newId() } } },
        })
      ).status;
    }
    if (action === "delete") {
      return (
        await client.call(routesOf[kind].deletePreview as typeof collectionRoutes.deletePreview, {
          params: { id },
        })
      ).status;
    }
    if (action === "move") {
      const to = await item.moveTo(client);
      const body = (target: string, at: number) =>
        kind === "collection"
          ? { revision: at, parentId: target }
          : { revision: at, collectionId: target };
      const status = (
        await client.call(
          routesOf[kind].move as typeof collectionRoutes.move,
          { params: { id }, body: body(to, revision) } as never,
        )
      ).status;
      if (status === 200 && place) {
        const now = await revisionOf(world.server, kind, id);
        await admin.ok(
          routesOf[kind].move as typeof collectionRoutes.move,
          { params: { id }, body: body(place, now) } as never,
        );
      }
      return status;
    }
    const status = (
      await client.call(routesOf[kind][action] as typeof collectionRoutes.trash, {
        params: { id },
        body: { revision },
      })
    ).status;
    if (status === 200) {
      const now = await revisionOf(world.server, kind, id);
      const undo = action === "trash" ? "restore" : "trash";
      const undone = await admin.call(routesOf[kind][undo] as typeof collectionRoutes.trash, {
        params: { id },
        body: { revision: now },
      });
      if (undone.status !== 200) disagreements.push(`not undone: ${action}`);
    }
    return status;
  };

  /** What the account of the move this row tries says: allowed or not; false when refused. */
  const preview = async (client: TestClient, item: Thing): Promise<boolean> => {
    const got = await client.call(
      routesOf[item.kind].movePreview as typeof collectionRoutes.movePreview,
      {
        params: { id: item.id },
        query: { to: await item.moveTo(client) },
      },
    );
    return got.status === 200 && (got.body as { allowed: boolean }).allowed;
  };
  const row = async (who: string, client: TestClient, item: Thing) => {
    const actions = await said(client, item);
    // A move depends on where it goes: its account says, decided as the move is.
    const moving = await preview(client, item);
    if (moving && !actions?.move) disagreements.push(`${who}: account against actions.move`);
    const differs: string[] = [];
    for (const action of ACTIONS) {
      const status = await attempt(client, item, action);
      const done = status === 200;
      // What a person cannot read offers nothing, and nothing of it may be done.
      const offered = action === "move" ? moving : (actions?.[action] ?? false);
      if (offered !== done) differs.push(`${action} (${status})`);
    }
    if (differs.length > 0) disagreements.push(`${who}: ${differs.join(", ")}`);
  };
  it.each([
    "collection C (in P)",
    "collection H, holding H2",
    "dashboard in C",
    "question in C",
    "own question of the dashboard in C",
    "collection in the trash (in P)",
    "dashboard in the trash",
    "question in the trash",
    "own question whose card was removed",
    "own question of a dashboard in the trash",
    "dashboard in a collection in the trash",
    "question in a collection in the trash",
    "personal collection (top)",
    "collection in a personal collection",
    "question in a personal collection",
    "dashboard in a personal collection",
    "the root collection",
  ])("agrees for every person, on %s", async (label) => {
    const { item, people } = table.get(label) ?? {};
    if (!item || !people) throw new Error(`Nothing is called ${label}.`);
    for (const { who, client } of people) await row(who, client, item);
    expect(disagreements).toEqual([]);
  });

  it("holds the rules it is written for: a part one may not edit, a dashboard's own question, the root", async () => {
    const actionsOf = async (client: TestClient, kind: Kind, id: string) =>
      (await client.ok(routesOf[kind].get as typeof collectionRoutes.get, { params: { id } }))
        .actions;
    // A collection holding one its mover may not edit stays where it is.
    expect(await actionsOf(allButOne.client, "collection", allButOne.id)).toEqual({
      rename: true,
      edit: true,
      move: false,
      trash: false,
      restore: false,
      delete: false,
    });
    // A dashboard's own question is changed only through its dashboard.
    for (const own of ownQuestions) {
      expect(await actionsOf(admin, "question", own)).toEqual({
        rename: false,
        edit: false,
        move: false,
        trash: false,
        restore: false,
        delete: false,
      });
    }
    // Only an administrator renames the root.
    expect((await actionsOf(world.analyst, "collection", ROOT_COLLECTION_ID)).rename).toBe(false);
    expect((await actionsOf(admin, "collection", ROOT_COLLECTION_ID)).rename).toBe(true);
  });

  it("lists in the trash only what was put there directly, never a dashboard's own question", async () => {
    const board = await world.analyst.ok(dashboardRoutes.create, {
      body: { name: "Board with an own question", collectionId: world.ids.shared },
    });
    const own = await addOwnedQuestion(world.analyst, board.id, {
      name: "Own and removed",
      query: world.orders(),
    });
    await world.analyst.ok(dashboardRoutes.save, {
      params: { id: board.id },
      body: { ...documentOf(own.dashboard), cards: [], questions: [] },
    });
    for (const client of [world.admin, world.analyst]) {
      const listed = await client.ok(trashRoutes.list, { query: { limit: 100 } });
      expect(listed.items.map((item) => item.id)).not.toContain(own.id);
    }
  });

  it("says a dashboard in the trash has no card that can be edited", async () => {
    const board = await world.analyst.ok(dashboardRoutes.create, {
      body: { name: "Going to the trash", collectionId: world.ids.shared },
    });
    const own = await addOwnedQuestion(world.analyst, board.id, {
      name: "Own",
      query: world.orders(),
    });
    const shared = await world.analyst.ok(questionRoutes.create, {
      body: { name: "Shared", collectionId: world.ids.shared, query: world.orders() },
    });
    const withBoth = await world.analyst.ok(dashboardRoutes.save, {
      params: { id: board.id },
      body: {
        ...documentOf(own.dashboard),
        cards: [
          ...documentOf(own.dashboard).cards,
          {
            id: newId(),
            tabId: null,
            kind: "question",
            questionId: shared.id,
            x: 0,
            y: 10,
            w: 4,
            h: 4,
          },
        ],
      },
    });
    const live = withBoth.cards.flatMap((card) =>
      card.kind === "question" && card.question.available ? [card.question.canEdit] : [],
    );
    expect(live).toEqual([true, true]);
    await world.analyst.ok(dashboardRoutes.trash, {
      params: { id: board.id },
      body: { revision: withBoth.revision },
    });
    const trashed = await world.analyst.ok(dashboardRoutes.get, { params: { id: board.id } });
    expect(trashed.actions).toMatchObject({ edit: false, restore: true });
    // Its own question is in the trash with it, by the one rule, and its card says so.
    expect(trashed.cards.map((card) => (card.kind === "question" ? card.question : null))).toEqual([
      { available: false, message: "The dashboard this question belongs to is in the trash." },
      expect.objectContaining({ available: true, canEdit: false }),
    ]);
  });
});

describe("who may move something into their own items", () => {
  let world: World;
  beforeAll(async () => {
    world = await buildWorld();
  });
  afterAll(() => world.server.stop());

  it("is its maker, or an administrator, as its account and the route both say", async () => {
    const admin = world.admin;
    // Eve and Fay may both edit Shared (through the analysts' edit on the root, as Analysts).
    const eve = await world.server.addUser(admin, {
      email: "eve@example.com",
      name: "Eve",
      groupIds: [world.ids.analysts],
    });
    const fay = await world.server.addUser(admin, {
      email: "fay@example.com",
      name: "Fay",
      groupIds: [world.ids.analysts],
    });
    const people = { eve, fay, admin };
    const own = async (who: TestClient) => (await who.me()).user.personalCollectionId;
    const made = {
      eveQuestion: (
        await eve.ok(questionRoutes.create, {
          body: { name: "Eve's question", collectionId: world.ids.shared, query: world.orders() },
        })
      ).id,
      eveDashboard: (
        await eve.ok(dashboardRoutes.create, {
          body: { name: "Eve's board", collectionId: world.ids.shared },
        })
      ).id,
      eveCollection: (
        await eve.ok(collectionRoutes.create, {
          body: { name: "Eve's", parentId: world.ids.shared },
        })
      ).id,
      mixedCollection: (
        await eve.ok(collectionRoutes.create, {
          body: { name: "Eve's and Fay's", parentId: world.ids.shared },
        })
      ).id,
      sharedDashboard: (
        await eve.ok(dashboardRoutes.create, {
          body: { name: "Eve's, Fay's card", collectionId: world.ids.shared },
        })
      ).id,
    };
    await eve.ok(questionRoutes.create, {
      body: { name: "Inside Eve's", collectionId: made.eveCollection, query: world.orders() },
    });
    await fay.ok(questionRoutes.create, {
      body: { name: "Fay's, inside", collectionId: made.mixedCollection, query: world.orders() },
    });
    // Fay adds a question of her own to Eve's dashboard: it belongs to the dashboard.
    await addOwnedQuestion(fay, made.sharedDashboard, {
      name: "Fay's own card",
      query: world.orders(),
    });
    const elsewhere = (
      await admin.ok(collectionRoutes.create, {
        body: { name: "Elsewhere", parentId: world.ids.shared },
      })
    ).id;

    const kindOf = (thing: keyof typeof made): Kind =>
      thing.endsWith("Question")
        ? "question"
        : thing.endsWith("Dashboard")
          ? "dashboard"
          : "collection";
    const rows: [keyof typeof people, keyof typeof made, "own" | "elsewhere", number][] = [
      ["eve", "eveQuestion", "own", 200],
      ["fay", "eveQuestion", "own", 403],
      ["fay", "eveQuestion", "elsewhere", 200],
      ["admin", "eveQuestion", "own", 200],
      ["eve", "eveDashboard", "own", 200],
      ["fay", "eveDashboard", "own", 403],
      ["eve", "sharedDashboard", "own", 403],
      ["admin", "sharedDashboard", "own", 200],
      ["eve", "eveCollection", "own", 200],
      ["fay", "eveCollection", "own", 403],
      ["fay", "eveCollection", "elsewhere", 200],
      ["eve", "mixedCollection", "own", 403],
      ["admin", "mixedCollection", "own", 200],
    ];
    for (const [who, thing, where, expected] of rows) {
      const client = people[who];
      const kind = kindOf(thing);
      const id = made[thing];
      const to = where === "own" ? await own(client) : elsewhere;
      const account = await client.ok(
        routesOf[kind].movePreview as typeof collectionRoutes.movePreview,
        {
          params: { id },
          query: { to },
        },
      );
      const revision = await revisionOf(world.server, kind, id);
      const before = await admin.ok(routesOf[kind].get as typeof collectionRoutes.get, {
        params: { id },
      });
      const place =
        kind === "collection"
          ? (before as unknown as { parentId: string }).parentId
          : (before as unknown as { collectionId: string }).collectionId;
      const body = (target: string, at: number) =>
        kind === "collection"
          ? { revision: at, parentId: target }
          : { revision: at, collectionId: target };
      const moved = await client.call(
        routesOf[kind].move as typeof collectionRoutes.move,
        { params: { id }, body: body(to, revision) } as never,
      );
      expect({ who, thing, where, status: moved.status }).toEqual({
        who,
        thing,
        where,
        status: expected,
      });
      expect(account.allowed).toBe(moved.status === 200);
      expect(account.destination.theirOwn).toBe(where === "own");
      if (moved.status === 403) {
        expect(moved.body).toMatchObject({
          error: {
            message: "Only the person who made it or an administrator can make this private.",
          },
        });
        expect(account.refusal).toBe(
          "Only the person who made it or an administrator can make this private.",
        );
      }
      if (moved.status === 200) {
        await admin.ok(
          routesOf[kind].move as typeof collectionRoutes.move,
          { params: { id }, body: body(place, await revisionOf(world.server, kind, id)) } as never,
        );
      }
    }
    // Putting a colleague's work in the trash stays as it was: the trash is where others find it.
    await fay.ok(questionRoutes.trash, {
      params: { id: made.eveQuestion },
      body: { revision: await revisionOf(world.server, "question", made.eveQuestion) },
    });
  });
});
