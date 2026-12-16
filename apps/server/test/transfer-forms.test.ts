import { call, col, runRoutes, type StructuredQuery } from "@novi/core";
import { afterAll, beforeAll, expect, it } from "vitest";
import { buildCombinedWorld, type CombinedWorld } from "./support/combined-world.ts";
import { checkTransfer } from "./support/key-transfer.ts";
import { runResult } from "./support/sample-world.ts";

let world: CombinedWorld;
const marks = `CREATE TABLE marks(id INTEGER,k TEXT,label TEXT);
  INSERT INTO marks VALUES(1,'GB','plain'),(2,'\uFEFFGB','marked'),(3,'\uFEFF\uFEFFGB','twice');`;
beforeAll(async () => {
  world = await buildCombinedWorld({
    ledgerSql: marks,
    shopSql: marks,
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
