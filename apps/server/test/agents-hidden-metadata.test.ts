import { DatabaseSync } from "node:sqlite";
import type { Client } from "@modelcontextprotocol/client";
import { sqliteDriver } from "@novi/connectors";
import {
  call,
  col,
  datasourceRoutes,
  metadataRoutes,
  runRoutes,
  type StructuredQuery,
} from "@novi/core";
import { sqlite } from "@novi/sql";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { connect, makeToken, structured, turnOnAgents } from "./support/agents.ts";
import { buildSampleWorld, runEvents, type SampleWorld } from "./support/sample-world.ts";
import { tableIdOf } from "./support/tables.ts";

/**
 * What a table's metadata tells beyond what a person may see, through the
 * tools and the app's own routes alike: under a row policy, nothing learnt
 * from all its rows (how many, each field's profile), and no column that
 * cannot be read through the policy; and a key to a table
 * they may not see is no key, so a query's problems say of it what they say
 * of a column that is none.
 */

let world: SampleWorld;
let customers = "";
let orders = "";

const tool = async (client: Client, name: string, args: Record<string, unknown>) =>
  structured(await client.callTool({ name, arguments: args }));

beforeAll(async () => {
  // An engine whose `SELECT *` would leave the customers' cities out.
  world = await buildSampleWorld({
    engines: [
      {
        driver: sqliteDriver(),
        dialect: { ...sqlite, outsideStar: (column) => column === "city" },
      },
    ],
  });
  await turnOnAgents(world.clients.admin, { results: "rows" });
  customers = await tableIdOf(world.clients.admin, world.ids.source, "customers");
  orders = await tableIdOf(world.clients.admin, world.ids.source, "orders");
});

afterAll(async () => {
  await world?.stop();
});

describe("a table under a row policy", () => {
  it("tells no row estimate or profile, to the tools or the app, and the rest of it as before", async () => {
    const { regional, analyst } = world.clients;
    const client = await connect(world.server, (await makeToken(regional, ["data:read"])).secret);
    try {
      const described = (await tool(client, "describe_table", { tableId: customers })) as {
        data: {
          table: {
            rowEstimate: number | null;
            rowsLimited: boolean;
            fields: { profile: unknown }[];
          };
        };
      };
      expect(described.data.table.rowsLimited).toBe(true);
      expect(described.data.table.rowEstimate).toBeNull();
      expect(described.data.table.fields.every((field) => field.profile === null)).toBe(true);
      const listed = (await tool(client, "list_tables", { dataSourceId: world.ids.source })) as {
        data: { tables: { name: string; rowEstimate: number | null }[] };
      };
      expect(
        listed.data.tables.find((table) => table.name === "customers")?.rowEstimate,
      ).toBeNull();
    } finally {
      await client.close();
    }

    // The app's own routes give the same answer about the table.
    const table = await regional.ok(metadataRoutes.table, { params: { id: customers } });
    expect(table.rowEstimate).toBeNull();
    expect(table.fields.every((field) => field.fingerprint === null)).toBe(true);
    const read = await regional.ok(metadataRoutes.tableFields, {
      params: { id: world.ids.source },
      body: { tableIds: [customers] },
    });
    expect(read.tables.map((each) => each.rowEstimate)).toEqual([null]);
    expect(read.tables[0]?.fields.every((field) => field.fingerprint === null)).toBe(true);
    const part = await regional.ok(metadataRoutes.tableList, {
      params: { id: world.ids.source },
      query: {},
    });
    expect(part.tables.find((each) => each.id === customers)?.rowEstimate).toBeNull();

    // Someone who sees all its rows is told how many there are.
    const whole = await analyst.ok(metadataRoutes.table, { params: { id: customers } });
    expect(whole.rowEstimate).toEqual(expect.any(Number));
  });

  it("does not offer a column SELECT * leaves out, which the policy's rows do not have", async () => {
    const { admin, analyst, regional } = world.clients;
    const ask = { params: { id: world.ids.source }, body: { tableIds: [customers] } };
    const names = async (client: typeof admin) => {
      const one = await client.ok(metadataRoutes.table, { params: { id: customers } });
      const read = await client.ok(metadataRoutes.tableFields, ask);
      expect(read.tables[0]?.fields.map((field) => field.name)).toEqual(
        one.fields.map((field) => field.name),
      );
      return one.fields.map((field) => field.name);
    };
    // Whoever sees all its rows reads the table itself: the column is there to choose.
    const all = await names(admin);
    expect(all).toContain("city");
    expect(await names(analyst)).toEqual(all);
    expect(await names(regional)).toEqual(all.filter((name) => name !== "city"));

    const client = await connect(world.server, (await makeToken(regional, ["data:read"])).secret);
    try {
      const described = (await tool(client, "describe_table", { tableId: customers })) as {
        data: { table: { fields: { name: string }[] } };
      };
      expect(described.data.table.fields.map((field) => field.name)).not.toContain("city");
    } finally {
      await client.close();
    }
  });
});

