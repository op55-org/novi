import {
  collectionRoutes,
  type DataAudience,
  dashboardRoutes,
  EVERYONE_GROUP_ID,
  permissionRoutes,
  questionRoutes,
  ROOT_COLLECTION_ID,
} from "@novi/core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { TestClient } from "./support/server.ts";
import { buildWorld, type World } from "./support/world.ts";

/**
 * Of those who can open a thing where it is or would go, who can also see
 * its data: the server's account behind Share's "Everyone can open this
 * question, but only Analysts can see its data." Decided in the access
 * module, with each group judged as a member of it alone would be (its
 * grants and Everyone's). A group is named only where the person asking may
 * otherwise know it by name.
 *
 * The world (`support/world.ts`): Everyone sees Shop but not its `hr`
 * schema; Analysts build on all of it, with SQL; Sales build on `orders`,
 * limited by a row policy. Shared is open to everyone, Finance to
 * Analysts, Sales team to Sales.
 */

let world: World;
/** Open to Analysts (through the root) and Sales, and to no one else. */
let both: string;
/** Open to Sales alone. */
let salesOnly: string;
/** In Shared, built on a question in the viewer's own items. */
let builtOnPersonal: string;

beforeAll(async () => {
  world = await buildWorld();
  both = (
    await world.admin.ok(collectionRoutes.create, {
      body: { name: "Analysts and Sales", parentId: ROOT_COLLECTION_ID },
    })
  ).id;
  salesOnly = (
    await world.admin.ok(collectionRoutes.create, {
      body: { name: "Sales only", parentId: ROOT_COLLECTION_ID },
    })
  ).id;
  const content = await world.admin.ok(permissionRoutes.content, {});
  await world.admin.ok(permissionRoutes.replaceContent, {
    body: {
      revision: content.revision,
      grants: [
        ...content.grants,
        { groupId: EVERYONE_GROUP_ID, collectionId: both, level: "none" },
        { groupId: world.ids.sales, collectionId: both, level: "view" },
        { groupId: EVERYONE_GROUP_ID, collectionId: salesOnly, level: "none" },
        { groupId: world.ids.analysts, collectionId: salesOnly, level: "none" },
        { groupId: world.ids.sales, collectionId: salesOnly, level: "view" },
      ],
    },
  });
  const personal = await world.admin.ok(questionRoutes.create, {
    body: { name: "Vic's orders", collectionId: world.ids.viewerPersonal, query: world.orders() },
  });
  builtOnPersonal = (
    await world.admin.ok(questionRoutes.create, {
      body: {
        name: "On Vic's orders",
        collectionId: world.ids.shared,
        query: { ...world.orders(), source: { type: "question", questionId: personal.id } },
      },
    })
  ).id;
}, 120_000);
afterAll(() => world.server.stop());

type Kind = "question" | "dashboard";
const routesOf = { question: questionRoutes, dashboard: dashboardRoutes } as const;

async function dataSeen(
  client: TestClient,
  kind: Kind,
  id: string,
  to: string,
): Promise<DataAudience | null> {
  const preview = await client.ok(routesOf[kind].movePreview as typeof questionRoutes.movePreview, {
    params: { id },
    query: { to },
  });
  return preview.data;
}

const only = (names: string[], others = false, questions = 1): DataAudience => ({
  groups: names.map((name) => ({ id: expect.any(String), name })),
  others,
  questions,
});

describe("who of those who can open a thing can see its data", () => {
  it.each([
    // [who asks, what, where to, what they read]
    ["the administrator", "orders, which everyone sees", "question", "orders", "shared", null],
    [
      "the administrator",
      "salaries, which only Analysts see",
      "question",
      "salaries",
      "shared",
      only(["Analysts"]),
    ],
    [
      "the viewer, who may not know Analysts by name",
      "salaries",
      "question",
      "salaries",
      "shared",
      only([], true),
    ],
    [
      "a seller, who knows Analysts as who can open the destination",
      "salaries",
      "question",
      "salaries",
      "both",
      only(["Analysts"]),
    ],
    [
      "a seller, whose group's row policy limits orders but not to nothing",
      "orders",
      "question",
      "orders",
      "salesOnly",
      null,
    ],
    [
      "a seller, where no group that can open it sees the data",
      "salaries",
      "question",
      "salaries",
      "salesOnly",
      only([]),
    ],
    [
      "the administrator",
      "a question built on one in someone's own items",
      "question",
      "builtOnPersonal",
      "shared",
      only([]),
    ],
    [
      "the administrator",
      "salaries, into someone's own items",
      "question",
      "salaries",
      "viewerPersonal",
      null,
    ],
    [
      "the administrator",
      "the dashboard, where Analysts open it and see every card",
      "dashboard",
      "dashboard",
      "finance",
      null,
    ],
    [
      "the administrator",
      "the dashboard, two of whose cards everyone cannot see",
      "dashboard",
      "dashboard",
      "shared",
      only(["Analysts"], false, 2),
    ],
  ] as const)("%s, previewing %s", async (who, _what, kind, thing, to, expected) => {
    const client =
      who === "the administrator"
        ? world.admin
        : who.startsWith("the viewer")
          ? world.viewer
          : world.seller;
    const ids: Record<string, string> = {
      ...world.ids,
      orders: world.ids.ordersQuestion,
      salaries: world.ids.salariesQuestion,
      dashboard: world.ids.dashboard,
      builtOnPersonal,
      both,
      salesOnly,
    };
    const id = ids[thing];
    const destination = ids[to];
    if (id === undefined || destination === undefined) throw new Error("No such fixture.");
    expect(await dataSeen(client, kind, id, destination)).toEqual(expected);
  });

  it("says nothing of the data where the person may not see the destination", async () => {
    // The viewer may not open Finance: who can, and what they see, is not theirs to learn.
    const preview = await world.viewer.ok(questionRoutes.movePreview, {
      params: { id: world.ids.salariesQuestion },
      query: { to: world.ids.finance },
    });
    expect(preview.destination.audience).toBeNull();
    expect(preview.data).toBeNull();
  });

  it("refuses someone who may not see the thing, as for one that does not exist", async () => {
    await world.viewer.fails(
      questionRoutes.movePreview,
      { params: { id: world.ids.financeQuestion }, query: { to: world.ids.shared } },
      "not-found",
    );
  });

  it("says nothing of data for a collection's move", async () => {
    const preview = await world.admin.ok(collectionRoutes.movePreview, {
      params: { id: world.ids.finance },
      query: { to: world.ids.shared },
    });
    expect(preview.data).toBeNull();
  });
});
