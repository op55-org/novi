import {
  type CollectionSort,
  type CollectionSortDirection,
  collectionRoutes,
  dashboardRoutes,
  datasourceRoutes,
  EVERYONE_GROUP_ID,
  type Item,
  MAX_DASHBOARD_BYTES,
  MAX_QUESTION_BYTES,
  metadataRoutes,
  nameSortKey,
  newId,
  permissionRoutes,
  questionRoutes,
  searchRoutes,
  type TableName,
  trashRoutes,
  userRoutes,
} from "@novi/core";
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { questions } from "../src/db/schema.ts";
import { freshDatabase, hasPostgres, ON_REAL_SESSIONS } from "./support/postgres.ts";
import type { TestClient } from "./support/server.ts";
import { buildWorld, type World } from "./support/world.ts";

/**
 * Lists come a part at a time, from where the part before ended: search,
 * a collection's items, the trash, people, and a data source's tables. A
 * part holds the next things its reader may see, whatever lies between
 * them; the list ends when `nextCursor` is null, and following the cursors
 * gives every visible thing once, in order.
 */

/** Every item of a list, part by part, and the parts' sizes. */
async function everyPart<T>(
  read: (cursor: string | undefined) => Promise<{ items: T[]; nextCursor: string | null }>,
): Promise<{ items: T[]; sizes: number[] }> {
  const items: T[] = [];
  const sizes: number[] = [];
  let cursor: string | undefined;
  for (let guard = 0; guard < 100; guard++) {
    const part = await read(cursor);
    items.push(...part.items);
    sizes.push(part.items.length);
    if (part.nextCursor === null) return { items, sizes };
    cursor = part.nextCursor;
  }
  throw new Error("The list did not end.");
}

