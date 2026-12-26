import { afterAll, beforeAll, it } from "vitest";
import type { CombinedWorld } from "./support/combined-world.ts";
import { checkTransfer } from "./support/key-transfer.ts";
import { transferWorld } from "./support/transfer-world.ts";

/** Keys whose stored bytes are not what a reader shows of them: a replaced byte, an embedded zero. */

let world: CombinedWorld;
beforeAll(async () => {
  world = await transferWorld();
});
afterAll(() => world?.stop());

it("checks the bytes of a SQLite text key before a replacement or a zero hides a difference", async () => {
  await checkTransfer(
    world.clients.admin,
    { datasourceId: world.ids.shop, schema: null, table: "bad" },
    { datasourceId: world.ids.copy, schema: null, table: "other" },
    ["k", "nul"],
    null,
  );
});

it("keeps DuckDB text with an embedded zero distinct", async () => {
  await checkTransfer(
    world.clients.admin,
    { datasourceId: world.ids.ledger, schema: "main", table: "codes" },
    { datasourceId: world.ids.ledgerCopy, schema: "main", table: "codes" },
    ["k"],
    ["first", "second"],
  );
});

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
});
