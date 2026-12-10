import {
  collectionRoutes,
  type DataAudience,
  dashboardRoutes,
  EVERYONE_GROUP_ID,
  newId,
  permissionRoutes,
  questionRoutes,
  ROOT_COLLECTION_ID,
} from "@novi/core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { makeGroup, type TestClient } from "./support/server.ts";
import { buildWorld, type World } from "./support/world.ts";

/**
 * Of those who can open a thing where it is or would go, who can also see
 * its data: the server's account behind Share's "Everyone can open this
 * question, but only Analysts can see its data." Decided in the access
 * module, with each group judged as a member of it alone would be (its
 * grants and Everyone's). A group is named only where the person asking may
 * otherwise know it by name.
 *
 * Only data the person asking may see is spoken of: of a question whose
 * data they may not see, nothing is said, as for one on a data source that
 * does not exist.
 *
 * The world (`support/world.ts`): Everyone sees Shop but not its `hr`
 * schema; Analysts build on all of it, with SQL; Sales build on `orders`,
 * limited by a row policy. Shared is open to everyone, Finance to
 * Analysts, Sales team to Sales. Here Payroll, in no collection's
 * audience, also sees `hr`, without SQL.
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
  const payroll = await makeGroup(world.admin, "Payroll");
  const data = await world.admin.ok(permissionRoutes.data, { params: { id: world.ids.source } });
  await world.admin.ok(permissionRoutes.replaceData, {
    params: { id: world.ids.source },
    body: {
      revision: data.revision,
      grants: [
        ...data.grants,
        {
          groupId: payroll,
          datasourceId: world.ids.source,
          scope: { kind: "schema", schema: "hr" },
          level: "view",
        },
      ],
    },
  });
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
    // [who asks, what, kind, the thing, where to, what they are told]
    ["the administrator", "orders, which everyone sees", "question", "orders", "shared", null],
    [
      "the administrator",
      "salaries, which Analysts and Payroll see",
      "question",
      "salaries",
      "shared",
      only(["Analysts", "Payroll"]),
    ],
    [
      "an analyst, who may not know Payroll by name",
      "salaries",
      "question",
      "salaries",
      "shared",
      only(["Analysts"], true),
    ],
    [
      "an analyst, where Analysts and Sales can open it",
      "salaries",
      "question",
      "salaries",
      "both",
      only(["Analysts"]),
    ],
    [
      "the administrator, where no group that can open it sees the data",
      "salaries",
      "question",
      "salaries",
      "salesOnly",
      only([]),
    ],
    [
      "the viewer, who may not see the data of salaries",
      "salaries",
      "question",
      "salaries",
      "shared",
      null,
    ],
    [
      "a seller, who may not see the data of salaries",
      "salaries",
      "question",
      "salaries",
      "both",
      null,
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
    [
      "an analyst",
      "the dashboard, two of whose cards everyone cannot see",
      "dashboard",
      "dashboard",
      "shared",
      only(["Analysts"], false, 2),
    ],
    [
      "the viewer, who sees the data of its orders card alone",
      "the dashboard",
      "dashboard",
      "dashboard",
      "shared",
      null,
    ],
  ] as const)("%s, previewing %s", async (who, _what, kind, thing, to, expected) => {
    const client = who.startsWith("the administrator")
      ? world.admin
      : who.startsWith("the viewer")
        ? world.viewer
        : who.startsWith("an analyst")
          ? world.analyst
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

describe("of a dashboard's cards, what the person asking sees", () => {
  let other: World;
  /** In Shared: orders, Payroll (in Finance, which the seller may not open), and salaries. */
  let board: string;
  let payroll: string;

  beforeAll(async () => {
    other = await buildWorld();
    const { admin, ids } = other;
    // Sales may see hr too, so the seller could see Payroll's data if they could open Finance.
    const data = await admin.ok(permissionRoutes.data, { params: { id: ids.source } });
    await admin.ok(permissionRoutes.replaceData, {
      params: { id: ids.source },
      body: {
        revision: data.revision,
        grants: [
          ...data.grants,
          {
            groupId: ids.sales,
            datasourceId: ids.source,
            scope: { kind: "schema", schema: "hr" },
            level: "view",
          },
        ],
      },
    });
    payroll = (
      await admin.ok(questionRoutes.create, {
        body: { name: "Payroll", collectionId: ids.finance, query: other.table("salaries") },
      })
    ).id;
    const made = await admin.ok(dashboardRoutes.create, {
      body: { name: "Board", collectionId: ids.shared },
    });
    board = made.id;
    const card = (questionId: string, x: number) => ({
      id: newId(),
      tabId: null,
      kind: "question" as const,
      questionId,
      x,
      y: 0,
      w: 6,
      h: 4,
      overrides: {},
      wiring: [],
    });
    await admin.ok(dashboardRoutes.save, {
      params: { id: board },
      body: {
        revision: made.revision,
        name: "Board",
        description: null,
        parameters: [],
        tabs: [],
        cards: [card(ids.ordersQuestion, 0), card(payroll, 6), card(ids.salariesQuestion, 12)],
      },
    });
  }, 120_000);
  afterAll(() => other.server.stop());

  it("speaks of the cards the dashboard shows them as available, and counts only those", async () => {
    const read = await other.seller.ok(dashboardRoutes.get, { params: { id: board } });
    const shown = read.cards.flatMap((each) =>
      each.kind === "question" ? [[each.questionId, each.question.available] as const] : [],
    );
    expect(shown).toEqual([
      [other.ids.ordersQuestion, true],
      [payroll, false],
      [other.ids.salariesQuestion, true],
    ]);
    // Of what the seller sees, salaries alone is hidden from some who can open Shared; Payroll,
    // which they may not open, is neither judged nor counted.
    const sellers = await other.seller.ok(dashboardRoutes.movePreview, {
      params: { id: board },
      query: { to: other.ids.shared },
    });
    expect(sellers.data).toEqual({
      groups: [{ id: expect.any(String), name: "Sales" }],
      others: true,
      questions: 1,
    });
    // An analyst, who may open Finance, is told of both.
    const analysts = await other.analyst.ok(dashboardRoutes.movePreview, {
      params: { id: board },
      query: { to: other.ids.shared },
    });
    expect(analysts.data).toEqual({
      groups: [{ id: expect.any(String), name: "Analysts" }],
      others: true,
      questions: 2,
    });
  });

  it("says nothing of a question in a collection they may not open, previewed alone", async () => {
    // A board whose one card the seller may not open: nothing is said of its data.
    const made = await other.admin.ok(dashboardRoutes.create, {
      body: { name: "Payroll board", collectionId: other.ids.shared },
    });
    await other.admin.ok(dashboardRoutes.save, {
      params: { id: made.id },
      body: {
        revision: made.revision,
        name: "Payroll board",
        description: null,
        parameters: [],
        tabs: [],
        cards: [
          {
            id: newId(),
            tabId: null,
            kind: "question",
            questionId: payroll,
            x: 0,
            y: 0,
            w: 6,
            h: 4,
            overrides: {},
            wiring: [],
          },
        ],
      },
    });
    const preview = await other.seller.ok(dashboardRoutes.movePreview, {
      params: { id: made.id },
      query: { to: other.ids.shared },
    });
    expect(preview.data).toBeNull();
  });
});
