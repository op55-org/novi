import { DatabaseSync } from "node:sqlite";
import { call, col, metadataRoutes, runRoutes, type StructuredQuery } from "@novi/core";
import { afterAll, beforeAll, expect, it } from "vitest";
import { buildCombinedWorld, type CombinedWorld } from "./support/combined-world.ts";
import { checkTransfer } from "./support/key-transfer.ts";
import { runError, runResult } from "./support/sample-world.ts";
import { tablesWithFields } from "./support/tables.ts";

let world: CombinedWorld;
beforeAll(async () => {
  world = await buildCombinedWorld({
    cacheTtlSeconds: 300,
    shopSql: `
 CREATE TABLE clean(id INTEGER PRIMARY KEY,k TEXT,email TEXT,uid TEXT,label TEXT) STRICT;
 INSERT INTO clean VALUES(1,'GB','alice@demo.example','f9e87800-683f-4b28-9733-87d5685255aa','exact');
 CREATE TABLE times(id INTEGER PRIMARY KEY,s BIGINT,ms INTEGER,utc DATETIME,rolled DATETIME,wall DATETIME,ts TIMESTAMP,d DATE,iso TEXT,label TEXT);
 INSERT INTO times VALUES(1,1704067200,1704067200000,'2024-01-01T00:00:00.123Z','2024-01-01T00:00:00.1237Z',1704067200123,1704067200123,1704067200123,'2024-01-01T00:00:00.123Z','exact');
 CREATE TABLE facts(id INTEGER PRIMARY KEY,flag BOOLEAN,d DATE,n BIGINT,label TEXT);
 INSERT INTO facts VALUES(1,1,'2026-01-02',9007199254740993,'yes'),(2,0,'2026-01-03',2,'no');
 CREATE TABLE bad(id INTEGER PRIMARY KEY,k TEXT,nul TEXT,good TEXT,label TEXT);
 CREATE TABLE other(id INTEGER PRIMARY KEY,k TEXT,nul TEXT,good TEXT,label TEXT);
 INSERT INTO bad VALUES (1,CAST(x'ff' AS TEXT),CAST(x'610062' AS TEXT),'GB','wrong');
 INSERT INTO other VALUES (1,CAST(x'fe' AS TEXT),CAST(x'610063' AS TEXT),'GB','right');`,
    ledgerSql:
      "CREATE TABLE clean(id INTEGER,k VARCHAR,email VARCHAR,uid VARCHAR,d DATE,flag BOOLEAN,n BIGINT,label VARCHAR); INSERT INTO clean VALUES(1,'GB','alice@demo.example','f9e87800-683f-4b28-9733-87d5685255aa','2026-01-02',true,9007199254740993,'exact'); CREATE TABLE codes AS SELECT 1 AS id,'a'||chr(0)||'b' AS k, 'first' AS label UNION ALL SELECT 2,'a'||chr(0)||'c','second';",
  });
}, 180_000);
afterAll(() => world?.stop());

it.each([
  ["clean", ["k", "email", "uid"], ["exact"]],
  ["facts", ["flag", "d", "n"], ["yes", "no"]],
] as const)(
  "matches clean SQLite keys from %s across saved steps",
  async (table, fields, labels) => {
    await checkTransfer(
      world.clients.admin,
      { datasourceId: world.ids.shop, schema: null, table },
      { datasourceId: world.ids.copy, schema: null, table },
      fields,
      labels,
    );
  },
  60000,
);

it("matches DuckDB codes, dates and flags in either direction", async () => {
  await checkTransfer(
    world.clients.admin,
    { datasourceId: world.ids.ledger, schema: "main", table: "clean" },
    { datasourceId: world.ids.ledgerCopy, schema: "main", table: "clean" },
    ["k", "email", "uid", "d", "flag", "n"],
    ["exact"],
  );
}, 180_000);

it("compares SQLite text and a column of another engine in either order", async () => {
  await checkTransfer(
    world.clients.admin,
    { datasourceId: world.ids.shop, schema: null, table: "clean" },
    { datasourceId: world.ids.ledger, schema: "main", table: "clean" },
    ["k"],
    ["exact"],
  );
}, 180_000);

it("checks each declared and inferred text output of a SQL question", async () => {
  const both = {
    table: "clean",
    schema: null,
    sql: "SELECT id,k,upper(k) AS e,CAST(k AS TEXT) AS x,id+1 AS n,label FROM clean",
  };
  await checkTransfer(
    world.clients.admin,
    { ...both, datasourceId: world.ids.shop },
    { ...both, datasourceId: world.ids.copy },
    ["k", "e", "x", "n"],
    ["exact"],
  );
}, 180_000);

it("checks the bytes of a SQLite text key before a replacement or a zero hides a difference", async () => {
  await checkTransfer(
    world.clients.admin,
    { datasourceId: world.ids.shop, schema: null, table: "bad" },
    { datasourceId: world.ids.copy, schema: null, table: "other" },
    ["k", "nul"],
    null,
  );
}, 180_000);

