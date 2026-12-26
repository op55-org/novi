import {
  call,
  col,
  DEFAULT_INSTANCE_SETTINGS,
  datasourceRoutes,
  EVERYONE_GROUP_ID,
  type Expr,
  lit,
  metadataRoutes,
  permissionRoutes,
  settingsRoutes,
  type TableMetadata,
  tableStateSchema,
  tokenRoutes,
  toRelationInfo,
} from "@novi/core";
import { mainTimeColumn, newQuery } from "@novi/query";
import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { auditEvents, tables } from "../src/db/schema.ts";
import { connect, makeToken, structured, turnOnAgents } from "./support/agents.ts";
import type { FakeTable } from "./support/fake-driver.ts";
import { changePerson, makeGroup, type TestClient } from "./support/server.ts";
import { buildWorld, type World } from "./support/world.ts";

/**
 * A table's main time column: read from what each driver reports by a rule
 * that knows no engine, an administrator's to set, change, clear, and put
 * back, kept through every later sync; and what it and the row estimate
 * tell people and agents of a large table.
 */

let world: World;
/** The world's own tables, which every sync goes on listing. */
let shop: FakeTable[] = [];

const EVENTS: FakeTable = {
  schema: "public",
  name: "events",
  rowEstimate: 4_000_000_000,
  mainTime: "at",
  columns: [
    { name: "id", baseType: "integer", primaryKey: true },
    { name: "at", baseType: "datetime", temporalStorage: "instant" },
    { name: "day", baseType: "date", temporalStorage: "date" },
    { name: "kind", baseType: "string" },
    { name: "sent", baseType: "integer" },
    { name: "region", baseType: "string" },
  ],
};

/** Reads the source again, with the events table as the database has it now. */
async function sync(events: Partial<FakeTable> | null = {}): Promise<void> {
  world.server.fake.tables = [...shop, ...(events === null ? [] : [{ ...EVENTS, ...events }])];
  await world.admin.ok(datasourceRoutes.sync, { params: { id: world.ids.source } });
  await world.server.services.jobs.runDue();
}

async function events(client: TestClient = world.admin): Promise<TableMetadata> {
  const { tables: found } = await client.ok(metadataRoutes.tableFields, {
    params: { id: world.ids.source },
    body: { tables: [{ schema: "public", name: "events" }] },
  });
  if (!found[0]) throw new Error("There is no events table.");
  return found[0];
}

/** Changes the table from how it is read now. */
async function change(changes: {
  mainTime?: string | null;
  reset?: "mainTime"[];
}): Promise<TableMetadata> {
  const table = await events();
  return world.admin.ok(metadataRoutes.updateTable, {
    params: { id: table.id },
    body: { expected: table, ...changes },
  });
}

beforeAll(async () => {
  world = await buildWorld();
  shop = world.server.fake.tables;
  await turnOnAgents(world.admin, { results: "rows" });
}, 60_000);
afterAll(async () => {
  await world?.server.stop();
});
beforeEach(async () => {
  await sync();
  if ((await events()).edited?.length) await change({ reset: ["mainTime"] });
});

describe("the main time column a sync reads", () => {
  it("is what the driver reports, and follows it from sync to sync", async () => {
    expect(await events()).toMatchObject({ mainTime: "at", edited: [] });
    await sync({ mainTime: "day" });
    expect(await events()).toMatchObject({ mainTime: "day", edited: [] });
    await sync({ mainTime: null });
    expect(await events()).toMatchObject({ mainTime: null, edited: [] });
    // A table whose engine keeps it by no time has none.
    const orders = await world.admin.ok(metadataRoutes.table, {
      params: { id: world.ids.orders },
    });
    expect(orders).toMatchObject({ mainTime: null, rowEstimate: null });
  });
});

