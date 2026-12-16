import {
  attr,
  authRoutes,
  call,
  col,
  collectionRoutes,
  type DataGrant,
  dashboardRoutes,
  EVERYONE_GROUP_ID,
  lit,
  meRoutes,
  metadataRoutes,
  permissionRoutes,
  type Query,
  questionRoutes,
  ROOT_COLLECTION_ID,
} from "@novi/core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { changePerson, type TestClient } from "./support/server.ts";
import { readField } from "./support/tables.ts";
import { buildWorld, type World } from "./support/world.ts";

let world: World;

beforeAll(async () => {
  world = await buildWorld();
});
afterAll(() => world.server.stop());

type Who = "admin" | "analyst" | "seller" | "viewer";
const as = (who: Who): TestClient => world[who];

/** Calls a route as someone and reports `allowed`, or the error code it was refused with. */
async function outcome(
  who: Who,
  run: (client: TestClient) => Promise<{ status: number; body: unknown }>,
): Promise<string> {
  const result = await run(as(who));
  if (result.status === 200) return "allowed";
  return (result.body as { error: { code: string } }).error.code;
}

describe("collections", () => {
  const cases: [
    Who,
    "view" | "edit",
    "root" | "shared" | "finance" | "salesTeam" | "viewerPersonal",
    string,
  ][] = [
    ["admin", "edit", "finance", "allowed"],
    ["admin", "view", "viewerPersonal", "allowed"],
    ["analyst", "edit", "shared", "allowed"],
    ["analyst", "view", "finance", "allowed"],
    ["analyst", "edit", "finance", "forbidden"],
    ["analyst", "view", "salesTeam", "allowed"],
    ["analyst", "view", "viewerPersonal", "not-found"],
    ["seller", "view", "shared", "allowed"],
    ["seller", "edit", "shared", "forbidden"],
    ["seller", "edit", "salesTeam", "allowed"],
    ["seller", "view", "finance", "not-found"],
    ["viewer", "view", "root", "allowed"],
    ["viewer", "view", "shared", "allowed"],
    ["viewer", "edit", "root", "forbidden"],
    ["viewer", "view", "finance", "not-found"],
    ["viewer", "view", "salesTeam", "not-found"],
    ["viewer", "edit", "viewerPersonal", "allowed"],
  ];
  it.each(cases)("%s may %s %s: %s", async (who, action, place, expected) => {
    const id = place === "root" ? ROOT_COLLECTION_ID : world.ids[place];
    const result = await outcome(who, (client) =>
      action === "view"
        ? client.call(collectionRoutes.items, { params: { id } })
        : client.call(collectionRoutes.create, { body: { name: `By ${who}`, parentId: id } }),
    );
    expect(result).toBe(expected);
  });

  it("answers listings with what each person may do", async () => {
    const asViewer = await world.viewer.ok(collectionRoutes.items, {
      params: { id: ROOT_COLLECTION_ID },
    });
    expect(asViewer.items.map((item) => item.name)).toEqual(["Shared"]);
    expect(asViewer.items.every((item) => !item.actions.edit && !item.actions.rename)).toBe(true);
    const asAnalyst = await world.analyst.ok(collectionRoutes.items, {
      params: { id: ROOT_COLLECTION_ID },
    });
    expect(asAnalyst.items.map((item) => [item.name, item.actions.edit])).toEqual(
      expect.arrayContaining([
        ["Finance", false],
        ["Shared", true],
        ["Sales team", true],
      ]),
    );
  });
});

