import { datasourceRoutes } from "@novi/core";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import { syncDatasource } from "../src/datasources/sync.ts";
import { fields, jobs, tables } from "../src/db/schema.ts";
import { type CountedDatabase, openCountedDatabase } from "./support/counted-database.ts";
import type { FakeTable } from "./support/fake-driver.ts";
import { createTestServer, type TestClient, type TestServer } from "./support/server.ts";

/**
 * What a sync writes: a page of new tables in one statement, a page of
 * tables that are as they were in one, and one of its own only for a table
 * that changed.
 */

const TABLES = 60;
const PAGES = 3;

const listing = (): FakeTable[] =>
  Array.from({ length: TABLES }, (_, index) => ({
    schema: `area_${index % 4}`,
    name: `ledger_${String(index).padStart(2, "0")}`,
    description: `Entries of ledger ${index}`,
    sortKey: ["id"],
    columns: [
      { name: "id", baseType: "integer", primaryKey: true },
      { name: "account_id", baseType: "integer" },
    ],
    foreignKeys: [
      {
        column: "account_id",
        references: { schema: "area_0", table: "ledger_00", column: "id" },
        enforced: true,
      },
    ],
  }));

let counted: CountedDatabase;
let server: TestServer;
let admin: TestClient;
let source: string;

beforeAll(async () => {
  counted = await openCountedDatabase();
  server = await createTestServer({ database: counted.database });
  admin = await server.setupAdmin();
  server.fake.password = "pw";
  server.fake.tables = listing();
  server.fake.pageSize = TABLES / PAGES;
  const made = await admin.ok(datasourceRoutes.create, {
    body: {
      name: "Ledger",
      engine: "fake",
      settings: { host: "h", database: "d", password: "pw" },
      access: "query",
    },
  });
  source = made.id;
  await server.services.db.delete(jobs);
});
afterAll(() => server.stop());

/** How many statements one sync ran that begin as each of these does. */
async function sync() {
  const ran = await counted.measure(() => syncDatasource(server.services, source));
  const count = (start: string) =>
    ran.queries.filter((query) => query.text.startsWith(start)).length;
  return {
    newTables: count('insert into "tables"'),
    tables: count('update "tables"'),
    fields: count('update "fields"'),
  };
}

const held = () => server.services.db.select().from(tables).where(eq(tables.datasourceId, source));

it("writes the tables of a page together, and a table of its own only when it changed", async () => {
  const first = await sync();
  expect(first.newTables).toBe(PAGES);
  const made = await held();
  expect(made).toHaveLength(TABLES);
  expect(made.every((table) => table.active && table.sortKey[0] === "id")).toBe(true);
  expect(await server.services.db.select().from(fields)).toHaveLength(2 * TABLES);

  // Nothing changed: a page's tables are marked read, and its schemas and fields looked over for
  // what is gone.
  const again = await sync();
  expect(again.newTables).toBe(0);
  expect(again.fields).toBe(PAGES);
  expect(again.tables).toBeLessThan(TABLES / 4);
  const round = (await held()).map((table) => table.seenRound);
  expect(new Set(round).size).toBe(1);
  expect(round[0]).not.toBe(made[0]?.seenRound);

  const changed = listing();
  const [one, two] = changed;
  if (!one || !two) throw new Error("No tables listed.");
  one.description = "Entries of the first ledger";
  two.kind = "view";
  server.fake.tables = changed;
  const third = await sync();
  expect(third.tables).toBe(again.tables + 2);
  const after = new Map((await held()).map((table) => [table.name, table]));
  expect(after.get("ledger_00")).toMatchObject({
    description: "Entries of the first ledger",
    found: { description: "Entries of the first ledger" },
  });
  expect(after.get("ledger_01")?.kind).toBe("view");
  expect(after.get("ledger_02")?.description).toBe("Entries of ledger 2");

  // One that goes is marked gone, and comes back as itself.
  server.fake.tables = changed.slice(1);
  await sync();
  expect((await held()).filter((table) => !table.active).map((table) => table.name)).toEqual([
    "ledger_00",
  ]);
  server.fake.tables = changed;
  await sync();
  const back = (await held()).find((table) => table.name === "ledger_00");
  expect(back).toMatchObject({ active: true, id: after.get("ledger_00")?.id });
});