describe("an administrator's main time column", () => {
  it("outlasts a sync that reports another, and one that reports none", async () => {
    expect(await change({ mainTime: "day" })).toMatchObject({
      mainTime: "day",
      edited: ["mainTime"],
    });
    for (const reported of ["at", null, "at"]) {
      await sync({ mainTime: reported });
      expect(await events()).toMatchObject({ mainTime: "day", edited: ["mainTime"] });
    }
  });

  it("may be none, which a sync does not undo", async () => {
    expect(await change({ mainTime: null })).toMatchObject({
      mainTime: null,
      edited: ["mainTime"],
    });
    await sync();
    expect(await events()).toMatchObject({ mainTime: null, edited: ["mainTime"] });
  });

  it.each([
    { what: "none", found: null },
    { what: "the same column", found: "at" },
  ])("is theirs though sync had found $what", async ({ found }) => {
    await sync({ mainTime: found });
    expect(await events()).toMatchObject({ mainTime: found, edited: [] });
    expect(await change({ mainTime: found })).toMatchObject({
      mainTime: found,
      edited: ["mainTime"],
    });
    await sync({ mainTime: "day" });
    expect(await events()).toMatchObject({ mainTime: found, edited: ["mainTime"] });
  });

  it("goes back to what the last sync found, and is sync's again", async () => {
    await change({ mainTime: null });
    await sync({ mainTime: "day" });
    expect(await change({ reset: ["mainTime"] })).toMatchObject({ mainTime: "day", edited: [] });
    await sync({ mainTime: "at" });
    expect(await events()).toMatchObject({ mainTime: "at", edited: [] });
  });

  it("is kept while its column is gone, and opens nothing until it is back", async () => {
    await change({ mainTime: "day" });
    const without = EVENTS.columns.filter((column) => column.name !== "day");
    await sync({ columns: without });
    const gone = await events();
    expect(gone.mainTime).toBe("day");
    const opens = (table: TableMetadata) =>
      newQuery(
        world.ids.source,
        { type: "table", schema: "public", table: "events" },
        {
          metadata: { table: () => toRelationInfo(table) },
          opening: DEFAULT_INSTANCE_SETTINGS,
        },
      ).stages[0]?.filters?.length ?? 0;
    expect(opens(gone)).toBe(0);
    await sync();
    expect(opens(await events())).toBe(1);
  });

  it("is a field of the table that holds dates or times", async () => {
    const table = await events();
    const refused = (mainTime: string) =>
      world.admin.fails(
        metadataRoutes.updateTable,
        { params: { id: table.id }, body: { expected: table, mainTime } },
        "invalid-request",
      );
    expect((await refused("kind")).message).toBe(
      "Kind does not hold dates or times. Choose a field that does, or say how this one stores times first.",
    );
    expect((await refused("nothing")).message).toContain("has no field nothing");
    expect(await events()).toMatchObject({ mainTime: "at", edited: [] });
    // Once a number is said to hold times, it can be one.
    const sent = table.fields.find((field) => field.name === "sent");
    if (!sent) throw Error();
    await world.admin.ok(metadataRoutes.updateField, {
      params: { id: sent.id },
      body: { expected: sent, temporalStorage: "epoch-seconds" },
    });
    expect(await change({ mainTime: "sent" })).toMatchObject({ mainTime: "sent" });
  });

  it("is refused where the table changed since it was read, saying how it is now", async () => {
    const read = await events();
    await change({ mainTime: "day" });
    const refusal = await world.admin.fails(
      metadataRoutes.updateTable,
      { params: { id: read.id }, body: { expected: read, mainTime: null } },
      "conflict",
    );
    expect(refusal.details?.current).toEqual(tableStateSchema.parse(await events()));
    expect(await events()).toMatchObject({ mainTime: "day" });
    // So is one started before a sync that found another.
    await change({ reset: ["mainTime"] });
    const before = await events();
    await sync({ mainTime: "day" });
    await world.admin.fails(
      metadataRoutes.updateTable,
      { params: { id: before.id }, body: { expected: before, mainTime: null } },
      "conflict",
    );
  });

  it.each(["analyst", "seller", "viewer"] as const)(
    "is not for %s to set, whatever they may read",
    async (person) => {
      const table = await events();
      for (const body of [
        { mainTime: "day" },
        { mainTime: null },
        { reset: ["mainTime" as const] },
      ]) {
        await world[person].fails(
          metadataRoutes.updateTable,
          { params: { id: table.id }, body: { expected: table, ...body } },
          "forbidden",
        );
      }
      expect(await events()).toMatchObject({ mainTime: "at", edited: [] });
    },
  );

  it("is audited as a change of the table", async () => {
    const table = await change({ mainTime: "day" });
    const written = await world.server.services.db
      .select({ details: auditEvents.details })
      .from(auditEvents)
      .where(and(eq(auditEvents.action, "table.update"), eq(auditEvents.entityId, table.id)));
    expect(written.map((event) => event.details)).toContainEqual({
      changed: ["mainTime"],
      reset: [],
    });
  });
});

