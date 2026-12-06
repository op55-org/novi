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
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { addOwnedQuestion, documentOf } from "./support/dashboards.ts";
import { makeGroup, revisionOf, type TestClient } from "./support/server.ts";
import { buildWorld, type World } from "./support/world.ts";

/**
 * What `actions` says a person may do to a collection, dashboard, or
 * question, against what the routes then do, for each kind of person and
 * each place a thing can be. Each action is tried for real and undone by an
 * administrator; any difference between what was said and what was done
 * is a failure.
 */

type Kind = "collection" | "dashboard" | "question";
type Action = keyof ContentActions;
const ACTIONS: Action[] = ["rename", "edit", "move", "trash", "restore"];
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
  beforeAll(async () => {
    world = await buildWorld();
  });
  afterAll(() => world.server.stop());

  it("agrees for every person, on everything, everywhere it can be", async () => {
    const admin = world.admin;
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

    const undoFailures: string[] = [];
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
        if (undone.status !== 200) undoFailures.push(`${action} of ${item.label}`);
      }
      return status;
    };

    const disagreements: string[] = [];
    let rows = 0;
    const row = async (who: string, client: TestClient, item: Thing) => {
      const actions = await said(client, item);
      const differs: string[] = [];
      for (const action of ACTIONS) {
        const status = await attempt(client, item, action);
        const done = status === 200;
        // What a person cannot read offers nothing, and nothing of it may be done.
        if ((actions?.[action] ?? false) !== done) differs.push(`${action} (${status})`);
      }
      rows++;
      if (differs.length > 0) disagreements.push(`${who} / ${item.label}: ${differs.join(", ")}`);
    };
    for (const item of things) for (const { who, client } of people) await row(who, client, item);
    for (const item of personalThings) {
      for (const { who, client } of personalPeople) await row(who, client, item);
    }
    for (const item of rootThings) {
      for (const { who, client } of rootPeople) await row(who, client, item);
    }
    expect(disagreements).toEqual([]);
    expect(undoFailures).toEqual([]);
    expect(rows).toBe(things.length * people.length + personalThings.length * 3 + 3);

    // Rows the rules this table holds are written for.
    const actionsOf = async (client: TestClient, kind: Kind, id: string) =>
      (await client.ok(routesOf[kind].get as typeof collectionRoutes.get, { params: { id } }))
        .actions;
    // A collection holding one its mover may not edit stays where it is.
    expect(await actionsOf(E.client, "collection", H.id)).toEqual({
      rename: true,
      edit: true,
      move: false,
      trash: false,
      restore: false,
    });
    // A dashboard's own question is changed only through its dashboard.
    for (const own of [O.id, Ot.id, Od.id]) {
      expect(await actionsOf(admin, "question", own)).toEqual({
        rename: false,
        edit: false,
        move: false,
        trash: false,
        restore: false,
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