describe("lists read a part at a time", () => {
  let world: World;
  /** Questions the viewer may see, named to sort after many they may not. */
  const seen: string[] = [];

  beforeAll(async () => {
    world = await buildWorld();
    // 1,100 questions in Finance, which the viewer may not see, all matching "Report".
    const [template] = await world.server.services.db
      .select()
      .from(questions)
      .where(eq(questions.id, world.ids.financeQuestion));
    if (!template) throw new Error("No question to copy.");
    const rows = Array.from({ length: 1100 }, (_, index) => {
      const name = `Report ${String(index).padStart(4, "0")}`;
      return { ...template, id: newId(), name, sortKey: nameSortKey(name) };
    });
    for (let start = 0; start < rows.length; start += 200) {
      await world.server.services.db.insert(questions).values(rows.slice(start, start + 200));
    }
    for (const name of ["Report zz one", "Report zz two", "Report zz three"]) {
      const made = await world.admin.ok(questionRoutes.create, {
        body: { name, collectionId: world.ids.shared, query: world.orders() },
      });
      seen.push(made.id);
    }
  }, 120_000);
  afterAll(() => world.server.stop());

  it("never says nothing was found while candidates remain, and finds each once", async () => {
    const parts = await everyPart(async (cursor) =>
      world.viewer.ok(searchRoutes.search, {
        query: { q: "Report", limit: 2, ...(cursor ? { cursor } : {}) },
      }),
    );
    expect(parts.items.map((item) => item.name)).toEqual([
      "Report zz one",
      "Report zz three",
      "Report zz two",
    ]);
    // What the viewer may not see is never read: each part holds the next two of theirs.
    expect(parts.sizes).toEqual([2, 1]);
    // An analyst may see them all.
    const all = await everyPart(async (cursor) =>
      world.analyst.ok(searchRoutes.search, {
        query: { q: "Report", limit: 100, ...(cursor ? { cursor } : {}) },
      }),
    );
    expect(all.items).toHaveLength(1103);
    expect(new Set(all.items.map((item) => item.id)).size).toBe(1103);
  });

  it("gives a cursor that tells nothing of what it passed, good only in its list and for its person", async () => {
    const first = await world.viewer.ok(searchRoutes.search, { query: { q: "Report", limit: 1 } });
    expect(first.items.map((item) => item.name)).toEqual(["Report zz one"]);
    const cursor = first.nextCursor;
    if (cursor === null) throw new Error("The list ended.");
    // However it is read, it holds the name of nothing it passed.
    const readings = [cursor, ...cursor.split(".")].flatMap((text) => [
      text,
      Buffer.from(text, "base64url").toString("latin1"),
    ]);
    for (const reading of readings) expect(reading.toLowerCase()).not.toContain("report");

    // Nobody else goes on from it, it goes on in no other list, and a changed one is refused.
    await world.analyst.fails(
      searchRoutes.search,
      { query: { q: "Report", cursor } },
      "invalid-request",
    );
    await world.viewer.fails(
      collectionRoutes.items,
      { params: { id: world.ids.shared }, query: { cursor } },
      "invalid-request",
    );
    await world.viewer.fails(
      searchRoutes.search,
      { query: { q: "Repor", cursor } },
      "invalid-request",
    );
    const changed = `${cursor.slice(0, -2)}${cursor.endsWith("AA") ? "BB" : "AA"}`;
    await world.viewer.fails(
      searchRoutes.search,
      { query: { q: "Report", cursor: changed } },
      "invalid-request",
    );

    // The viewer goes on from it.
    const next = await world.viewer.ok(searchRoutes.search, {
      query: { q: "Report", limit: 2, cursor },
    });
    expect(next.items.map((item) => item.name)).toEqual(["Report zz three", "Report zz two"]);
  });

  it("ranks the name that is the words first, then names starting with them", async () => {
    const { items } = await world.analyst.ok(searchRoutes.search, {
      query: { q: "report zz two", limit: 5 },
    });
    expect(items[0]?.name).toBe("Report zz two");
  });

  it("pages a collection's items, collections first, then the others by name", async () => {
    for (const name of ["Beta", "Alpha"]) {
      await world.admin.ok(collectionRoutes.create, {
        body: { name, parentId: world.ids.shared },
      });
    }
    const parts = await everyPart(async (cursor) =>
      world.analyst.ok(collectionRoutes.items, {
        params: { id: world.ids.shared },
        query: { limit: 3, ...(cursor ? { cursor } : {}) },
      }),
    );
    const names = parts.items.map((item: Item) => `${item.type}:${item.name}`);
    expect(names.slice(0, 2)).toEqual(["collection:Alpha", "collection:Beta"]);
    const rest = parts.items.slice(2).map((item) => item.name.toLowerCase());
    expect(rest).toEqual([...rest].sort());
    expect(new Set(parts.items.map((item) => item.id)).size).toBe(parts.items.length);
    expect(parts.sizes.slice(0, -1).every((size) => size === 3)).toBe(true);
  });

  it("pages the trash, the most recently trashed first", async () => {
    for (const id of seen) {
      const { revision } = await world.admin.ok(questionRoutes.get, { params: { id } });
      await world.admin.ok(questionRoutes.trash, { params: { id }, body: { revision } });
      world.server.clock.advance(1000);
    }
    const parts = await everyPart(async (cursor) =>
      world.admin.ok(trashRoutes.list, { query: { limit: 2, ...(cursor ? { cursor } : {}) } }),
    );
    expect(parts.items.map((item) => item.id)).toEqual([...seen].reverse());
  });

  it("answers an empty trash at once, however much others put there", async () => {
    // 20,000 questions put in the trash in Shared, which the viewer may see and not restore.
    const names = Array.from({ length: 20_000 }, (_, index) => `Old report ${index + 1}`);
    await world.server.services.db.execute(sql`
      insert into questions (id, collection_id, name, sort_key, datasource_id, query_type, query,
        read_tables, reads_basis, built_on, depth, visualization, result_columns, revision, created_at, updated_at,
        archived_at)
      select gen_random_uuid(), q.collection_id, n.name, n.key, q.datasource_id, q.query_type,
        q.query, q.read_tables, q.reads_basis, q.built_on, q.depth, q.visualization, q.result_columns, 1, now(), now(),
        now() - (n.ordinality || ' seconds')::interval
      from questions q, unnest(${sql.param(names)}::text[],
        ${sql.param(names.map((name) => nameSortKey(name)))}::text[]) with ordinality as n(name, key, ordinality)
      where q.id = ${world.ids.ordersQuestion}::uuid`);
    const viewers = await world.viewer.ok(trashRoutes.list, {});
    expect(viewers).toEqual({ items: [], nextCursor: null });
    // Someone who may restore them reads them a part at a time.
    const analysts = await world.analyst.ok(trashRoutes.list, { query: { limit: 50 } });
    expect(analysts.items).toHaveLength(50);
    expect(analysts.nextCursor).not.toBeNull();
  });

  it("refuses a cursor that is not one it gave", async () => {
    for (const cursor of ["nonsense", Buffer.from('["x"]').toString("base64url")]) {
      await world.admin.fails(trashRoutes.list, { query: { cursor } }, "invalid-request");
    }
  });

  it("pages people, with what was typed and how many match", async () => {
    const first = await world.admin.ok(userRoutes.list, { query: { limit: 2 } });
    expect(first.users).toHaveLength(2);
    expect(first.total).toBe(4);
    const all = await everyPart(async (cursor) => {
      const part = await world.admin.ok(userRoutes.list, {
        query: { limit: 2, ...(cursor ? { cursor } : {}) },
      });
      return { items: part.users, nextCursor: part.nextCursor };
    });
    expect(all.items.map((user) => user.name)).toEqual([
      "Ada Admin",
      "Ana Analyst",
      "Sam Seller",
      "Vic Viewer",
    ]);
    // By a group's name too.
    const sales = await world.admin.ok(userRoutes.list, { query: { q: "sales" } });
    expect(sales.users.map((user) => user.name)).toEqual(["Sam Seller"]);
    expect(sales).toMatchObject({ total: 1, nextCursor: null });
    expect(await world.admin.ok(userRoutes.attributes, {})).toEqual({ names: ["region"] });
    await world.viewer.fails(userRoutes.list, { query: {} }, "forbidden");
  });
});