/** What a tool that describes a table says of its size. */
type AgentTold = {
  rowEstimate: number | null;
  large: boolean;
  mainTime: string | null;
  rowsLimited: boolean;
};

/** What each of the two tools that describe a table says of one to an agent of `person`. */
async function toldToAgent(
  person: TestClient,
  tableId: string,
  words: string,
): Promise<{ told: AgentTold[]; answers: unknown[] }> {
  const { secret, id } = await makeToken(person, ["content:read"]);
  const client = await connect(world.server, secret);
  try {
    const described = await client.callTool({ name: "describe_table", arguments: { tableId } });
    const listed = await client.callTool({
      name: "list_tables",
      arguments: { dataSourceId: world.ids.source, words },
    });
    const { data: one } = structured(described) as { data: { table: AgentTold } };
    const { data: list } = structured(listed) as { data: { tables: AgentTold[] } };
    return {
      told: [one.table, ...list.tables].map(({ rowEstimate, large, mainTime, rowsLimited }) => ({
        rowEstimate,
        large,
        mainTime,
        rowsLimited,
      })),
      answers: [described, listed],
    };
  } finally {
    await client.close();
    await person.ok(tokenRoutes.revoke, { params: { id } });
  }
}

describe("what an agent is told of a large table", () => {
  const told = async () => (await toldToAgent(world.analyst, (await events()).id, "events")).told;
  const twice = (of: Omit<AgentTold, "rowsLimited">) => {
    const each = { ...of, rowsLimited: false };
    return [each, each];
  };

  it("is its size, whether that counts as large here, and its main time column", async () => {
    expect(await told()).toEqual(
      twice({ rowEstimate: 4_000_000_000, large: true, mainTime: "at" }),
    );
    // Large as the installation's setting says.
    const { revision } = await world.admin.ok(settingsRoutes.get, {});
    const set = await world.admin.ok(settingsRoutes.update, {
      body: { revision, largeTableRows: null },
    });
    try {
      expect(await told()).toEqual(
        twice({ rowEstimate: 4_000_000_000, large: false, mainTime: "at" }),
      );
    } finally {
      await world.admin.ok(settingsRoutes.update, {
        body: { revision: set.revision, largeTableRows: DEFAULT_INSTANCE_SETTINGS.largeTableRows },
      });
    }
  });

  it("is no main time a question cannot use, whatever an administrator chose", async () => {
    await change({ mainTime: "day" });
    const chosen = { rowEstimate: 4_000_000_000, large: true, mainTime: "day" };
    const unusable = { ...chosen, large: false, mainTime: null };
    expect(await told()).toEqual(twice(chosen));
    const given = (day: FakeTable["columns"][number]) =>
      sync({ columns: EVENTS.columns.map((each) => (each.name === "day" ? day : each)) });
    // Renamed in the database, and then a number.
    for (const day of [
      { name: "other_day", baseType: "date", temporalStorage: "date" },
      { name: "day", baseType: "integer" },
    ] as const) {
      await given(day);
      expect(await told()).toEqual(twice(unusable));
      // What the administrator chose is kept, and holds again when the column is back.
      expect((await events()).mainTime).toBe("day");
    }
    await sync();
    expect(await told()).toEqual(twice(chosen));
  });

  it("adds nothing to a query an agent asks about", async () => {
    const client = await connect(
      world.server,
      (await makeToken(world.analyst, ["data:read"])).secret,
    );
    try {
      const checked = structured(
        await client.callTool({
          name: "check_query",
          arguments: {
            query: newQuery(world.ids.source, {
              type: "table",
              schema: "public",
              table: "events",
            }),
          },
        }),
      ) as { ok: boolean; data: { sentence: string } };
      expect(checked.ok).toBe(true);
      expect(checked.data.sentence).not.toMatch(/previous/);
    } finally {
      await client.close();
    }
  });
});

