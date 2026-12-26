import { DatabaseSync } from "node:sqlite";
import {
  call,
  col,
  dashboardRoutes,
  datasourceRoutes,
  lit,
  newId,
  permissionRoutes,
  type Query,
  questionRoutes,
  resultRows,
  runRoutes,
  type Stage,
} from "@novi/core";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import { syncDatasource } from "../src/datasources/sync.ts";
import { fields, queryExecutions, tables } from "../src/db/schema.ts";
import { profileDatasource } from "../src/pipeline/profile.ts";
import { valuesOf } from "../src/pipeline/values.ts";
import {
  buildSampleWorld,
  runError,
  runEvents,
  runResult,
  type SampleWorld,
} from "./support/sample-world.ts";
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
    CREATE VIEW listed AS SELECT name AS label, price FROM things;
    CREATE VIEW parted AS SELECT price FROM things UNION ALL SELECT name FROM things`);
  await sync();
}, 120_000);
afterAll(async () => {
  shop?.close();
  await world?.stop();
});

async function sync(id = world.ids.source) {
  await world.clients.admin.ok(datasourceRoutes.sync, { params: { id } });
  await world.server.services.jobs.runDue();
}
let connected = 0;
/** The same file connected again, as an administrator limits it. */
async function another(limits: { maxConnections?: number; statementLimit?: number }) {
  const { maxConnections = 2, statementLimit } = limits;
  const { id } = await world.clients.admin.ok(datasourceRoutes.create, {
    body: {
      name: `Another ${++connected}`,
      engine: "sqlite",
      settings: { path: world.samplePath, maxConnections },
      access: "none",
      ...(statementLimit === undefined ? {} : { statementLimit }),
    },
  });
  return id;
}
const synced = async (id: string) =>
  (await world.clients.admin.ok(datasourceRoutes.get, { params: { id } })).sync;
/** Each field of a table and its type, as the data model has them. */
async function types(table: string, id = world.ids.source) {
  const found = (await tablesWithFields(world.clients.admin, id)).find(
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
    ["price", "decimal", [1.5, null, 2], false],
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

it("finds the row of every value it shows, a number kept in a column of text included", async () => {
  shop.exec(`CREATE TABLE tags (id INTEGER, label STRING);
    CREATE TABLE marks (id INTEGER, code ANY) STRICT`);
  for (const [table, column] of [
    ["tags", "label"],
    ["marks", "code"],
  ] as const) {
    shop.exec(`INSERT INTO ${table} VALUES (1, 'Lamp'), (2, 7), (3, 12), (4, 2.5), (5, 'lamp 7'),
      (6, 9007199254740993), (7, NULL)`);
    await sync();
    expect(await types(table)).toMatchObject({ [column]: "string" });
    const ids = async (stage: Stage) => {
      const id = await save(
        "Found",
        over(table, { ...stage, orderBy: [{ by: col("id"), direction: "asc" }] }),
      );
      return (await read(id))[0]?.[2];
    };
    const matching = (fn: string, value: string) =>
      ids({ fields: [col("id")], filters: [call(fn, [col(column), lit(value)])] });
    const shown = await read(await save("All", over(table, { fields: [col(column)] })));
    expect(shown).toEqual([
      [column, "string", ["Lamp", "7", "12", "2.5", "lamp 7", "9007199254740993", null], false],
    ]);
    const listed = await choices(table, column);
    expect(listed).toHaveLength(6);
    const rows = [];
    for (const choice of listed) rows.push(await matching("=", String(choice)));
    expect(rows.flat().toSorted()).toEqual([1, 2, 3, 4, 5, 6]);
    expect(await matching("=", "07")).toEqual([]);
    expect(await matching("in", "12")).toEqual([3]);
    expect(await matching("contains", "7")).toEqual([2, 5, 6]);
    expect(await matching("starts-with", "7")).toEqual([2]);
    expect(await matching("!=", "7")).toEqual([1, 3, 4, 5, 6, 7]);
    // Lowered, grouped and sorted, it is the same text.
    const lowered = await save(
      "Lowered",
      over(table, {
        breakouts: [{ name: "v", expr: call("lower", [col(column)]) }],
        aggregations: [{ name: "n", expr: call("count", []) }],
        orderBy: [{ by: { type: "output", name: "v" }, direction: "asc" }],
      }),
    );
    expect((await read(lowered))[0]?.[2]).toEqual([
      "12",
      "2.5",
      "7",
      "9007199254740993",
      "lamp",
      "lamp 7",
      null,
    ]);
  }
});

it("offers no bytes to filter by, which it shows by their size", async () => {
  // Text that only looks like what is shown for bytes is a value like any other.
  shop.exec(`CREATE TABLE parts (label STRING, note TEXT, raw UUID);
    INSERT INTO parts VALUES ('Lamp', 'a', x'01'), (7, x'1122', x'02'), (x'1122', '<9 bytes>', NULL)`);
  // The sync alone, then the profile that keeps the list.
  await syncDatasource(world.server.services, world.ids.source);
  expect(await types("parts")).toEqual({ label: "string", note: "string", raw: "binary" });
  const shown = await save("Parts", over("parts", { fields: [col("label"), col("note")] }));
  expect((await read(shown)).map((column) => column[2])).toEqual([
    ["Lamp", "7", "<2 bytes>"],
    ["a", "<2 bytes>", "<9 bytes>"],
  ]);
  for (const profiled of [false, true]) {
    if (profiled) await profileDatasource(world.server.services, world.ids.source);
    expect(await choices("parts", "label")).toEqual(["7", "Lamp"]);
    expect((await choices("parts", "note")).toSorted()).toEqual(["<9 bytes>", "a"]);
    expect(await choices("parts", "raw")).toEqual([]);
  }
  // An engine that keeps bytes in columns of their own shows them alike.
  const result = await runResult(world.clients.viewer, runRoutes.adHoc, {
    body: { query: over("parts", { fields: [col("raw")] }) },
  });
  expect(result).toMatchObject({ data: [["<1 bytes>", "<1 bytes>", null]] });
  expect(valuesOf(result)).toEqual([]);
});

it("holds a row policy to the text a column shows", async () => {
  const { admin, regional } = world.clients;
  const marks = (await tablesWithFields(admin, world.ids.source)).find(
    (each) => each.name === "marks",
  );
  const { revision, grants } = await admin.ok(permissionRoutes.data, {
    params: { id: world.ids.source },
  });
  const groupId = grants.find((grant) => grant.rowPolicy !== undefined)?.groupId;
  if (!marks || !groupId) throw Error("Missing the table or the group");
  const held = {
    groupId,
    datasourceId: world.ids.source,
    scope: { kind: "table" as const, tableId: marks.id },
    level: "query" as const,
    rowPolicy: call("in", [col("code"), lit("12"), lit("Lamp")]),
  };
  await admin.ok(permissionRoutes.replaceData, {
    params: { id: world.ids.source },
    body: { revision, grants: [...grants, held] },
  });
  const result = await runResult(regional, runRoutes.adHoc, {
    body: { query: over("marks", { fields: [col("code")] }) },
  });
  expect(resultRows(result)).toEqual([{ code: "Lamp" }, { code: "12" }]);
});

it("reads a view's column by what the view shows, in every part of it", async () => {
  expect(await types("listed")).toEqual({ label: "string", price: "decimal" });
  expect(await choices("listed", "label")).toEqual(["7", "Lamp"]);
  expect(await types("parted")).toEqual({ price: "string" });
});

it("keeps adding up numbers over blank cells, and says what the field holds once there is text", async () => {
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
    message:
      "Sum needs a number, and Price is text. Choose another field, or correct Price and sync again.",
  });
  shop.exec("UPDATE things SET price = NULL WHERE id = 'f00d-2'");
  await sync();
  expect((await read(total))[0]?.[2]).toEqual([3.5]);
});

it("says of a filter and a row policy that a field's type changed, not that the field is gone", async () => {
  const { admin, regional } = world.clients;
  shop.exec("CREATE TABLE offers (item STRING, price EURO); INSERT INTO offers VALUES ('pen', 7)");
  await sync();
  const all = await save("Offers", over("offers", { fields: [col("item")] }));
  const sevens = await save(
    "Sevens",
    over("offers", { fields: [col("item")], filters: [call("=", [col("price"), lit(7)])] }),
  );
  const { id } = await admin.ok(dashboardRoutes.create, {
    body: { name: "Offers", collectionId: world.ids.shared },
  });
  const cardId = newId();
  const { revision } = await admin.ok(dashboardRoutes.get, { params: { id } });
  const target = { type: "column" as const, stage: 0, column: col("price") };
  await admin.ok(dashboardRoutes.save, {
    params: { id },
    body: {
      revision,
      name: "Offers",
      description: null,
      parameters: [{ id: "cost", name: "Cost", slug: "cost", type: "number" }],
      tabs: [],
      cards: [
        {
          id: cardId,
          tabId: null,
          kind: "question",
          questionId: all,
          x: 0,
          y: 0,
          w: 4,
          h: 4,
          wiring: [{ parameterId: "cost", target }],
        },
      ],
    },
  });
  const card = async (parameters: Record<string, number>) =>
    (
      await runEvents(world.clients.viewer, runRoutes.dashboard, {
        params: { id },
        body: { cardIds: [cardId], parameters },
      })
    ).find((event) => event.type === "error" || event.type === "result");
  const offers = (await tablesWithFields(admin, world.ids.source)).find(
    (each) => each.name === "offers",
  );
  const data = await admin.ok(permissionRoutes.data, { params: { id: world.ids.source } });
  const groupId = data.grants.find((grant) => grant.rowPolicy !== undefined)?.groupId;
  if (!offers || !groupId) throw Error("Missing the table or the group");
  await admin.ok(permissionRoutes.replaceData, {
    params: { id: world.ids.source },
    body: {
      revision: data.revision,
      grants: [
        ...data.grants,
        {
          groupId,
          datasourceId: world.ids.source,
          scope: { kind: "table", tableId: offers.id },
          level: "query",
          rowPolicy: call("=", [col("price"), lit(7)]),
        },
      ],
    },
  });
  const limited = { body: { query: over("offers", { fields: [col("item")] }) } };
  expect(await read(sevens)).toEqual([["item", "string", ["pen"], false]]);
  expect(await card({ cost: 7 })).toMatchObject({ type: "result" });
  expect(resultRows(await runResult(regional, runRoutes.adHoc, limited))).toEqual([
    { item: "pen" },
  ]);

  shop.exec("INSERT INTO offers VALUES ('desk', 'TBC')");
  await sync();
  const words =
    "Is needs values of one type: Price is text, and the value given is a number. Use text there, choose another field, or correct Price and sync again.";
  expect(await runError(world.clients.viewer, runRoutes.question, ask(sevens))).toMatchObject({
    code: "invalid-query",
    message: words,
  });
  expect(await card({ cost: 7 })).toMatchObject({
    error: {
      code: "invalid-query",
      message: `The filter “Cost” does not fit this question. ${words}`,
      details: { parameterId: "cost" },
    },
  });
  expect(await card({})).toMatchObject({ type: "result" });
  // The person a policy limits is not told which column it tests.
  expect(await runError(regional, runRoutes.adHoc, limited)).toMatchObject({
    code: "forbidden",
    message:
      "The row policy on Offers cannot be applied: a value in it is not of its column's type. Ask an administrator to correct it.",
  });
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

it("forgets the values of a column whose type changed, whatever a late profile saw", async () => {
  const { services } = world.server;
  const price = async () => {
    const found = (await tablesWithFields(world.clients.admin, world.ids.source)).find(
      (each) => each.name === "quotes",
    );
    const [field] = found?.fields ?? [];
    if (!field) throw Error("Missing the field");
    const [row] = await services.db
      .select({ baseType: fields.baseType, fingerprint: fields.fingerprint })
      .from(fields)
      .where(eq(fields.id, field.id));
    return row;
  };
  shop.exec("CREATE TABLE quotes (price EURO); INSERT INTO quotes VALUES (7), (12), ('TBC')");
  await sync();
  expect(await price()).toMatchObject({
    baseType: "string",
    fingerprint: { values: ["12", "7", "TBC"] },
  });
  // The sync alone, before the profile that follows it.
  shop.exec("UPDATE quotes SET price = 17 WHERE price = 'TBC'");
  await syncDatasource(services, world.ids.source);
  expect(await price()).toEqual({ baseType: "decimal", fingerprint: null });
  expect(await choices("quotes", "price")).toEqual([7, 12, 17]);

  // A profile that sampled the column as text ends after a sync has made a number of it.
  shop.exec("UPDATE quotes SET price = 'TBC' WHERE price = 17");
  await syncDatasource(services, world.ids.source);
  let changed = false;
  services.pipeline.hooks.add("afterExecute", async (view) => {
    if (changed || !view.tables.some((table) => table.table === "quotes")) return undefined;
    changed = true;
    shop.exec("UPDATE quotes SET price = 17 WHERE price = 'TBC'");
    await syncDatasource(services, world.ids.source);
    return undefined;
  });
  await profileDatasource(services, world.ids.source);
  expect(changed).toBe(true);
  expect(await price()).toEqual({ baseType: "decimal", fingerprint: null });
  expect(await choices("quotes", "price")).toEqual([7, 12, 17]);
  await profileDatasource(services, world.ids.source);
  expect(await price()).toMatchObject({ fingerprint: { min: 7, max: 17 } });
});

it("keeps no values of a profile that a pass of the same round overtook", async () => {
  const { services } = world.server;
  const id = world.ids.source;
  shop.exec("CREATE TABLE rates (price EURO); INSERT INTO rates VALUES (12), ('TBC')");
  await syncDatasource(services, id);
  // One table a pass: the round goes on, unfinished, while the profile reads and after it.
  const pass = () => syncDatasource(services, id, { limits: { budgetMs: 0 } });
  await pass();
  let changed = false;
  services.pipeline.hooks.add("afterExecute", async (view) => {
    if (changed || !view.tables.some((table) => table.table === "rates")) return undefined;
    changed = true;
    shop.exec("UPDATE rates SET price = 17 WHERE price = 'TBC'");
    while ((await types("rates")).price === "string") await pass();
    return undefined;
  });
  await profileDatasource(services, id);
  expect(changed).toBe(true);
  expect((await synced(id)).status).toBe("incomplete");
  expect(await choices("rates", "price")).toEqual([12, 17]);
  await syncDatasource(services, id);
  expect((await synced(id)).status).toBe("ok");
});

it("keeps no values of a profile two syncs overtook, though the type is the one it sampled", async () => {
  const { services } = world.server;
  shop.exec("CREATE TABLE terms (price EURO); INSERT INTO terms VALUES (12), ('TBC')");
  await syncDatasource(services, world.ids.source);
  let reads = 0;
  services.pipeline.hooks.add("afterExecute", async (view) => {
    if (!view.tables.some((table) => table.table === "terms") || ++reads !== 2) return undefined;
    // Its list is read. The column turns to numbers and back before it is written.
    shop.exec("UPDATE terms SET price = 17 WHERE price = 'TBC'");
    await syncDatasource(services, world.ids.source);
    expect(await types("terms")).toEqual({ price: "decimal" });
    shop.exec("UPDATE terms SET price = 'Ready' WHERE price = 17");
    await syncDatasource(services, world.ids.source);
    return undefined;
  });
  await profileDatasource(services, world.ids.source);
  expect(reads).toBeGreaterThan(2);
  expect(await types("terms")).toEqual({ price: "string" });
  expect(await choices("terms", "price")).toEqual(["12", "Ready"]);
  // The next pass takes the table first, and what it lists is kept.
  await profileDatasource(services, world.ids.source, { tables: 1, budgetMs: 60_000 });
  const [kept] = await services.db
    .select({ fingerprint: fields.fingerprint })
    .from(fields)
    .innerJoin(tables, eq(tables.id, fields.tableId))
    .where(eq(tables.name, "terms"));
  expect(kept?.fingerprint).toMatchObject({ values: ["12", "Ready"] });
});

it("reads the values as upkeep of the source, on the one connection it has", async () => {
  const id = await another({ maxConnections: 1 });
  await world.server.services.jobs.runDue();
  expect(await types("things", id)).toMatchObject({
    id: "string",
    raw: "binary",
    price: "decimal",
  });
  expect(await synced(id)).toMatchObject({ status: "ok", lastError: null });
  const runs = await world.server.services.db
    .select({ context: queryExecutions.context, userId: queryExecutions.userId })
    .from(queryExecutions)
    .where(eq(queryExecutions.datasourceId, id));
  // The table and the two views, besides what the profile read.
  expect(runs.length).toBeGreaterThanOrEqual(3);
  for (const run of runs) expect(run).toEqual({ context: "profile", userId: null });
});

it("reads no values of a source that runs no upkeep, and says so", async () => {
  const id = await another({ statementLimit: 1 });
  await world.server.services.jobs.runDue();
  expect(await types("things", id)).toMatchObject({ id: "decimal", name: "decimal" });
  const { status, lastError } = await synced(id);
  expect(status).toBe("ok");
  expect(lastError).toMatch(
    /^Novi could not read the values of some columns of \d+ tables \(“listed”, .* and others\), which tell their types\./,
  );
  expect(lastError).toMatch(/runs one statement at a time.*An administrator can let it run more/);
});

it("records only tables it has typed when its time runs out, and goes on after them", async () => {
  const id = await another({});
  const { services } = world.server;
  const seen: string[] = [];
  for (let pass = 0; pass < 100; pass++) {
    await syncDatasource(services, id, { limits: { budgetMs: 0 } });
    const { status } = await synced(id);
    for (const table of await tablesWithFields(world.clients.admin, id)) {
      if (seen.includes(table.name)) continue;
      seen.push(table.name);
      if (table.name === "things")
        expect(await types("things", id)).toMatchObject({ id: "string" });
      if (table.name === "parted") expect(await types("parted", id)).toEqual({ price: "string" });
    }
    if (status === "ok") break;
    expect(status).toBe("incomplete");
  }
  expect(seen.filter((name) => ["listed", "parted", "things"].includes(name))).toHaveLength(3);
  expect((await synced(id)).status).toBe("ok");
});

it("leaves the one column it cannot read as declared, and says of which table", async () => {
  shop.exec(`CREATE TABLE parsed (id UUID, doc TEXT);
    INSERT INTO parsed VALUES ('a-1', 'not JSON');
    ALTER TABLE parsed ADD COLUMN size STRING AS (json_extract(doc, '$.size')) VIRTUAL`);
  await sync();
  expect(await types("parsed")).toEqual({ id: "string", doc: "string", size: "decimal" });
  expect(await synced(world.ids.source)).toMatchObject({
    status: "ok",
    lastError: expect.stringMatching(/could not read the values of some columns of “parsed”/),
  });
  shop.exec("DROP TABLE parsed");
  await sync();
  expect((await synced(world.ids.source)).lastError).toBeNull();
});