describe("questions", () => {
  type Target =
    | "ordersQuestion"
    | "salariesQuestion"
    | "nativeQuestion"
    | "viaQuestion"
    | "financeQuestion";
  const see: [Who, Target, string][] = [
    ["admin", "salariesQuestion", "allowed"],
    ["admin", "nativeQuestion", "allowed"],
    ["analyst", "salariesQuestion", "allowed"],
    ["analyst", "nativeQuestion", "allowed"],
    ["analyst", "financeQuestion", "allowed"],
    // Everyone sees saved questions on the source, but not the hr schema.
    ["viewer", "ordersQuestion", "allowed"],
    ["viewer", "viaQuestion", "allowed"],
    ["viewer", "salariesQuestion", "forbidden"],
    // A native question needs the whole source, which hr's `none` lowers.
    ["viewer", "nativeQuestion", "forbidden"],
    // Finance is closed to Everyone: content access is needed as well as data, and one
    // that may not be seen answers as one that does not exist.
    ["viewer", "financeQuestion", "not-found"],
    ["seller", "ordersQuestion", "allowed"],
    ["seller", "nativeQuestion", "forbidden"],
  ];
  it.each(see)("%s may see %s: %s", async (who, target, expected) => {
    expect(
      await outcome(who, (client) =>
        client.call(questionRoutes.get, { params: { id: world.ids[target] } }),
      ),
    ).toBe(expected);
  });

  it("says what each person may do with a question", async () => {
    const asViewer = await world.viewer.ok(questionRoutes.get, {
      params: { id: world.ids.ordersQuestion },
    });
    expect(asViewer).toMatchObject({ actions: { edit: false }, canEditQuery: false });
    const asAnalyst = await world.analyst.ok(questionRoutes.get, {
      params: { id: world.ids.ordersQuestion },
    });
    expect(asAnalyst).toMatchObject({ actions: { edit: true }, canEditQuery: true });
    const finance = await world.analyst.ok(questionRoutes.get, {
      params: { id: world.ids.financeQuestion },
    });
    expect(finance).toMatchObject({ actions: { edit: false }, canEditQuery: false });
  });

  const build: [
    Who,
    "shared" | "salesTeam" | "viewerPersonal",
    "orders" | "customers" | "salaries" | "native",
    string,
  ][] = [
    ["analyst", "shared", "salaries", "allowed"],
    ["analyst", "shared", "native", "allowed"],
    // Content access without data access.
    ["seller", "salesTeam", "customers", "forbidden"],
    ["seller", "salesTeam", "orders", "allowed"],
    ["seller", "salesTeam", "native", "forbidden"],
    // Data access without content access.
    ["seller", "shared", "orders", "forbidden"],
    // `view` on data shows saved questions; building needs `query`.
    ["viewer", "viewerPersonal", "orders", "forbidden"],
    ["admin", "viewerPersonal", "native", "allowed"],
  ];
  it.each(build)("%s may save in %s a question on %s: %s", async (who, place, read, expected) => {
    const query: Query = read === "native" ? world.native("select 2") : world.table(read);
    expect(
      await outcome(who, (client) =>
        client.call(questionRoutes.create, {
          body: { name: `${who} on ${read}`, collectionId: world.ids[place], query },
        }),
      ),
    ).toBe(expected);
  });

  it("refuses a query change without data access, but allows a rename with content access", async () => {
    const created = await world.seller.ok(questionRoutes.create, {
      body: { name: "My orders", collectionId: world.ids.salesTeam, query: world.orders() },
    });
    await world.seller.fails(
      questionRoutes.update,
      {
        params: { id: created.id },
        body: { revision: created.revision, query: world.table("customers") },
      },
      "forbidden",
    );
    const renamed = await world.seller.ok(questionRoutes.update, {
      params: { id: created.id },
      body: { revision: created.revision, name: "Orders in EMEA" },
    });
    expect(renamed.name).toBe("Orders in EMEA");
    // The analyst may see Sales team (it inherits the root) and edit there, and query everything.
    const changed = await world.analyst.ok(questionRoutes.update, {
      params: { id: created.id },
      body: { revision: renamed.revision, query: world.table("customers") },
    });
    expect(changed.revision).toBe(3);
  });

  it("follows foreign keys when deciding what a query reads", async () => {
    const via: Query = {
      ...world.orders(),
      stages: [{ breakouts: [{ name: "salary", expr: col("amount", { via: ["customer_id"] }) }] }],
    };
    // customer_id leads to customers, which the seller may only view: building on it is refused.
    await world.seller.fails(
      questionRoutes.create,
      {
        body: {
          name: "Customer names",
          collectionId: world.ids.salesTeam,
          query: {
            ...world.orders(),
            stages: [{ breakouts: [{ name: "n", expr: col("name", { via: ["customer_id"] }) }] }],
          },
        },
      },
      "forbidden",
    );
    // A path through a column that is not a key cannot be followed, so it is refused,
    // with the broken part marked.
    const broken = await world.seller.fails(
      questionRoutes.create,
      {
        body: {
          name: "Broken",
          collectionId: world.ids.salesTeam,
          query: {
            ...via,
            stages: [{ breakouts: [{ name: "x", expr: col("name", { via: ["total"] }) }] }],
          },
        },
      },
      "invalid-query",
    );
    expect(broken.details?.diagnostics).toEqual([
      expect.objectContaining({ path: "stages[0].breakouts[0].expr", code: "unknown-foreign-key" }),
    ]);
  });

  it("judges a question built on a question by what that one reads", async () => {
    const onSalaries: Query = {
      ...world.orders(),
      source: { type: "question", questionId: world.ids.salariesQuestion },
    };
    await world.seller.fails(
      questionRoutes.create,
      { body: { name: "Nested", collectionId: world.ids.salesTeam, query: onSalaries } },
      "forbidden",
    );
    const onOrders: Query = {
      ...world.orders(),
      source: { type: "question", questionId: world.ids.ordersQuestion },
    };
    // Orders is queryable by Sales (with its policy), and the question is visible to them.
    await world.seller.ok(questionRoutes.create, {
      body: { name: "Nested orders", collectionId: world.ids.salesTeam, query: onOrders },
    });
  });
});

