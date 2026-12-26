import { expect } from "vitest";
import { athenaDriver, type IntrospectedTable } from "../../src/index.ts";
import { ATHENA_KEY } from "../support/athena-standin.ts";
import type { ConformanceDescriptor, Engine } from "../support/conformance.ts";
import { contextFor } from "../support/languages.ts";
import { asked, STATEMENTS, startServed, stopServed } from "./trino.ts";

/**
 * Amazon Athena's part in the drivers' tests: a stand-in for its API
 * (`support/athena-standin.ts`), in a process of its own, whose queries run
 * on DuckDB. It holds the driver to Athena's documented API; Athena itself
 * has run none of these cases. `athena.live.test.ts` runs what an account
 * named by NOVI_TEST_ATHENA_REGION can show.
 */

/** Settings that reach a stand-in on `port`, with `extra` over them. */
export const athenaSettings = (port: number, extra: Record<string, unknown> = {}) => ({
  region: "eu-west-1",
  ...ATHENA_KEY,
  workgroup: "primary",
  catalog: "AwsDataCatalog",
  schema: "shop",
  maxConnections: 1,
  endpoint: `http://127.0.0.1:${port}`,
  ...extra,
});

/** What a listing of the fixture must say: types as Glue names them, and an Iceberg table's as Athena does. */
export function fixtureListing(tables: readonly IntrospectedTable[]): void {
  expect(tables.map((table) => [table.schema, table.name, table.kind])).toEqual([
    ["archive", "old_orders", "table"],
    ["shop", "big_orders", "view"],
    ["shop", "customers", "table"],
    ["shop", "orders", "table"],
    ["shop", "types_demo", "table"],
  ]);
  const customers = tables[2];
  expect(customers).toMatchObject({ description: "People who buy", rowEstimate: null });
  expect(customers?.columns).toMatchObject([
    { name: "id", databaseType: "int", baseType: "integer", nullable: true, position: 0 },
    { name: "name", databaseType: "string", baseType: "string", description: "Full name" },
  ]);
  const orders = tables[3];
  expect(orders).toMatchObject({
    partitionKey: ["region"],
    sortKey: [],
    mainTime: null,
    description: null,
  });
  expect(orders?.columns).toMatchObject([
    { name: "id" },
    { name: "customer_id" },
    { name: "total", databaseType: "decimal(12,2)", baseType: "decimal", temporalStorage: null },
    { name: "created_at", databaseType: "timestamp", temporalStorage: "local" },
    // The column it is partitioned by, after the others.
    { name: "region", position: 4 },
  ]);
  const types = new Map(tables[4]?.columns.map((column) => [column.name, column]));
  expect(types.has("dropped_since")).toBe(false);
  expect(types.get("instant")).toMatchObject({
    databaseType: "timestamp(6) with time zone",
    baseType: "datetime",
    temporalStorage: "instant",
  });
  expect(types.get("doc")).toMatchObject({ databaseType: 'row("a" integer)', baseType: "json" });
  expect(types.get("label")).toMatchObject({ description: "As Glue keeps it" });
  for (const column of tables.flatMap((table) => table.columns)) {
    expect(column).toMatchObject({ primaryKey: false, declaredPrimaryKey: false });
  }
}

async function start(): Promise<Engine> {
  const { port, child } = await startServed("athena-serve.ts");
  const settings = (extra?: Record<string, unknown>) => athenaSettings(port, extra);
  return {
    ...STATEMENTS,
    driver: athenaDriver(),
    config: settings(),
    context: contextFor("athena"),
    engineLimit: {
      lacking: "Athena takes no time limit with a query: the account has one for all of them",
    },
    schema: "shop",
    comments: true,
    wideDecimals: true,
    createdAt: "local",
    // A row is written as text that is not JSON, so the dialect casts one, and so does this.
    typesDemo:
      "SELECT id, small_int, big_int, ratio, amount, wide, flag, day, local_ts, instant, clock, CAST(doc AS json) AS doc, bytes, label FROM types_demo ORDER BY id",
    timeBounds: [
      ["SELECT DATE '0001-01-01' AS edge", Date.parse("0001-01-01")],
      ["SELECT DATE '9999-12-31' AS edge", Date.parse("9999-12-31")],
      ["SELECT CAST('0001-01-01 00:00:00' AS timestamp(3)) AS edge", Date.parse("0001-01-01")],
      [
        "SELECT CAST('9999-12-31 23:59:59.999' AS timestamp(3)) AS edge",
        Date.parse("9999-12-31T23:59:59.999Z"),
      ],
      [
        "SELECT CAST('2024-03-10 12:30:00.123 UTC' AS timestamp(3) with time zone) AS edge",
        Date.parse("2024-03-10T12:30:00.123Z"),
      ],
      ["SELECT TIME '00:00:00' AS edge", "00:00:00"],
      ["SELECT TIME '23:59:59.999999' AS edge", "23:59:59.999999"],
    ],
    listing: fixtureListing,
    stopWithinMs: 1500,
    rowPastRoom: "engine",
    confirmsStops: true,
    readIn: "bytes",
    running: async (runId) =>
      (await asked(port, `running?label=novi-run-${runId}`)) as number | null,
    failures: [
      {
        name: "a port nothing listens on",
        config: settings({ endpoint: "http://127.0.0.1:1" }),
        code: "datasource-unavailable",
        message: /127\.0\.0\.1:1\b/,
      },
      {
        name: "a cloud metadata address",
        config: settings({ endpoint: "https://169.254.169.254" }),
        code: "forbidden",
        message: /link-local/,
      },
      {
        name: "a host the operator does not allow",
        config: settings(),
        context: contextFor("athena", { allowedHosts: ["db.internal"] }),
        code: "forbidden",
        message: /NOVI_ALLOWED_HOSTS/,
      },
      {
        name: "plain HTTP to another machine",
        config: settings({ endpoint: "http://athena.eu-west-1.amazonaws.com" }),
        code: "invalid-request",
        message: /https address/,
      },
      {
        name: "a key AWS does not know",
        config: settings({ accessKeyId: "AKIASOMEONEELSE00001" }),
        code: "datasource-unavailable",
        message: /did not recognize the access key/,
      },
      {
        name: "a wrong secret",
        config: settings({ secretAccessKey: "not-the-secret" }),
        code: "datasource-unavailable",
        message: /secret access key/,
      },
      {
        name: "a workgroup that is not there",
        config: settings({ workgroup: "nobody" }),
        code: "datasource-unavailable",
        message: /no workgroup named "nobody"/,
      },
      {
        name: "a catalog that is not there",
        config: settings({ catalog: "nowhere" }),
        code: "datasource-unavailable",
        message: /no data catalog named "nowhere"/,
      },
      {
        name: "no region",
        config: settings({ region: "" }),
        code: "invalid-request",
        message: /region/,
      },
    ],
    async stop() {
      const problems = await asked(port, "problems");
      await stopServed(child);
      expect(problems).toEqual([]);
    },
  };
}

export const ATHENA: ConformanceDescriptor = {
  id: "athena",
  instances: [{ name: "Amazon Athena stand-in", start }],
};