it("keeps a check with its input column and load, including a cached input", async () => {
  const admin = world.clients.admin;
  const query = (field: string): StructuredQuery => ({
    ...world.table("shop", "bad"),
    stages: [
      {
        fields: [col("k"), col("good"), col("label", { join: "j" })],
        joins: [
          {
            alias: "j",
            strategy: "left",
            source: world.joined("copy", "other"),
            on: call("=", [col(field), col("good", { join: "j" })]),
          },
        ],
      },
    ],
  });
  const read = async (field: string, fresh = false) =>
    (await runResult(admin, runRoutes.adHoc, { body: { query: query(field), fresh } })).data.at(-1);
  const refused = async () =>
    expect(
      (await runError(admin, runRoutes.adHoc, { body: { query: query("k") } })).message,
    ).toMatch(/cannot be matched exactly/);
  expect(await read("good")).toEqual(["right"]);
  await refused();
  const db = new DatabaseSync(world.shopPath);
  try {
    db.exec("UPDATE bad SET k='GB'");
    expect(await read("k", true)).toEqual(["right"]);
    db.exec("UPDATE bad SET k=CAST(x'ff' AS TEXT)");
    expect(
      (await runError(admin, runRoutes.adHoc, { body: { query: query("k"), fresh: true } }))
        .message,
    ).toMatch(/cannot be matched exactly/);
  } finally {
    db.close();
  }
});

it("keeps DuckDB text with an embedded zero distinct", async () => {
  await checkTransfer(
    world.clients.admin,
    { datasourceId: world.ids.ledger, schema: "main", table: "codes" },
    { datasourceId: world.ids.ledgerCopy, schema: "main", table: "codes" },
    ["k"],
    ["first", "second"],
  );
}, 180_000);

it("checks inferred SQLite text before the SQL output reader decodes its bytes", async () => {
  const from = (datasourceId: string, table: string) => ({
    datasourceId,
    schema: null,
    table,
    sql: `SELECT id,CAST(k AS TEXT) AS k,label FROM ${table}`,
  });
  await checkTransfer(
    world.clients.admin,
    from(world.ids.shop, "bad"),
    from(world.ids.copy, "other"),
    ["k"],
    null,
  );
}, 180_000);

it("matches a time read whole by its configured reader", async () => {
  const admin = world.clients.admin;
  for (const datasourceId of [world.ids.shop, world.ids.copy]) {
    const table = (await tablesWithFields(admin, datasourceId)).find((t) => t.name === "times");
    if (!table) throw Error();
    for (const expected of table.fields) {
      if (!["s", "ms", "wall", "ts", "d", "iso"].includes(expected.name)) continue;
      await admin.ok(metadataRoutes.updateField, {
        params: { id: expected.id },
        body: {
          expected,
          temporalStorage:
            expected.name === "s"
              ? "epoch-seconds"
              : expected.name === "iso"
                ? "iso-text"
                : "epoch-ms",
        },
      });
    }
  }
  const a = { datasourceId: world.ids.shop, schema: null, table: "times" },
    b = { ...a, datasourceId: world.ids.copy };
  await checkTransfer(admin, a, b, ["s", "ms", "utc", "wall", "ts", "iso", "d"], ["exact"]);
  await checkTransfer(admin, a, b, ["rolled"], null);
  const query = {
    ...world.table("shop", "times"),
    stages: [
      {
        joins: [
          {
            alias: "j",
            strategy: "left" as const,
            source: world.joined("copy", "times"),
            on: call("=", [col("s"), col("ms", { join: "j" })]),
          },
        ],
      },
    ],
  };
  expect((await runError(admin, runRoutes.adHoc, { body: { query } })).message).toMatch(
    /cannot be matched exactly.*seconds.*milliseconds/i,
  );
}, 180_000);

it("carries the source check through an identity column after combining", async () => {
  const { admin } = world.clients;
  const query = (name: string): StructuredQuery => ({
    ...world.table("shop", name),
    stages: [
      {
        joins: [
          {
            alias: "f",
            strategy: "left",
            source: world.joined("copy", "clean"),
            on: call("=", [col("id"), col("id", { join: "f" })]),
          },
        ],
        custom: [
          { name: "first", expr: col("k") },
          { name: "alias", expr: { type: "custom", name: "first" } },
        ],
        fields: [{ type: "custom", name: "alias" }],
      },
      {
        joins: [
          {
            alias: "m",
            strategy: "left",
            source: world.table("shop", "clean").source,
            on: call("=", [col("alias"), col("k", { join: "m" })]),
          },
        ],
        fields: [col("alias"), col("label", { join: "m" })],
      },
    ],
  });
  const good = await runResult(admin, runRoutes.adHoc, { body: { query: query("clean") } });
  expect(good.data.at(-1)).toEqual(["exact"]);
  const rejected = await runError(admin, runRoutes.adHoc, { body: { query: query("bad") } });
  expect(rejected.message).toMatch(/cannot be matched exactly.*(stored|read|load)/i);
  expect(rejected.message).not.toMatch(/convert one side/i);
});
