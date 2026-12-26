import { DatabaseSync } from "node:sqlite";
import { call, col, runRoutes, type StructuredQuery } from "@novi/core";
import { afterAll, beforeAll, expect, it } from "vitest";
import type { CombinedWorld } from "./support/combined-world.ts";
import { checkTransfer } from "./support/key-transfer.ts";
import { runError, runResult } from "./support/sample-world.ts";
import { transferWorld } from "./support/transfer-world.ts";

let world: CombinedWorld;
beforeAll(async () => {
  world = await transferWorld();
});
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
);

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
});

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
