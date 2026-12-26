import { call, col, runRoutes, type StructuredQuery } from "@novi/core";
import { afterAll, beforeAll, expect, it } from "vitest";
import { buildCombinedWorld, type CombinedWorld, rowsOf } from "./support/combined-world.ts";
import { checkTransfer } from "./support/key-transfer.ts";
import { runError, runEvents, runResult } from "./support/sample-world.ts";

let world: CombinedWorld;
const marks = `CREATE TABLE marks(id INTEGER,k TEXT,label TEXT);
  INSERT INTO marks VALUES(1,'GB','plain'),(2,'\uFEFFGB','marked'),(3,'\uFEFF\uFEFFGB','twice');`;
beforeAll(async () => {
  world = await buildCombinedWorld({
    ledgerSql: `${marks}
      CREATE TABLE years(id INTEGER, d DATE, label VARCHAR);
      INSERT INTO years VALUES (1,'10000-01-01','far'),(2,'2024-01-01','near');`,
    shopSql: `${marks}
      CREATE TABLE exports(id INTEGER, day DATE, z DATETIME, offset_time DATETIME, wall DATETIME, mixed DATETIME, label TEXT);
      INSERT INTO exports VALUES
        (1,'2024-01-01 00:00:00','2024-01-01T00:00:00Z','2024-01-01T01:00:00+01:00','2024-01-01 00:00:00','2024-01-01T00:00:00Z','one'),
        (2,'2024-01-02 00:00:00','2024-01-02T00:00:00Z','2024-01-02T01:00:00+01:00','2024-01-02 00:00:00','2024-01-01T01:00:00+01:00','two');
      CREATE TABLE dated(id INTEGER, day DATE, z DATETIME);
      INSERT INTO dated VALUES (1,'2024-01-01 00:00:00','2024-01-01 00:00:00'),(2,NULL,NULL);
      CREATE TABLE blank(id INTEGER, day DATE, z DATETIME);
      INSERT INTO blank VALUES (3,NULL,NULL);
      CREATE TABLE none(id INTEGER, day DATE, z DATETIME);
      CREATE TABLE torn(id INTEGER, day DATE, z DATETIME);
      INSERT INTO torn VALUES (4,'2024-01-01 00:00:00','2024-01-01 00:00:00'),(5,'2024-01-01','2024-01-01T00:00:00Z');`,
  });
}, 60000);
afterAll(() => world?.stop());

it("keeps codes with zero, one and two leading marks apart locally and across sources", async () => {
  const { admin } = world.clients;
  const labels = ["plain", "marked", "twice"];
  const ledger = { datasourceId: world.ids.ledger, schema: "main", table: "marks" };
  for (const source of [
    { type: "table", schema: "main", table: "marks" } as const,
    world.joined("ledgerCopy", "marks"),
    world.joined("shop", "marks"),
  ]) {
    const query: StructuredQuery = {
      ...world.table("ledger", "marks"),
      stages: [
        {
          fields: [col("k"), col("label", { join: "m" })],
          joins: [
            {
              alias: "m",
              strategy: "left",
              source,
              on: call("=", [col("k"), col("k", { join: "m" })]),
            },
          ],
          orderBy: [{ by: col("id"), direction: "asc" }],
        },
      ],
    };
    const result = await runResult(admin, runRoutes.adHoc, { body: { query } });
    expect.soft(result.data).toEqual([["GB", "\uFEFFGB", "\uFEFF\uFEFFGB"], labels]);
  }
  await checkTransfer(
    admin,
    ledger,
    { ...ledger, datasourceId: world.ids.ledgerCopy },
    ["k"],
    labels,
  );
  await checkTransfer(
    admin,
    ledger,
    { ...ledger, datasourceId: world.ids.shop, schema: null },
    ["k"],
    labels,
  );
}, 60000);

it("matches consistently written days and instants through saved inputs", async () => {
  const a = { datasourceId: world.ids.shop, schema: null, table: "exports" };
  const b = { ...a, datasourceId: world.ids.copy };
  await checkTransfer(
    world.clients.admin,
    a,
    b,
    ["day", "z", "offset_time", "wall"],
    ["one", "two"],
  );
}, 60000);

it("refuses a spelling change within an input or across inputs for the same instant", async () => {
  const { admin } = world.clients;
  // Both sides can finish with the same spelling even when neither
  // input has a single representation for each instant.
  for (const [left, right] of [
    ["mixed", "mixed"],
    ["z", "mixed"],
    ["z", "offset_time"],
    ["z", "wall"],
  ] as const) {
    const query: StructuredQuery = {
      ...world.table("shop", "exports"),
      stages: [
        {
          joins: [
            {
              source: world.joined("copy", "exports"),
              strategy: "left",
              alias: "m",
              on: call("=", [col(left), col(right, { join: "m" })]),
            },
          ],
        },
      ],
    };
    const error = await runError(admin, runRoutes.adHoc, { body: { query } });
    expect.soft(error.message).toMatch(/stored|spelling|format/i);
    expect.soft(error.message).not.toMatch(/convert one side/i);
  }
});

/** Each row's id beside that of the row it matched, or the refusal. */
async function matched(from: string, to: string, key: string) {
  const events = await runEvents(world.clients.admin, runRoutes.adHoc, {
    body: {
      query: {
        ...world.table("shop", from),
        stages: [
          {
            fields: [col("id"), col("id", { join: "m" })],
            joins: [
              {
                source: world.joined("copy", to),
                strategy: "left",
                alias: "m",
                on: call("=", [col(key), col(key, { join: "m" })]),
              },
            ],
            orderBy: [{ by: col("id"), direction: "asc" }],
          },
        ],
      },
    },
  });
  const result = events.find((event) => event.type === "result")?.result;
  return result ? rowsOf(result) : events.find((event) => event.type === "error")?.error.message;
}

it.each(["day", "z"])(
  "joins on %s where one side holds no value of it",
  async (key) => {
    // Midnight written after the day is a spelling of its own, and nothing is none.
    expect(await matched("dated", "dated", key)).toEqual([
      [1, 1],
      [2, null],
    ]);
    for (const to of ["none", "blank"])
      expect.soft(await matched("dated", to, key), to).toEqual([
        [1, null],
        [2, null],
      ]);
    expect.soft(await matched("none", "dated", key)).toEqual([]);
    expect.soft(await matched("blank", "dated", key)).toEqual([[3, null]]);
    expect.soft(await matched("blank", "none", key)).toEqual([[3, null]]);
    // An input written in two ways is refused whatever the other holds.
    for (const other of ["none", "blank"]) {
      expect.soft(await matched("torn", other, key), other).toMatch(/one exact format/);
      expect.soft(await matched(other, "torn", key), other).toMatch(/one exact format/);
    }
  },
  60000,
);

it("refuses a visible day lost on loading even if its type promises equality", async () => {
  const { admin } = world.clients;
  const query: StructuredQuery = {
    ...world.table("ledger", "years"),
    options: { timeZone: "UTC" },
    stages: [{ fields: [col("id"), col("d")], orderBy: [{ by: col("id"), direction: "asc" }] }],
  };
  const local = await runResult(admin, runRoutes.adHoc, { body: { query } });
  expect(local.data[1]).toEqual([Date.UTC(10000, 0, 1), Date.UTC(2024, 0, 1)]);
  const a = { datasourceId: world.ids.ledger, schema: "main", table: "years" };
  await checkTransfer(
    admin,
    a,
    { ...a, datasourceId: world.ids.ledgerCopy },
    ["d"],
    null,
    /cannot be matched exactly.*(stored|read|load)/i,
  );
}, 60000);