describe("a collection's items, in the order asked", () => {
  let world: World;
  let sorted: string;
  /** Collections inside it that the viewer may not see, named and dated among the rest. */
  const hidden = ["c Hidden one", "c hidden two", "C hidden three"];

  beforeAll(async () => {
    world = await buildWorld();
    sorted = (
      await world.admin.ok(collectionRoutes.create, {
        body: { name: "Sorted", parentId: world.ids.shared },
      })
    ).id;
    // Made a second apart, so each changed at its own time; names in mixed case.
    const made: { kind: "collection" | "dashboard" | "question"; name: string }[] = [
      { kind: "question", name: "q Mango" },
      { kind: "collection", name: "c hidden two" },
      { kind: "collection", name: "c Apple" },
      { kind: "dashboard", name: "d banana" },
      { kind: "question", name: "Q apple" },
      { kind: "collection", name: "c Hidden one" },
      { kind: "dashboard", name: "D Cherry" },
      { kind: "collection", name: "c zebra" },
      { kind: "question", name: "q kiwi" },
      { kind: "collection", name: "C hidden three" },
      { kind: "dashboard", name: "d apple" },
      { kind: "question", name: "q Banana" },
      { kind: "collection", name: "c Mango" },
    ];
    const hiddenIds: string[] = [];
    for (const { kind, name } of made) {
      world.server.clock.advance(1000);
      if (kind === "collection") {
        const { id } = await world.admin.ok(collectionRoutes.create, {
          body: { name, parentId: sorted },
        });
        if (hidden.includes(name)) hiddenIds.push(id);
      } else if (kind === "dashboard") {
        await world.admin.ok(dashboardRoutes.create, { body: { name, collectionId: sorted } });
      } else {
        await world.admin.ok(questionRoutes.create, {
          body: { name, collectionId: sorted, query: world.orders() },
        });
      }
    }
    const content = await world.admin.ok(permissionRoutes.content, {});
    await world.admin.ok(permissionRoutes.replaceContent, {
      body: {
        revision: content.revision,
        grants: [
          ...content.grants,
          ...hiddenIds.map((collectionId) => ({
            groupId: EVERYONE_GROUP_ID,
            collectionId,
            level: "none" as const,
          })),
        ],
      },
    });
  }, 120_000);
  afterAll(() => world.server.stop());

  const RANK = { collection: 0, dashboard: 1, question: 2 } as const;
  const bytes = (a: string, b: string) => Buffer.compare(Buffer.from(a), Buffer.from(b));
  /** The order each sort promises, worked out here from the items alone. */
  const promised = (sort: CollectionSort, direction: CollectionSortDirection) => {
    const sign = direction === "asc" ? 1 : -1;
    return (a: Item, b: Item): number => {
      const byName = bytes(a.name.toLowerCase(), b.name.toLowerCase());
      const byId = bytes(a.id, b.id);
      switch (sort) {
        case "name": {
          const group = Number(a.type !== "collection") - Number(b.type !== "collection");
          return group || sign * (byName || byId);
        }
        case "type":
          return sign * (RANK[a.type] - RANK[b.type]) || byName || byId;
        case "updated":
          return sign * (a.updatedAt.localeCompare(b.updatedAt) || byId);
      }
    };
  };

  const ORDERS: [CollectionSort, CollectionSortDirection][] = [
    ["name", "asc"],
    ["name", "desc"],
    ["type", "asc"],
    ["type", "desc"],
    ["updated", "asc"],
    ["updated", "desc"],
  ];

  it.each(ORDERS)(
    "by %s, %s: across parts, each item once, none missing, hidden ones left out",
    async (sort, direction) => {
      const all = await everyPart(async (cursor) =>
        world.admin.ok(collectionRoutes.items, {
          params: { id: sorted },
          query: { sort, direction, limit: 100, ...(cursor ? { cursor } : {}) },
        }),
      );
      expect(all.items).toHaveLength(13);
      const expected = all.items
        .filter((item) => !hidden.includes(item.name))
        .sort(promised(sort, direction))
        .map((item) => `${item.type}:${item.name}`);
      expect(all.items.map((item) => `${item.type}:${item.name}`)).toEqual(
        [...all.items].sort(promised(sort, direction)).map((item) => `${item.type}:${item.name}`),
      );

      const parts = await everyPart(async (cursor) =>
        world.viewer.ok(collectionRoutes.items, {
          params: { id: sorted },
          query: { sort, direction, limit: 2, ...(cursor ? { cursor } : {}) },
        }),
      );
      expect(parts.items.map((item) => `${item.type}:${item.name}`)).toEqual(expected);
      expect(new Set(parts.items.map((item) => item.id)).size).toBe(expected.length);
      expect(parts.sizes.length).toBeGreaterThan(1);
    },
  );

  it("goes on from a cursor only in the order that gave it", async () => {
    const first = await world.viewer.ok(collectionRoutes.items, {
      params: { id: sorted },
      query: { sort: "name", direction: "asc", limit: 2 },
    });
    const cursor = first.nextCursor ?? "";
    expect(cursor).not.toBe("");
    // The same order, said or left as it is by default, goes on.
    await world.viewer.ok(collectionRoutes.items, { params: { id: sorted }, query: { cursor } });
    for (const other of [
      { sort: "name" as const, direction: "desc" as const },
      { sort: "updated" as const },
      { sort: "type" as const, direction: "asc" as const },
    ]) {
      await world.viewer.fails(
        collectionRoutes.items,
        { params: { id: sorted }, query: { ...other, cursor } },
        "invalid-request",
      );
    }
  });

  it("asks the same access as before, whatever the order", async () => {
    await world.viewer.fails(
      collectionRoutes.items,
      { params: { id: world.ids.finance }, query: { sort: "updated", direction: "desc" } },
      "not-found",
    );
  });
});

