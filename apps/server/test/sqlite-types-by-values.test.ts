import { DatabaseSync } from "node:sqlite";
import {
  call,
  col,
  datasourceRoutes,
  lit,
  type Query,
  questionRoutes,
  runRoutes,
  type Stage,
} from "@novi/core";
import { afterAll, beforeAll, expect, it } from "vitest";
import { buildSampleWorld, runError, runResult, type SampleWorld } from "./support/sample-world.ts";
import { tablesWithFields } from "./support/tables.ts";

/**
 * SQLite takes a type name it does not know (`STRING`, `UUID`, `EURO`) for a
 * number's and keeps text under it as it is. A sync reads what such a
 * column of a table holds: numbers alone are a number, any text is text.
 */

let world: SampleWorld;
let shop: DatabaseSync;
beforeAll(async () => {
  world = await buildSampleWorld();
  shop = new DatabaseSync(world.samplePath);
  shop.exec(`CREATE TABLE things (id UUID, name STRING, price EURO, doc JSON, raw UUID, later STRING);
    INSERT INTO things VALUES ('f00d-1', 'Lamp', 1.5, '{"a":1}', x'0102', NULL),
      ('f00d-2', '7', '', NULL, NULL, NULL), ('f00d-3', 'Lamp', 2, NULL, NULL, NULL);
    CREATE VIEW listed AS SELECT name AS label, price FROM things`);
  await sync();
}, 120_000);
afterAll(async () => {
  shop?.close();
  await world?.stop();
});

async function sync() {
  await world.clients.admin.ok(datasourceRoutes.sync, { params: { id: world.ids.source } });
  await world.server.services.jobs.runDue();
}
/** Each field of a table and its type, as the data model has them. */
async function types(table: string) {
  const found = (await tablesWithFields(world.clients.admin, world.ids.source)).find(
    (each) => each.name === table,
  );
  return Object.fromEntries((found?.fields ?? []).map((field) => [field.name, field.baseType]));
}
async function choices(table: string, column: string) {
  const found = (await tablesWithFields(world.clients.admin, world.ids.source)).find(
    (each) => each.name === table,
  );
  const id = found?.fields.find((field) => field.name === column)?.id ?? "";
  const listed = await world.clients.admin.ok(runRoutes.fieldValues, { params: { id }, query: {} });
  return listed.values.map((each) => each.value);
}
const over = (table: string, stage: Stage): Query => ({ ...world.table(table), stages: [stage] });
const save = async (name: string, query: Query) =>
  (
    await world.clients.admin.ok(questionRoutes.create, {
      body: { name, collectionId: world.ids.shared, query },
    })
  ).id;
const ask = (id: string) => ({ params: { id }, body: { fresh: true } });
const read = async (id: string) => {
  const { columns, data } = await runResult(world.clients.viewer, runRoutes.question, ask(id));
  return columns.map(({ name, baseType, lossy }, index) => [
    name,
    baseType,
    data[index],
    lossy ?? false,
  ]);
};

it("shows, lists and filters text under a type name that says nothing of it", async () => {
  expect(await types("things")).toEqual({
    id: "string",
    name: "string",
    price: "decimal",
    doc: "json",
    raw: "binary",
    later: "decimal",
  });
  const all = await save(
    "Things",
    over("things", {
      fields: ["id", "name", "price", "doc"].map((name) => col(name)),
      orderBy: [{ by: col("id"), direction: "asc" }],
    }),
  );
  expect(await read(all)).toEqual([
    ["id", "string", ["f00d-1", "f00d-2", "f00d-3"], false],
    ["name", "string", ["Lamp", "7", "Lamp"], false],
    ["price", "decimal", [1.5, null, 2], true],
    ["doc", "json", ['{"a":1}', null, null], false],
  ]);
  // Before the profile that follows a sync has listed them, and after.
  const names = await choices("things", "name");
  expect(names.toSorted()).toEqual(["7", "Lamp"]);
  expect((await choices("things", "id")).toSorted()).toEqual(["f00d-1", "f00d-2", "f00d-3"]);
  for (const [name, ids] of [
    ["Lamp", ["f00d-1", "f00d-3"]],
    ["7", ["f00d-2"]],
  ] as const) {
    const filtered = await save(
      `Things called ${name}`,
      over("things", {
        fields: [col("id")],
        filters: [call("=", [col("name"), lit(name)])],
        orderBy: [{ by: col("id"), direction: "asc" }],
      }),
    );
    expect(await read(filtered)).toEqual([["id", "string", ids, false]]);
  }
});

it("reads a view's column by the table's it shows", async () => {
  expect(await types("listed")).toEqual({ label: "string", price: "decimal" });
  expect(await choices("listed", "label")).toEqual(["7", "Lamp"]);
});

it("keeps adding up numbers over blank cells, and says a sum needs a number once there is text", async () => {
  const total = await save(
    "Total",
    over("things", { aggregations: [{ name: "total", expr: call("sum", [col("price")]) }] }),
  );
  expect((await read(total))[0]?.[2]).toEqual([3.5]);
  await sync();
  expect((await read(total))[0]?.[2]).toEqual([3.5]);
  shop.exec("UPDATE things SET price = 'on request' WHERE id = 'f00d-2'");
  await sync();
  expect((await types("things")).price).toBe("string");
  expect(await runError(world.clients.viewer, runRoutes.question, ask(total))).toMatchObject({
    code: "invalid-query",
    message: "Sum needs a number.",
  });
  shop.exec("UPDATE things SET price = NULL WHERE id = 'f00d-2'");
  await sync();
  expect((await read(total))[0]?.[2]).toEqual([3.5]);
});

it("keeps the type it knew while a table has no values, and reads it once there are some", async () => {
  shop.exec("UPDATE things SET later = 'soon' WHERE id = 'f00d-1'");
  await sync();
  expect(await types("things")).toMatchObject({ later: "string", name: "string" });
  shop.exec("CREATE TEMP TABLE aside AS SELECT * FROM things; DELETE FROM things");
  await sync();
  expect(await types("things")).toMatchObject({
    id: "string",
    name: "string",
    price: "decimal",
    raw: "binary",
    later: "string",
  });
  expect(await types("listed")).toEqual({ label: "string", price: "decimal" });
  shop.exec("INSERT INTO things SELECT * FROM aside; UPDATE things SET later = 4");
  await sync();
  expect((await types("things")).later).toBe("decimal");
});