/**
 * Who is told what of a table's size, on their pages and through an agent
 * of theirs alike.
 *
 * | Person | Of Orders |
 * | --- | --- |
 * | admin, analyst | Every row, and may build questions on it |
 * | viewer | Every row, and may only view it |
 * | seller | The rows a policy lets them see, and may build |
 * | clerk | The rows a policy lets them see, and may only view |
 */
describe("a table's size, by who asks", () => {
  let clerk: TestClient;
  beforeAll(async () => {
    // Everyone's view of the whole source lifts the seller's policy: Orders is taken from
    // Everyone, and given whole to the viewer through a group.
    const { admin, ids } = world;
    const readers = await makeGroup(admin, "Readers");
    await changePerson(admin, ids.viewer, { groupIds: [readers] });
    const clerks = await makeGroup(admin, "Clerks");
    clerk = await world.server.addUser(admin, {
      email: "clerk@example.com",
      name: "Cleo Clerk",
      groupIds: [clerks],
    });
    const params = { id: ids.source };
    const { revision, grants } = await admin.ok(permissionRoutes.data, { params });
    const given = (groupId: string, level: "none" | "view", rowPolicy?: Expr) => ({
      groupId,
      datasourceId: ids.source,
      scope: { kind: "table" as const, tableId: ids.orders },
      level,
      ...(rowPolicy ? { rowPolicy } : {}),
    });
    await admin.ok(permissionRoutes.replaceData, {
      params,
      body: {
        revision,
        grants: [
          ...grants,
          given(EVERYONE_GROUP_ID, "none"),
          given(readers, "view"),
          given(clerks, "view", call("=", [col("region"), lit("EMEA")])),
        ],
      },
    });
  });

  /** A number of rows that is nothing else in an answer, so finding it is finding the estimate. */
  const ROWS = 4_123_456_789;
  type Orders = {
    rowEstimate: number | null;
    mainTime: string | null;
    /** What an administrator hides: the time, or the table. */
    hidden?: "time" | "table";
  };

  /** Orders, with a time beside the world's own columns, as sync last read it. */
  async function orders({ rowEstimate, mainTime, hidden }: Orders): Promise<void> {
    world.server.fake.tables = shop.map((table) =>
      table.name === "orders"
        ? {
            ...table,
            rowEstimate,
            mainTime,
            columns: [
              ...table.columns,
              { name: "placed_at", baseType: "datetime", temporalStorage: "instant" },
            ],
          }
        : table,
    );
    await world.admin.ok(datasourceRoutes.sync, { params: { id: world.ids.source } });
    await world.server.services.jobs.runDue();
    const read = await world.admin.ok(metadataRoutes.table, { params: { id: world.ids.orders } });
    const field = read.fields.find((each) => each.name === "placed_at");
    if (!field) throw new Error("Orders has no time.");
    const visibility = hidden === "time" ? "hidden" : "visible";
    if (field.visibility !== visibility) {
      await world.admin.ok(metadataRoutes.updateField, {
        params: { id: field.id },
        body: { expected: field, visibility },
      });
    }
    const visible = hidden !== "table";
    if (read.visible !== visible) {
      await world.admin.ok(metadataRoutes.updateTable, {
        params: { id: world.ids.orders },
        body: { expected: read, visible },
      });
    }
  }

  const kept: Orders = { rowEstimate: ROWS, mainTime: "placed_at" };
  type Person = "admin" | "analyst" | "viewer" | "seller" | "clerk";
  const PEOPLE: Person[] = ["admin", "analyst", "viewer", "seller", "clerk"];
  const clientOf = (who: Person) => (who === "clerk" ? clerk : world[who]);
  /** What a person is told: how many rows there are, that the table is large, both, or neither. */
  type Told = "rows, large" | "rows" | "large" | "";
  const inOrder = (...told: [Told, Told, Told, Told, Told]) =>
    Object.fromEntries(PEOPLE.map((who, at) => [who, told[at]])) as Record<Person, Told>;

  it.each<{ what: string; table: Orders; told: Record<Person, Told> }>([
    {
      what: "a large one with a main time",
      table: kept,
      //            admin          analyst        viewer  seller   clerk
      told: inOrder("rows, large", "rows, large", "rows", "large", ""),
    },
    {
      what: "a large one with none",
      table: { ...kept, mainTime: null },
      told: inOrder("rows", "rows", "rows", "", ""),
    },
    {
      what: "a large one whose main time is hidden",
      table: { ...kept, hidden: "time" },
      told: inOrder("rows", "rows", "rows", "", ""),
    },
    {
      what: "a large one that is hidden itself",
      table: { ...kept, hidden: "table" },
      told: inOrder("rows", "rows", "rows", "", ""),
    },
    {
      what: "one a row short of large",
      table: { ...kept, rowEstimate: 9_999_999 },
      told: inOrder("rows", "rows", "rows", "", ""),
    },
    {
      what: "one whose engine gives no estimate",
      table: { ...kept, rowEstimate: null },
      told: inOrder("", "", "", "", ""),
    },
  ])("of $what", async ({ table, told }) => {
    await orders(table);
    const said: Partial<Record<Person, Told>> = {};
    for (const who of PEOPLE) {
      const client = clientOf(who);
      const read = await client.ok(metadataRoutes.table, { params: { id: world.ids.orders } });
      const { tables: named } = await client.ok(metadataRoutes.tableFields, {
        params: { id: world.ids.source },
        body: { tables: [{ schema: "public", name: "orders" }] },
      });
      const { rowEstimate, large, access } = read;
      expect([who, rowEstimate]).toEqual([who, access.rowsLimited ? null : table.rowEstimate]);
      expect([who, access]).toEqual([
        who,
        {
          level: who === "viewer" || who === "clerk" ? "view" : "query",
          rowsLimited: who === "seller" || who === "clerk",
        },
      ]);
      // A question they start on it opens on a period exactly where they are told it is large.
      for (const each of [read, ...named]) {
        const opened = newQuery(
          world.ids.source,
          { type: "table", schema: "public", table: "orders" },
          {
            metadata: { table: () => toRelationInfo(each) },
            opening: DEFAULT_INSTANCE_SETTINGS,
          },
        );
        expect([who, each.large, each.rowEstimate]).toEqual([who, large, rowEstimate]);
        expect([who, opened.stages[0]?.filters !== undefined]).toEqual([who, large]);
      }
      expect(named).toHaveLength(1);
      // An agent of theirs is told the same by both tools, and a main time only where one is usable.
      const mainTime = mainTimeColumn(toRelationInfo(read))?.name ?? null;
      const same = { rowEstimate, large, mainTime, rowsLimited: access.rowsLimited };
      const agent = await toldToAgent(client, world.ids.orders, "orders");
      expect([who, ...agent.told]).toEqual([who, same, same]);
      said[who] = [rowEstimate === null ? null : "rows", large ? "large" : null]
        .filter(Boolean)
        .join(", ") as Told;
    }
    expect(said).toEqual(told);
  });

  it("is not told by the setting either, which only administrators read", async () => {
    for (const who of PEOPLE) {
      const client = clientOf(who);
      const read = await client.ok(settingsRoutes.get, {});
      expect([who, read]).not.toHaveProperty("1.largeTableRows");
      // What opens a large table for them is.
      expect(read.largeTablePeriod).toEqual(DEFAULT_INSTANCE_SETTINGS.largeTablePeriod);
      if (who === "admin") continue;
      await client.fails(settingsRoutes.administer, {}, "forbidden");
    }
    expect((await world.server.client().call(settingsRoutes.administer, {})).status).toBe(401);
    expect(await world.admin.ok(settingsRoutes.administer, {})).toMatchObject({
      largeTableRows: DEFAULT_INSTANCE_SETTINGS.largeTableRows,
    });
  });

  it("is nothing but that one word to someone under a row policy, by any way they can ask", async () => {
    await orders(kept);
    const { seller, ids } = world;
    const answers: unknown[] = [
      await seller.ok(metadataRoutes.table, { params: { id: ids.orders } }),
      await seller.ok(metadataRoutes.tableFields, {
        params: { id: ids.source },
        body: { tableIds: [ids.orders] },
      }),
    ];
    const listed = await seller.ok(metadataRoutes.tableList, {
      params: { id: ids.source },
      query: {},
    });
    // The list says less still: not even that it is large.
    expect(listed.tables.find((table) => table.id === ids.orders)).not.toHaveProperty("large");
    // Refused, and told why, without a word of the table.
    const expected = await world.admin.ok(metadataRoutes.table, { params: { id: ids.orders } });
    for (const body of [{ mainTime: null }, { mainTime: "nothing" }, { mainTime: "region" }]) {
      const refusal = await seller.fails(
        metadataRoutes.updateTable,
        { params: { id: ids.orders }, body: { expected, ...body } },
        "forbidden",
      );
      answers.push({ message: refusal.message, details: refusal.details });
    }
    // Their agent is told the same word, and no more.
    const agent = await toldToAgent(seller, ids.orders, "orders");
    const word = { rowEstimate: null, large: true, mainTime: "placed_at", rowsLimited: true };
    expect(agent.told).toEqual([word, word]);
    answers.push(...agent.answers, listed);
    expect(JSON.stringify(answers)).not.toContain(String(ROWS));
    // The same ways tell someone who sees every row how many there are.
    const whole = await world.analyst.ok(metadataRoutes.table, { params: { id: ids.orders } });
    expect(JSON.stringify(whole)).toContain(String(ROWS));
  });

  it("follows the setting for someone under a row policy as for anyone", async () => {
    await orders(kept);
    /** What their page says, and each tool of an agent of theirs; one answer, being the same. */
    const read = async (who: Person) => {
      const page = await clientOf(who).ok(metadataRoutes.table, {
        params: { id: world.ids.orders },
      });
      const { told } = await toldToAgent(clientOf(who), world.ids.orders, "orders");
      expect(told.map((each) => each.large)).toEqual([page.large, page.large]);
      return page.large;
    };
    const { revision } = await world.admin.ok(settingsRoutes.get, {});
    const set = await world.admin.ok(settingsRoutes.update, {
      body: { revision, largeTableRows: null },
    });
    try {
      expect([await read("analyst"), await read("seller")]).toEqual([false, false]);
    } finally {
      await world.admin.ok(settingsRoutes.update, {
        body: { revision: set.revision, largeTableRows: DEFAULT_INSTANCE_SETTINGS.largeTableRows },
      });
    }
    expect([await read("analyst"), await read("seller")]).toEqual([true, true]);
  });
});

describe("a database from before tables had main times", () => {
  it("has none until its next sync, which finds it", async () => {
    const id = (await events()).id;
    // As the migration leaves a table synced before it.
    await world.server.services.db
      .update(tables)
      .set({ mainTime: null, found: { description: null } })
      .where(eq(tables.id, id));
    expect(await events()).toMatchObject({ mainTime: null, edited: [] });
    expect(await change({ reset: ["mainTime"] })).toMatchObject({ mainTime: null, edited: [] });
    await sync();
    expect(await events()).toMatchObject({ mainTime: "at", edited: [] });
  });
});