describe("a data source's tables", () => {
  let world: World;
  beforeAll(async () => {
    world = await buildWorld();
  });
  afterAll(() => world.server.stop());

  const listed = async (client: TestClient) =>
    (
      await everyPart(async (cursor) => {
        const part = await client.ok(metadataRoutes.tableList, {
          params: { id: world.ids.source },
          query: { limit: 1, ...(cursor ? { cursor } : {}) },
        });
        return { items: part.tables, nextCursor: part.nextCursor };
      })
    ).items;

  const cases: { who: "admin" | "analyst" | "viewer"; tables: string[] }[] = [
    { who: "admin", tables: ["hr.salaries", "public.customers", "public.orders"] },
    { who: "analyst", tables: ["hr.salaries", "public.customers", "public.orders"] },
    { who: "viewer", tables: ["public.customers", "public.orders"] },
  ];

  it.each(cases)("lists to $who what they may see, without fields", async ({ who, tables }) => {
    const list = await listed(world[who]);
    expect(list.map((table) => `${table.schema}.${table.name}`)).toEqual(tables);
    expect(list.every((table) => !("fields" in table))).toBe(true);
  });

  it("gives one table, or several, with fields, and refuses what the person may not see", async () => {
    const orders = await world.viewer.ok(metadataRoutes.table, {
      params: { id: world.ids.orders },
    });
    expect(orders.fields.map((field) => field.name)).toContain("customer_id");
    await world.viewer.fails(
      metadataRoutes.table,
      { params: { id: world.ids.salaries } },
      "not-found",
    );
    const batch = await world.viewer.ok(metadataRoutes.tableFields, {
      params: { id: world.ids.source },
      body: { tableIds: [world.ids.salaries, world.ids.orders, world.ids.customers] },
    });
    expect(batch.tables.map((table) => table.name)).toEqual(["orders", "customers"]);
    // A foreign key keeps naming a table the person may see.
    const key = batch.tables[0]?.fields.find((field) => field.name === "customer_id");
    expect(key?.foreignKey).toMatchObject({ table: "customers" });
    await world.seller.ok(metadataRoutes.tableFields, {
      params: { id: world.ids.source },
      body: { tableIds: [world.ids.orders] },
    });
  });
});