describe("a key to a table the person may not see", () => {
  const through = (via: string): StructuredQuery => ({
    ...world.table("orders"),
    stages: [
      {
        breakouts: [{ name: "country", expr: col("country", { via: [via] }) }],
        aggregations: [{ name: "count", expr: call("count", []) }],
      },
    ],
  });
  /** A problem's words with the column's own name taken out. */
  const said = (text: string, column: string) => text.replaceAll(column, "COLUMN");

  it("is no key in a query's problems, for the tools and the app", async () => {
    const { ordersOnly } = world.clients;
    const client = await connect(world.server, (await makeToken(ordersOnly, ["data:read"])).secret);
    try {
      const key = JSON.stringify(
        await tool(client, "check_query", { query: through("customer_id") }),
      );
      const none = JSON.stringify(await tool(client, "check_query", { query: through("status") }));
      expect.soft(key).toContain("Ask an administrator to check the data model");
      expect(key).not.toMatch(/customers/i);
      expect(said(key, "Customer ID")).toBe(said(none, "Status"));
      // describe_table tells no key there either.
      const table = (await tool(client, "describe_table", { tableId: orders })) as {
        data: { table: { fields: { name: string; foreignKey: unknown }[] } };
      };
      expect(
        table.data.table.fields.find((field) => field.name === "customer_id")?.foreignKey,
      ).toBeNull();
    } finally {
      await client.close();
    }

    const outcome = async (via: string) => {
      const events = await runEvents(ordersOnly, runRoutes.adHoc, {
        body: { query: through(via) },
      });
      return JSON.stringify(events.find((event) => event.type === "error"));
    };
    expect(said(await outcome("customer_id"), "Customer ID")).toBe(
      said(await outcome("status"), "Status"),
    );
  });

  it("is a key for someone who may see that table", async () => {
    const client = await connect(
      world.server,
      (await makeToken(world.clients.analyst, ["data:read"])).secret,
    );
    try {
      const checked = (await tool(client, "check_query", { query: through("customer_id") })) as {
        ok: boolean;
      };
      expect(checked.ok).toBe(true);
      const described = await tool(client, "describe_table", { tableId: orders });
      expect(described).toMatchObject({
        data: {
          table: {
            fields: expect.arrayContaining([
              expect.objectContaining({
                name: "customer_id",
                foreignKey: expect.objectContaining({ usable: true }),
              }),
            ]),
          },
        },
      });
    } finally {
      await client.close();
    }
  });
});

it("marks an incompatible visible link unusable in the table and the agent's description", async () => {
  const { admin, analyst } = world.clients;
  const db = new DatabaseSync(world.samplePath);
  try {
    db.exec("ALTER TABLE orders ADD COLUMN customer_code TEXT REFERENCES customers(id)");
  } finally {
    db.close();
  }
  await admin.ok(datasourceRoutes.sync, { params: { id: world.ids.source } });
  await world.server.services.jobs.runDue();
  const table = await admin.ok(metadataRoutes.table, { params: { id: orders } });
  expect(table.keyIssues?.fields).toContain(
    table.fields.find((f) => f.name === "customer_code")?.id,
  );
  const client = await connect(world.server, (await makeToken(analyst, ["data:read"])).secret);
  try {
    const described = await tool(client, "describe_table", { tableId: orders });
    expect(described).toMatchObject({
      data: {
        table: {
          fields: expect.arrayContaining([
            expect.objectContaining({
              name: "customer_code",
              foreignKey: expect.objectContaining({ usable: false }),
            }),
          ]),
        },
      },
    });
  } finally {
    await client.close();
  }
});
