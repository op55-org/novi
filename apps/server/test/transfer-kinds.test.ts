import { call, col, metadataRoutes, runRoutes } from "@novi/core";
import { afterAll, beforeAll, expect, it } from "vitest";
import type { CombinedWorld } from "./support/combined-world.ts";
import { checkTransfer } from "./support/key-transfer.ts";
import { runError } from "./support/sample-world.ts";
import { tablesWithFields } from "./support/tables.ts";
import { transferWorld } from "./support/transfer-world.ts";

/** Keys of every kind, from DuckDB, between two engines, and of times as each is configured to be read. */

let world: CombinedWorld;
beforeAll(async () => {
  world = await transferWorld();
});
afterAll(() => world?.stop());

it("matches DuckDB codes, dates and flags in either direction", async () => {
  await checkTransfer(
    world.clients.admin,
    { datasourceId: world.ids.ledger, schema: "main", table: "clean" },
    { datasourceId: world.ids.ledgerCopy, schema: "main", table: "clean" },
    ["k", "email", "uid", "d", "flag", "n"],
    ["exact"],
  );
});

it("compares SQLite text and a column of another engine in either order", async () => {
  await checkTransfer(
    world.clients.admin,
    { datasourceId: world.ids.shop, schema: null, table: "clean" },
    { datasourceId: world.ids.ledger, schema: "main", table: "clean" },
    ["k"],
    ["exact"],
  );
});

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
});
