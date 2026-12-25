import {
  call,
  col,
  datasourceRoutes,
  type Expr,
  runRoutes,
  type StructuredQuery,
} from "@novi/core";
import { afterAll, beforeAll, expect, it } from "vitest";
import { compute, type TestTable } from "../../../scripts/databricks-test-decimals.ts";
import { builtinEngines } from "../src/engines.ts";
import { DatabricksWorkspace, failed, result, type Sent } from "./support/databricks-workspace.ts";
import { runError, runResult } from "./support/sample-world.ts";
import { createTestServer, type TestClient, type TestServer } from "./support/server.ts";

/**
 * Sums, differences, and products of Databricks' widest decimals, asked as
 * a person builds them: through the pipeline to a workspace that computes
 * the statement it is sent (`scripts/databricks-test-decimals.ts`), with
 * ANSI_MODE on and off. The value is exact, or the person is told that a
 * number is past the largest.
 */

const TYPES = { total: "DECIMAL(38,18)", fee: "DECIMAL(38,18)", rate: "DECIMAL(10,2)" };

let workspace: DatabricksWorkspace;
let server: TestServer;
let admin: TestClient;
let datasourceId: string;
/** The one row there is, and the warehouse's setting. */
let row: TestTable["rows"][number] = {};
let ansi = true;
/** The value the warehouse answered last; null where the statement failed. */
let computed: string | null = null;

/** The catalog's statements answered for one table, and every other computed. */
function answer({ text, values }: Sent): object {
  const listed: [part: string, columns: number, rows: (string | null)[][]][] = [
    ["current_version()", 1, [["2026.45"]]],
    ["information_schema.schemata", 2, [["main", "shop"]]],
    ["information_schema.table_constraints", 9, []],
    ["information_schema.tables", 5, [["main", "shop", "orders", "MANAGED", null]]],
    [
      "information_schema.columns",
      8,
      Object.entries(TYPES).map(([name, type]) => [
        ...["shop", "orders", name, type.toLowerCase(), "YES"],
        ...[null, null, "main"],
      ]),
    ],
  ];
  for (const [part, columns, rows] of listed) {
    if (!text.includes(part)) continue;
    const named = Array.from({ length: columns }, (_, at) => [`c${at}`, "STRING"] as const);
    return result(named, rows);
  }
  const found = compute(text, values, { columns: TYPES, rows: [row] }, ansi);
  computed = "rows" in found ? (found.rows[0]?.[0] ?? null) : null;
  return "rows" in found
    ? result(found.columns, found.rows)
    : failed(found.fails.code, found.fails.message, found.fails.sqlState);
}

beforeAll(async () => {
  workspace = await DatabricksWorkspace.start();
  workspace.statement = answer;
  server = await createTestServer({ engines: builtinEngines() });
  admin = await server.setupAdmin();
  const created = await admin.ok(datasourceRoutes.create, {
    body: {
      name: "Lakehouse",
      engine: "databricks",
      settings: workspace.settings,
      access: "query",
      profiling: false,
    },
  });
  datasourceId = created.id;
  await server.services.jobs.runDue();
});

afterAll(async () => {
  await server?.stop();
  await workspace?.stop();
});

const question = (expr: Expr): { body: { query: StructuredQuery; fresh: boolean } } => ({
  body: {
    query: {
      type: "structured",
      version: 1,
      datasourceId,
      source: { type: "table", schema: "main.shop", table: "orders" },
      stages: [{ custom: [{ name: "It", expr }], fields: [{ type: "custom", name: "It" }] }],
    },
    // Asked of the warehouse each time.
    fresh: true,
  },
});

it("are exact to the last digit, or said to be past the largest, in either mode", async () => {
  const [total, fee, rate] = [col("total"), col("fee"), col("rate")];
  const cases: [Expr, TestTable["rows"][number], string | null][] = [
    [
      call("+", [total, fee]),
      { total: "9999999999999999999.999999999999999999", fee: "0.000000000000000002" },
      "10000000000000000000.000000000000000001",
    ],
    [call("+", [total, fee]), { total: "10000000000000000000", fee: "0.5" }, null],
    [
      call("*", [total, rate]),
      { total: "999999999.999999999999999999", rate: "0.07" },
      "69999999.99999999999999999993",
    ],
    [call("*", [total, rate]), { total: "1000000000", rate: "0.07" }, null],
  ];
  for (const mode of [true, false]) {
    ansi = mode;
    for (const [expr, values, exact] of cases) {
      row = { total: null, fee: null, rate: null, ...values };
      if (exact === null) {
        const error = await runError(admin, runRoutes.adHoc, question(expr));
        expect(error).toMatchObject({
          code: "query-failed",
          message: expect.stringMatching(/A number this question computes is past the largest/),
        });
      } else {
        const { columns, data, rowCount } = await runResult(admin, runRoutes.adHoc, question(expr));
        expect({ computed, rowCount }).toEqual({ computed: exact, rowCount: 1 });
        // It travels as the double nearest to it, and says that it does.
        expect(data).toEqual([[Number(exact)]]);
        expect(columns[0]?.lossy).toBe(true);
      }
    }
  }
});

it("are refused before anything is sent where no decimal has room for their places", async () => {
  let sent = 0;
  workspace.statement = (statement) => {
    sent += 1;
    return answer(statement);
  };
  const error = await runError(
    admin,
    runRoutes.adHoc,
    question(call("*", [col("total"), col("fee")])),
  );
  expect(error.message).toMatch(
    /cannot multiply “Total” and “Fee” exactly.*18 of them in “Total”.*“Round”/,
  );
  expect(sent).toBe(0);
});