describe("dashboards", () => {
  it("shows each card's question only to those who may see it", async () => {
    const asViewer = await world.viewer.ok(dashboardRoutes.get, {
      params: { id: world.ids.dashboard },
    });
    const cards = asViewer.cards.filter((card) => card.kind === "question");
    const byQuestion = new Map(cards.map((card) => [card.questionId, card]));
    expect(byQuestion.get(world.ids.ordersQuestion)).toMatchObject({
      question: { available: true, name: "Orders by region" },
      overrides: { title: expect.any(String) },
      wiring: [expect.objectContaining({ parameterId: "region" })],
    });
    for (const hidden of [world.ids.salariesQuestion, world.ids.nativeQuestion]) {
      const card = byQuestion.get(hidden);
      expect(card).toMatchObject({ question: { available: false }, overrides: {}, wiring: [] });
    }
    const text = JSON.stringify(asViewer);
    expect(text).not.toContain("Salaries");
    expect(text).not.toContain("Raw SQL");
    expect(text).not.toContain("select 1");
    expect(asViewer.actions.edit).toBe(false);

    const asAnalyst = await world.analyst.ok(dashboardRoutes.get, {
      params: { id: world.ids.dashboard },
    });
    expect(
      asAnalyst.cards.filter((card) => card.kind === "question" && card.question.available),
    ).toHaveLength(3);
    expect(asAnalyst.actions.edit).toBe(true);
  });

  it("is closed to those without view on its collection", async () => {
    const finance = await world.admin.ok(dashboardRoutes.create, {
      body: { name: "Finance board", collectionId: world.ids.finance },
    });
    await world.viewer.fails(dashboardRoutes.get, { params: { id: finance.id } }, "not-found");
    await world.analyst.ok(dashboardRoutes.get, { params: { id: finance.id } });
    await world.analyst.fails(
      dashboardRoutes.save,
      {
        params: { id: finance.id },
        body: { revision: 1, name: "Mine", description: null, parameters: [], tabs: [], cards: [] },
      },
      "forbidden",
    );
  });
});

it("identifies only the access that decides this person's answer", async () => {
  const { admin, ids } = world;
  const params = { id: ids.source };
  const key = async (who: Who) =>
    (await as(who).ok(metadataRoutes.table, { params: { id: ids.orders } })).accessKey;
  const grants = async () => admin.ok(permissionRoutes.data, { params });
  const original = await grants();
  const replace = async (grantsNow: DataGrant[]) => {
    await admin.ok(permissionRoutes.replaceData, {
      params,
      body: { revision: (await grants()).revision, grants: grantsNow },
    });
  };
  const table = await admin.ok(metadataRoutes.table, { params: { id: ids.orders } });
  const field = table.fields.find((field) => field.name === "region");
  if (!field) throw new Error("Orders needs its region");
  const setField = async (visibility: "hidden" | "visible") =>
    admin.ok(metadataRoutes.updateField, {
      params: { id: field.id },
      body: { expected: await readField(admin, ids.source, field.id), visibility },
    });
  const everyone = original.grants.filter((grant) => grant.groupId !== ids.sales);
  const limited: DataGrant[] = [
    ...original.grants,
    {
      groupId: EVERYONE_GROUP_ID,
      datasourceId: ids.source,
      scope: { kind: "table", tableId: ids.orders },
      level: "none",
    },
  ];
  const cases: [string, () => Promise<unknown>, Who[]][] = [
    ["effective grant narrowed", () => replace(everyone), ["seller"]],
    ["group gives query, policy lifted", () => replace(original.grants), ["seller"]],
    [
      "attribute of a lifted policy",
      () => changePerson(admin, ids.seller, { attributes: { region: "EU" } }),
      [],
    ],
    ["effective policy", () => replace(limited), ["seller"]],
    [
      "unused attribute",
      () => changePerson(admin, ids.seller, { attributes: { region: "EU", team: "A" } }),
      [],
    ],
    [
      "used attribute",
      () => changePerson(admin, ids.seller, { attributes: { region: "EMEA" } }),
      ["seller"],
    ],
    [
      "different restriction",
      () =>
        replace(
          limited.map((grant) =>
            grant.groupId === ids.sales
              ? { ...grant, rowPolicy: call("=", [col("region"), lit("EU")]) }
              : grant,
          ),
        ),
      ["seller"],
    ],
    ["policy lifted", () => replace(original.grants), ["seller"]],
    ["group left", () => changePerson(admin, ids.seller, { groupIds: [] }), ["seller"]],
    ["field hidden", () => setField("hidden"), ["seller", "analyst", "admin"]],
  ];
  const people: Who[] = ["seller", "analyst", "admin"];
  const read = () => Promise.all(people.map(key));
  try {
    let before = await read();
    expect(new Set(before).size).toBe(people.length);
    for (const [change, act, moved] of cases) {
      await act();
      const after = await read();
      expect(
        people.filter((_, i) => before[i] !== after[i]),
        change,
      ).toEqual(moved);
      before = after;
    }
  } finally {
    await changePerson(admin, ids.seller, {
      groupIds: [ids.sales],
      attributes: { region: "EMEA" },
    });
    await replace(original.grants);
    await setField("visible");
  }
});

