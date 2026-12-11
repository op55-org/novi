import { type DataGrant, datasourceRoutes, newId, permissionRoutes } from "@novi/core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildWorld, type World } from "./support/world.ts";

/**
 * The data permissions screen reads a source's grants with the tables and
 * schemas they name, and how many tables the source holds in how many
 * schemas, never every table; it lists schemas a part at a time with a
 * search, for administrators alone.
 *
 * The world (`support/world.ts`): Shop holds `public.orders`,
 * `public.customers`, and `hr.salaries`; Everyone has `none` on the `hr`
 * schema, and Sales `query` on `orders` with a row policy.
 */

let world: World;

beforeAll(async () => {
  world = await buildWorld();
});
afterAll(() => world.server.stop());

const read = () => world.admin.ok(permissionRoutes.data, { params: { id: world.ids.source } });

describe("what the grants name", () => {
  it("comes with the grants: their tables without fields, their schemas, and the counts", async () => {
    const data = await read();
    expect(data.tables.map((table) => [table.id, table.schema, table.name])).toEqual([
      [world.ids.orders, "public", "orders"],
    ]);
    expect(data.tables[0]).not.toHaveProperty("fields");
    expect(data.schemas).toEqual([{ name: "hr", tableCount: 1 }]);
    expect({ tables: data.tableCount, schemas: data.schemaCount }).toEqual({
      tables: 3,
      schemas: 2,
    });
  });

  it("follows a replace, which answers them too, and counts a schema with no tables as none", async () => {
    const data = await read();
    const grant = (scope: DataGrant["scope"]): DataGrant => ({
      groupId: world.ids.analysts,
      datasourceId: world.ids.source,
      scope,
      level: "view",
    });
    const replaced = await world.admin.ok(permissionRoutes.replaceData, {
      params: { id: world.ids.source },
      body: {
        revision: data.revision,
        grants: [
          ...data.grants,
          grant({ kind: "table", tableId: world.ids.customers }),
          grant({ kind: "schema", schema: "public" }),
          grant({ kind: "schema", schema: "archive" }),
        ],
      },
    });
    expect(replaced.tables.map((table) => table.name)).toEqual(["customers", "orders"]);
    expect(replaced.schemas).toEqual([
      { name: "archive", tableCount: 0 },
      { name: "hr", tableCount: 1 },
      { name: "public", tableCount: 2 },
    ]);
    const again = await read();
    expect(again.tables).toEqual(replaced.tables);
    expect(again.schemas).toEqual(replaced.schemas);
    await world.admin.ok(permissionRoutes.replaceData, {
      params: { id: world.ids.source },
      body: { revision: again.revision, grants: data.grants },
    });
  });
});

describe("the schemas list", () => {
  const schemas = (query: { q?: string; cursor?: string; limit?: number } = {}) =>
    world.admin.ok(permissionRoutes.dataSchemas, { params: { id: world.ids.source }, query });

  it("comes a part at a time, by name, with how many tables each holds", async () => {
    const first = await schemas({ limit: 1 });
    expect(first.schemas).toEqual([{ name: "hr", tableCount: 1 }]);
    expect(first.nextCursor).not.toBeNull();
    const second = await schemas({ limit: 1, cursor: first.nextCursor ?? undefined });
    expect(second).toEqual({ schemas: [{ name: "public", tableCount: 2 }], nextCursor: null });
    expect(await schemas()).toEqual({
      schemas: [
        { name: "hr", tableCount: 1 },
        { name: "public", tableCount: 2 },
      ],
      nextCursor: null,
    });
  });

  it("finds words in a schema's name, ignoring case, and matches a wildcard literally", async () => {
    expect((await schemas({ q: "PUB" })).schemas).toEqual([{ name: "public", tableCount: 2 }]);
    expect((await schemas({ q: "%" })).schemas).toEqual([]);
  });

  it("is for administrators alone, and goes on only from its own cursor", async () => {
    const asked = { params: { id: world.ids.source }, query: {} };
    for (const person of [world.analyst, world.seller, world.viewer]) {
      await person.fails(permissionRoutes.dataSchemas, asked, "forbidden");
    }
    const other = await world.admin.ok(datasourceRoutes.create, {
      body: {
        name: "Other",
        engine: "fake",
        settings: { host: "h", database: "d", password: "pw" },
        access: "none",
      },
    });
    const first = await schemas({ limit: 1 });
    await world.admin.fails(
      permissionRoutes.dataSchemas,
      { params: { id: other.id }, query: { cursor: first.nextCursor ?? undefined } },
      "invalid-request",
    );
    await world.admin.fails(
      permissionRoutes.dataSchemas,
      { params: { id: newId(Date.now()) }, query: {} },
      "not-found",
    );
  });
});