describe("the tables a picker offers, and tables read by name", () => {
  let world: World;
  /** A table of another data source, which the first does not have. */
  let elsewhere: { id: string; name: TableName };
  beforeAll(async () => {
    world = await buildWorld();
    // Hidden in the data model: no picker offers it, and a question may still read it.
    const params = { id: world.ids.customers };
    await world.admin.ok(metadataRoutes.updateTable, {
      params,
      body: { expected: await world.admin.ok(metadataRoutes.table, { params }), visible: false },
    });
    const shop = world.server.fake.tables;
    world.server.fake.tables = [
      ...shop,
      {
        schema: "warehouse",
        name: "events",
        columns: [{ name: "id", baseType: "integer", primaryKey: true }],
      },
    ];
    const other = await world.admin.ok(datasourceRoutes.create, {
      body: {
        name: "Warehouse",
        engine: "fake",
        settings: { host: "warehouse", database: "warehouse", password: "right" },
        access: "view",
      },
    });
    await world.server.services.jobs.runDue();
    world.server.fake.tables = shop;
    const [events] = (
      await world.admin.ok(metadataRoutes.tableList, {
        params: { id: other.id },
        query: { q: "events" },
      })
    ).tables;
    if (!events) throw new Error("The other source's table was not synced.");
    elsewhere = { id: events.id, name: { schema: "warehouse", name: "events" } };
  });
  afterAll(() => world.server.stop());

  type Who = "admin" | "analyst" | "seller" | "viewer";
  const named = (table: { schema: string | null; name: string }) => `${table.schema}.${table.name}`;
  const listed = async (who: Who, buildable: boolean) =>
    everyPart(async (cursor) => {
      const part = await world[who].ok(metadataRoutes.tableList, {
        params: { id: world.ids.source },
        query: {
          limit: 1,
          ...(buildable ? { buildable: "true" } : {}),
          ...(cursor ? { cursor } : {}),
        },
      });
      return { items: part.tables, nextCursor: part.nextCursor };
    });

  // Analysts may build on the whole source, Sales on orders alone, and Everyone only see it
  // (hr not even that); customers is hidden in the data model.
  const offered: { who: Who; tables: string[] }[] = [
    { who: "admin", tables: ["hr.salaries", "public.orders"] },
    { who: "analyst", tables: ["hr.salaries", "public.orders"] },
    { who: "seller", tables: ["public.orders"] },
    { who: "viewer", tables: [] },
  ];

  it("scopes SQL name lookups to one schema before taking a part and respects access", async () => {
    const find = async (who: Who, schema: string, ignoreCase?: "true") =>
      (
        await world[who].ok(metadataRoutes.tableList, {
          params: { id: world.ids.source },
          query: { schema, name: "ORDERS", ignoreCase, limit: 1 },
        })
      ).tables.map(named);
    expect(await find("admin", "PUBLIC")).toEqual([]);
    expect(await find("admin", "PUBLIC", "true")).toEqual(["public.orders"]);
    expect(await find("admin", "hr", "true")).toEqual([]);
    const part = await world.viewer.ok(metadataRoutes.tableList, {
      params: { id: world.ids.source },
      query: { schema: "hr", q: "sal" },
    });
    expect(part.tables).toEqual([]);
  });

  it.each(offered)(
    "offers $who to build on what is shown that they may build on, every part full",
    async ({ who, tables }) => {
      const { items, sizes } = await listed(who, true);
      expect(items.map(named)).toEqual(tables);
      expect(items.every((table) => table.visible && table.access.level === "query")).toBe(true);
      // Left out in the statement: no part is emptied after it is read.
      expect(sizes.slice(0, -1).every((size) => size === 1)).toBe(true);
      expect(sizes.reduce((sum, size) => sum + size, 0)).toBe(tables.length);
    },
  );

  // Every source at once: the other one has the same tables and events, and Everyone may only see
  // them. Customers is hidden in the first one's data model alone.
  const found: { who: Who; tables: string[] }[] = [
    {
      who: "admin",
      tables: [
        "warehouse.events",
        "public.customers",
        "public.orders",
        "public.orders",
        "hr.salaries",
        "hr.salaries",
      ],
    },
    { who: "analyst", tables: ["public.orders", "hr.salaries"] },
    { who: "seller", tables: ["public.orders"] },
    { who: "viewer", tables: [] },
  ];

  it.each(found)(
    "finds for $who, by name, the tables of any source they may build on, every part full",
    async ({ who, tables }) => {
      const { items, sizes } = await everyPart(async (cursor) => {
        const part = await world[who].ok(searchRoutes.tables, {
          query: { q: "E", limit: 1, ...(cursor ? { cursor } : {}) },
        });
        return { items: part.tables, nextCursor: part.nextCursor };
      });
      // Names that start with the words come first, then the others by name.
      expect(items.map(named)).toEqual(tables);
      expect(new Set(items.map((table) => table.id)).size).toBe(tables.length);
      expect(items.some((table) => table.id === world.ids.customers)).toBe(false);
      expect(sizes.reduce((sum, size) => sum + size, 0)).toBe(tables.length);
      expect(sizes.slice(0, -1).every((size) => size === 1)).toBe(true);
    },
  );

  it("names the source of a table it finds, by either of its names, words taken as they are", async () => {
    const find = async (q: string) =>
      (await world.admin.ok(searchRoutes.tables, { query: { q } })).tables;
    expect(await find("event")).toEqual([
      {
        id: elsewhere.id,
        datasourceId: expect.any(String),
        datasourceName: "Warehouse",
        schema: "warehouse",
        name: "events",
        displayName: "Events",
        description: null,
      },
    ]);
    const table = { params: { id: elsewhere.id } };
    const renamed = await world.admin.ok(metadataRoutes.updateTable, {
      ...table,
      body: {
        expected: await world.admin.ok(metadataRoutes.table, table),
        displayName: "Page views, 100%",
      },
    });
    try {
      // What people call it, and what the database does.
      expect((await find("page views")).map(named)).toEqual(["warehouse.events"]);
      expect((await find("EVENTS")).map(named)).toEqual(["warehouse.events"]);
      expect((await find("0%")).map(named)).toEqual(["warehouse.events"]);
      expect(await find("%")).toHaveLength(1);
      expect(await find("_")).toEqual([]);
    } finally {
      await world.admin.ok(metadataRoutes.updateTable, {
        ...table,
        body: { expected: renamed, reset: ["displayName"] },
      });
    }
  });

  /** Asks every search of names for words that hold a NUL, a source's own list of tables included. */
  async function refuseNul({ admin, ids }: World): Promise<void> {
    for (const q of ["q\0r", "\0"]) {
      const refused = [
        await admin.fails(
          metadataRoutes.tableList,
          { params: { id: ids.source }, query: { q } },
          "invalid-request",
        ),
      ];
      for (const route of [searchRoutes.tables, searchRoutes.collections, searchRoutes.search]) {
        refused.push(await admin.fails(route, { query: { q } }, "invalid-request"));
      }
      for (const { message } of refused) {
        expect(message).toContain(
          "the hidden character U+0000. Remove it, or type the text again.",
        );
      }
    }
  }

  it("refuses words that hold a NUL, as no name can, and says what to do", () => refuseNul(world));

  it.skipIf(!hasPostgres)(`refuses them the same ${ON_REAL_SESSIONS}`, async () => {
    const fresh = await freshDatabase();
    let real: World | undefined;
    try {
      real = await buildWorld({ database: await fresh.open() });
      await refuseNul(real);
    } finally {
      await real?.server.stop();
      await fresh.drop();
    }
  });

  it("goes on only under the words, and for the person, a cursor was given for", async () => {
    const { nextCursor } = await world.admin.ok(searchRoutes.tables, {
      query: { q: "e", limit: 1 },
    });
    if (nextCursor === null) throw new Error("The list ended.");
    for (const [client, q] of [
      [world.admin, "s"],
      [world.analyst, "e"],
    ] as const) {
      await client.fails(
        searchRoutes.tables,
        { query: { q, cursor: nextCursor } },
        "invalid-request",
      );
    }
  });

  const seen: { who: Who; tables: string[] }[] = [
    { who: "admin", tables: ["hr.salaries", "public.customers", "public.orders"] },
    { who: "seller", tables: ["public.customers", "public.orders"] },
    { who: "viewer", tables: ["public.customers", "public.orders"] },
  ];

  it.each(seen)(
    "lists to $who every table they may see, a hidden one marked",
    async ({ who, tables }) => {
      const { items } = await listed(who, false);
      expect(items.map(named)).toEqual(tables);
      expect(items.find((table) => table.name === "customers")?.visible).toBe(false);
    },
  );

  // Asked by name, as a question names its tables: what is there and theirs to see, hidden or not.
  const asked: TableName[] = [
    { schema: "hr", name: "salaries" },
    { schema: "public", name: "customers" },
    { schema: "public", name: "nowhere" },
    { schema: null, name: "orders" },
    { schema: "warehouse", name: "events" },
    { schema: "public", name: "orders" },
  ];
  const read: { who: Who; tables: string[] }[] = [
    { who: "admin", tables: ["hr.salaries", "public.customers", "public.orders"] },
    { who: "analyst", tables: ["hr.salaries", "public.customers", "public.orders"] },
    { who: "seller", tables: ["public.customers", "public.orders"] },
    { who: "viewer", tables: ["public.customers", "public.orders"] },
  ];

  it.each(read)(
    "reads to $who the tables named that they may see, with fields, in the order asked",
    async ({ who, tables }) => {
      const answer = await world[who].ok(metadataRoutes.tableFields, {
        params: { id: world.ids.source },
        body: { tables: asked, tableIds: [elsewhere.id] },
      });
      expect(answer.tables.map(named)).toEqual(tables);
      const customers = answer.tables.find((table) => table.name === "customers");
      expect(customers?.visible).toBe(false);
      expect(customers?.fields.map((field) => field.name)).toEqual(["id", "name"]);
    },
  );

  it("answers a table someone may not see as one that is not there: in status, body, and log", async () => {
    const attempt = async (tables: TableName[], tableIds: string[] = []) => {
      const lines = world.server.logs.lines.length;
      const answer = await world.viewer.call(metadataRoutes.tableFields, {
        params: { id: world.ids.source },
        body: { tables, ...(tableIds.length > 0 ? { tableIds } : {}) },
      });
      return {
        status: answer.status,
        body: answer.body,
        // What differs for any two requests: which, when, and how long it took.
        logged: world.server.logs.lines
          .slice(lines)
          .map(({ requestId: _, time: __, durationMs: ___, ...line }) => line),
      };
    };
    const nowhere = await attempt([{ schema: "public", name: "nowhere" }]);
    expect(nowhere.status).toBe(200);
    expect(nowhere.body).toEqual({ tables: [] });
    // Not theirs to see; another source's, by name and by id; named without its schema.
    expect(await attempt([{ schema: "hr", name: "salaries" }])).toEqual(nowhere);
    expect(await attempt([elsewhere.name])).toEqual(nowhere);
    expect(await attempt([{ schema: null, name: "orders" }])).toEqual(nowhere);
    const byId = await attempt([], [elsewhere.id]);
    expect({ status: byId.status, body: byId.body }).toEqual({ status: 200, body: { tables: [] } });
    const salaries = await attempt([], [world.ids.salaries]);
    expect(salaries).toEqual(byId);
  });

  it("takes a hundred tables at once, by id and by name together, and refuses one more", async () => {
    const many = (count: number): TableName[] =>
      Array.from({ length: count }, (_, index) =>
        index === 0
          ? { schema: "public", name: "orders" }
          : { schema: "public", name: `t${index}` },
      );
    const hundred = await world.analyst.ok(metadataRoutes.tableFields, {
      params: { id: world.ids.source },
      body: { tables: many(99), tableIds: [world.ids.customers] },
    });
    expect(hundred.tables.map(named)).toEqual(["public.customers", "public.orders"]);
    await world.analyst.fails(
      metadataRoutes.tableFields,
      { params: { id: world.ids.source }, body: { tables: many(101) } },
      "invalid-request",
    );
    await world.analyst.fails(
      metadataRoutes.tableFields,
      {
        params: { id: world.ids.source },
        body: { tables: many(100), tableIds: [world.ids.customers] },
      },
      "invalid-request",
    );
    await world.analyst.fails(
      metadataRoutes.tableFields,
      { params: { id: world.ids.source }, body: {} },
      "invalid-request",
    );
  });
});

