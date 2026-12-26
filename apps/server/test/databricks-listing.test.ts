import { datasourceRoutes } from "@novi/core";
import { afterAll, beforeAll, expect, it } from "vitest";
import { syncDatasource } from "../src/datasources/sync.ts";
import { builtinEngines } from "../src/engines.ts";
import { DatabricksWorkspace, result } from "./support/databricks-workspace.ts";
import { createTestServer, type TestClient, type TestServer } from "./support/server.ts";
import { listedTables } from "./support/tables.ts";

/**
 * A sync of a Databricks workspace whose catalog answers with something
 * else than it was asked: what Novi had of the tables stays, and the source
 * says why. What each answer is held to is
 * `packages/connectors/test/databricks.test.ts`'s to hold.
 */

let workspace: DatabricksWorkspace;
let server: TestServer;
let admin: TestClient;

beforeAll(async () => {
  workspace = await DatabricksWorkspace.start();
  server = await createTestServer({ engines: builtinEngines() });
  admin = await server.setupAdmin();
});

afterAll(async () => {
  await server?.stop();
  await workspace?.stop();
});

/** What the catalog gives besides what it was asked. */
interface Listing {
  catalog?: string;
  type?: string | null;
  /** Gives the first table alone, says there are more, and gives it again as the last page. */
  again?: boolean;
}

it("keeps the tables it has where a listing is of others, leaves out a type, or gives a page twice", async () => {
  let listing: Listing = {};
  let pages = 0;
  const table = (columns: number, rows: (string | null)[][]) =>
    result(
      Array.from({ length: columns }, (_, at) => [`c${at}`, "STRING"] as const),
      rows,
    );
  workspace.statement = ({ text, values }) => {
    const { catalog = "main", type = "VIEW", again = false } = listing;
    /** The value a condition on the tables' names has, where the statement has it. */
    const bound = (operator: string) =>
      values[new RegExp(`table_name ${operator} :(p\\d+)`).exec(text)?.[1] ?? ""];
    const [after, first, last] = [bound(">"), bound(">="), bound("<=")];
    const names = (again ? ["alpha"] : ["alpha", "beta"]).filter(
      (name) => (again || name > (after ?? "")) && name >= (first ?? "") && name <= (last ?? "z"),
    );
    if (text.includes("current_version()")) return table(1, [["2026.45"]]);
    if (text.includes("information_schema.catalogs")) return table(1, [["main"]]);
    if (text.includes("information_schema.schemata")) return table(2, [[catalog, "shop"]]);
    if (text.includes("information_schema.table_constraints")) return table(10, []);
    if (text.includes("information_schema.columns")) {
      return table(
        8,
        names.map((name) => ["shop", name, "id", "bigint", "NO", null, null, catalog]),
      );
    }
    pages += 1;
    const page = table(
      5,
      names.map((name) => [catalog, "shop", name, type, null]),
    );
    return { ...page, manifest: { ...page.manifest, truncated: again && pages === 1 } };
  };
  const { id } = await admin.ok(datasourceRoutes.create, {
    body: {
      name: "Lakehouse",
      engine: "databricks",
      settings: { ...workspace.settings, catalogs: "main" },
      access: "query",
      profiling: false,
    },
  });
  const synced = async (as: Listing) => {
    listing = as;
    pages = 0;
    const failed = await syncDatasource(server.services, id).then(
      () => false,
      () => true,
    );
    const { sync } = await admin.ok(datasourceRoutes.get, { params: { id } });
    const tables = (await listedTables(admin, id)).map(({ schema, name, kind }) => [
      `${schema}.${name}`,
      kind,
    ]);
    return { failed, tables, said: sync.lastError };
  };
  const kept = [
    ["main.shop.alpha", "view"],
    ["main.shop.beta", "view"],
  ];
  expect(await synced({})).toEqual({ failed: false, tables: kept, said: null });
  for (const [as, said] of [
    [{ catalog: "other" }, /some Novi had not asked for/],
    [{ type: null }, /an answer Novi cannot read/],
    [{ again: true }, /gave some twice/],
  ] as const) {
    expect(await synced(as)).toEqual({
      failed: true,
      tables: kept,
      said: expect.stringMatching(said),
    });
  }
  expect(await synced({})).toEqual({ failed: false, tables: kept, said: null });
});