describe("data permissions", () => {
  it("refuses grants that do not fit the source", async () => {
    const current = await world.admin.ok(permissionRoutes.data, {
      params: { id: world.ids.source },
    });
    const base = {
      datasourceId: world.ids.source,
      scope: { kind: "table" as const, tableId: world.ids.orders },
    };
    const replace = (grants: unknown[]) =>
      world.admin.call(permissionRoutes.replaceData, {
        params: { id: world.ids.source },
        // Deliberately malformed grants: the server must refuse them.
        body: { revision: current.revision, grants: grants as unknown as DataGrant[] },
      });
    const codes = async (grants: unknown[]) =>
      ((await replace(grants)).body as { error: { code: string; message: string } }).error;
    expect(
      (
        await codes([
          {
            ...base,
            groupId: world.ids.sales,
            level: "view",
            rowPolicy: call("=", [col("missing"), attr("region")]),
          },
        ])
      ).message,
    ).toMatch(/does not have/);
    expect(
      (
        await codes([
          {
            ...base,
            groupId: world.ids.sales,
            level: "view",
            rowPolicy: call("=", [col("name", { via: ["customer_id"] }), lit("x")]),
          },
        ])
      ).message,
    ).toMatch(/own columns/);
    expect(
      (
        await codes([
          {
            ...base,
            groupId: world.ids.sales,
            level: "view",
            scope: { kind: "source" },
            rowPolicy: call("=", [col("region"), lit("x")]),
          },
        ])
      ).code,
    ).toBe("invalid-request");
    expect(
      (
        await codes([
          {
            ...base,
            groupId: world.ids.sales,
            level: "view",
            scope: { kind: "table", tableId: world.ids.source },
          },
        ])
      ).message,
    ).toMatch(/not in this data source/);
    expect(
      (
        await codes([
          { ...base, groupId: world.ids.sales, level: "view" },
          { ...base, groupId: world.ids.sales, level: "query" },
        ])
      ).message,
    ).toMatch(/two grants/);
    expect(
      (await codes([{ ...base, groupId: "00000000-0000-7000-8000-000000000002", level: "view" }]))
        .message,
    ).toMatch(/Administrators/);
  });

  it("refuses a replace over a newer revision", async () => {
    const current = await world.admin.ok(permissionRoutes.data, {
      params: { id: world.ids.source },
    });
    await world.admin.fails(
      permissionRoutes.replaceData,
      {
        params: { id: world.ids.source },
        body: { revision: current.revision - 1, grants: current.grants },
      },
      "conflict",
    );
    const content = await world.admin.ok(permissionRoutes.content, {});
    await world.admin.fails(
      permissionRoutes.replaceContent,
      { body: { revision: content.revision + 5, grants: content.grants } },
      "conflict",
    );
  });

  it("refuses content grants on personal collections", async () => {
    const content = await world.admin.ok(permissionRoutes.content, {});
    await world.admin.fails(
      permissionRoutes.replaceContent,
      {
        body: {
          revision: content.revision,
          grants: [
            ...content.grants,
            { groupId: EVERYONE_GROUP_ID, collectionId: world.ids.viewerPersonal, level: "view" },
          ],
        },
      },
      "invalid-request",
    );
  });

  it("explains a person's access and reports policies other grants lift", async () => {
    const before = await world.admin.ok(permissionRoutes.explain, {
      params: { id: world.ids.source, userId: world.ids.seller },
    });
    const orders = before.tables.find((table) => table.tableId === world.ids.orders)!;
    // Sales lets them build; Everyone gives orders unrestricted (view), so the Sales policy
    // limits nothing. Each part names the group behind it.
    expect(orders).toMatchObject({ level: "query", rows: "all" });
    expect(orders.levelBy.map((group) => group.name)).toEqual(["Sales"]);
    expect(orders.rowsBy.map((group) => group.name)).toEqual(["Everyone"]);
    expect(before.tables.find((table) => table.tableId === world.ids.salaries)).toMatchObject({
      level: "none",
      rows: "none",
    });
    expect(before.source).toEqual({ level: "none", native: false });

    const data = await world.admin.ok(permissionRoutes.data, { params: { id: world.ids.source } });
    // Everyone (view) and Analysts (query on the source) both give orders without a policy.
    expect(data.liftedPolicies).toEqual([
      {
        groupId: world.ids.sales,
        tableId: world.ids.orders,
        liftedBy: [
          { id: EVERYONE_GROUP_ID, name: "Everyone" },
          { id: world.ids.analysts, name: "Analysts" },
        ],
      },
    ]);

    await world.admin.ok(permissionRoutes.replaceData, {
      params: { id: world.ids.source },
      body: {
        revision: data.revision,
        grants: [
          ...data.grants,
          {
            groupId: EVERYONE_GROUP_ID,
            datasourceId: world.ids.source,
            scope: { kind: "table", tableId: world.ids.orders },
            level: "none",
          },
        ],
      },
    });
    const after = await world.admin.ok(permissionRoutes.explain, {
      params: { id: world.ids.source, userId: world.ids.seller },
    });
    const limited = after.tables.find((table) => table.tableId === world.ids.orders)!;
    expect(limited).toMatchObject({ level: "query", rows: "limited" });
    expect(limited.levelBy.map((group) => group.name)).toEqual(["Sales"]);
    expect(limited.rowsBy.map((group) => group.name)).toEqual(["Sales"]);
    // Each route that tells the seller of orders says the same of their access to it.
    const limitedAccess = { level: "query", rowsLimited: true };
    const one = await world.seller.ok(metadataRoutes.table, { params: { id: world.ids.orders } });
    expect(one.access).toEqual(limitedAccess);
    const withFields = await world.seller.ok(metadataRoutes.tableFields, {
      params: { id: world.ids.source },
      body: { tableIds: [world.ids.orders] },
    });
    expect(withFields.tables.map((table) => table.access)).toEqual([limitedAccess]);
    const listed = await world.seller.ok(metadataRoutes.tableList, {
      params: { id: world.ids.source },
      query: {},
    });
    expect(listed.tables.find((table) => table.id === world.ids.orders)?.access).toEqual(
      limitedAccess,
    );
    // The viewer no longer sees orders, so the orders question is closed to them.
    await world.viewer.fails(
      questionRoutes.get,
      { params: { id: world.ids.ordersQuestion } },
      "forbidden",
    );

    const asAdmin = await world.admin.ok(permissionRoutes.explain, {
      params: { id: world.ids.source, userId: (await world.admin.me()).user.id },
    });
    expect(asAdmin.user).toMatchObject({ isAdmin: true, active: true });
    expect(asAdmin.tables.every((table) => table.level === "query" && table.rows === "all")).toBe(
      true,
    );
  });

  it("says a deactivated person can use nothing their groups give", async () => {
    const pat = await world.server.addUser(world.admin, {
      email: "pat@example.com",
      name: "Pat Analyst",
      groupIds: [world.ids.analysts],
    });
    const id = (await pat.me()).user.id;
    await changePerson(world.admin, id, { active: false });
    const explained = await world.admin.ok(permissionRoutes.explain, {
      params: { id: world.ids.source, userId: id },
    });
    // What Analysts give is listed, and said to be out of their reach.
    expect(explained.user.active).toBe(false);
    expect(explained.source).toEqual({ level: "query", native: true });
    await pat.fails(meRoutes.get, {}, "unauthenticated");
    await world.server
      .client()
      .fails(
        authRoutes.signIn,
        { body: { email: "pat@example.com", password: "a good password" } },
        "unauthenticated",
      );
  });

  it("keeps the permissions screens to administrators", async () => {
    await world.analyst.fails(permissionRoutes.content, {}, "forbidden");
    await world.analyst.fails(
      permissionRoutes.data,
      { params: { id: world.ids.source } },
      "forbidden",
    );
    await world.analyst.fails(
      permissionRoutes.explain,
      { params: { id: world.ids.source, userId: world.ids.analyst } },
      "forbidden",
    );
    await world.server.client().fails(permissionRoutes.content, {}, "unauthenticated");
  });
});