describe("how large a question or dashboard may be", () => {
  let world: World;
  beforeAll(async () => {
    world = await buildWorld();
  });
  afterAll(() => world.server.stop());

  it("refuses a question past the limit, saying what the limit is", async () => {
    const huge = "x".repeat(MAX_QUESTION_BYTES);
    const error = await world.analyst.fails(
      questionRoutes.create,
      {
        body: {
          name: "Too big",
          collectionId: world.ids.shared,
          query: world.orders(),
          visualization: { type: "table", settings: { note: huge } },
        },
      },
      "invalid-request",
    );
    expect(error.message).toContain("256 KB");
  });

  it("refuses a dashboard past the limit, saying what the limit is", async () => {
    const made = await world.analyst.ok(dashboardRoutes.create, {
      body: { name: "Big", collectionId: world.ids.shared },
    });
    const text = "y".repeat(9000);
    const cards = Array.from({ length: 130 }, (_, index) => ({
      id: newId(),
      tabId: null,
      kind: "text" as const,
      text,
      x: 0,
      y: index * 2,
      w: 6,
      h: 2,
    }));
    expect(JSON.stringify(cards).length).toBeGreaterThan(MAX_DASHBOARD_BYTES);
    const error = await world.analyst.fails(
      dashboardRoutes.save,
      {
        params: { id: made.id },
        body: {
          revision: made.revision,
          name: made.name,
          description: null,
          parameters: [],
          tabs: [],
          cards,
        },
      },
      "invalid-request",
    );
    expect(error.message).toContain("1,024 KB");
  });
});
