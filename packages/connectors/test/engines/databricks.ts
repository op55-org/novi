import { expect } from "vitest";
import {
  type Connection,
  type Driver,
  databricksDriver,
  type IntrospectedTable,
} from "../../src/index.ts";
import type { ConformanceDescriptor, Engine } from "../support/conformance.ts";
import { contextFor } from "../support/languages.ts";

/**
 * Databricks' part in the drivers' tests: the conformance suite on the SQL
 * warehouse `NOVI_TEST_DATABRICKS_URL` names
 * (`https://token:<token>@<workspace>/<warehouse id>?catalog=<catalog>`),
 * in a schema of this process's own. With none, its cases are skipped and
 * say so; Databricks' own tests run on a stand-in for its API
 * (`databricks.test.ts`).
 */
export const DATABRICKS: ConformanceDescriptor = {
  id: "databricks",
  instances: [
    {
      name: "Databricks",
      start: async () => {
        const warehouse = process.env.NOVI_TEST_DATABRICKS_URL;
        if (warehouse === undefined || warehouse === "") {
          return {
            lacking: "No Databricks warehouse: set NOVI_TEST_DATABRICKS_URL to run it on one",
          };
        }
        return startWarehouse(warehouse);
      },
    },
  ],
};

/** The whole numbers from 1 to `count`, as `g`. */
const numbers = (count: number): string =>
  `(SELECT id AS g FROM RANGE(1, ${count} + 1)) AS numbers`;

/** The fixture's own statements, which the driver refuses: sent as the API takes them, one at a time. */
async function administer(target: URL, statements: readonly string[]): Promise<void> {
  const ask = async (path: string, body?: object) => {
    const response = await fetch(`${target.origin}/api/2.0/sql/statements${path}`, {
      method: body === undefined ? "GET" : "POST",
      headers: {
        Authorization: `Bearer ${decodeURIComponent(target.password)}`,
        "Content-Type": "application/json",
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    if (!response.ok) throw new Error(`Databricks answered ${response.status}.`);
    return (await response.json()) as {
      statement_id: string;
      status: { state: string; error?: { message?: string } };
    };
  };
  for (const statement of statements) {
    let answer = await ask("", {
      statement,
      warehouse_id: target.pathname.replace(/^\//, ""),
      wait_timeout: "50s",
    });
    while (answer.status.state === "PENDING" || answer.status.state === "RUNNING") {
      await new Promise((resolve) => setTimeout(resolve, 1000));
      answer = await ask(`/${answer.statement_id}`);
    }
    if (answer.status.state !== "SUCCEEDED") {
      throw new Error(`${statement}: ${answer.status.error?.message ?? answer.status.state}`);
    }
  }
}

/**
 * The driver with the suite's bare table names led to the fixture's
 * schema: a statement of the API names none of its own, and Novi writes
 * every table with its catalog and schema.
 */
function inSchema(driver: Driver, schema: string): Driver {
  const qualified = (text: string) =>
    text.replace(/\bFROM (customers|orders|big_orders|types_demo)\b/g, `FROM ${schema}.$1`);
  return {
    ...driver,
    connect: async (config, context) => {
      const connection = await driver.connect(config, context);
      const wrapped: Connection = {
        test: () => connection.test(),
        introspect: (options) => connection.introspect(options),
        run: (request, options) =>
          connection.run(
            request.kind === "sql"
              ? { ...request, text: qualified(String(request.text)) }
              : request,
            options,
          ),
        close: () => connection.close(),
      };
      return wrapped;
    },
  };
}

/** The fixture's tables as Databricks lists them: keys declared, and no order kept. */
function listing(schema: string): (tables: readonly IntrospectedTable[]) => void {
  return (tables) => {
    const own = new Map(
      tables.filter((table) => table.schema === schema).map((table) => [table.name, table]),
    );
    expect([...own.keys()]).toEqual(["big_orders", "customers", "orders", "types_demo"]);
    const customers = own.get("customers");
    expect(customers).toMatchObject({
      kind: "table",
      description: "People who buy",
      columns: [
        { name: "id", databaseType: "INT", nullable: false, declaredPrimaryKey: true },
        { name: "name", databaseType: "STRING", nullable: false, description: "Full name" },
      ],
    });
    expect(customers?.columns.some((column) => column.primaryKey)).toBe(false);
    expect(own.get("big_orders")?.kind).toBe("view");
    const orders = own.get("orders")?.columns ?? [];
    expect(
      orders.map(({ databaseType, temporalStorage }) => [databaseType, temporalStorage]),
    ).toEqual([
      ["INT", null],
      ["INT", null],
      ["DECIMAL(12,2)", null],
      ["TIMESTAMP_NTZ", "local"],
    ]);
  };
}

async function startWarehouse(address: string): Promise<Engine> {
  const target = new URL(address);
  const catalog = target.searchParams.get("catalog") ?? "main";
  const name = `novi_conformance_${process.pid}`;
  const schema = `${catalog}.${name}`;
  await administer(target, [
    `DROP SCHEMA IF EXISTS ${schema} CASCADE`,
    `CREATE SCHEMA ${schema}`,
    `CREATE TABLE ${schema}.customers (id INT NOT NULL, name STRING NOT NULL COMMENT 'Full name', CONSTRAINT ${name}_customers PRIMARY KEY (id)) COMMENT 'People who buy'`,
    `CREATE TABLE ${schema}.orders (id INT NOT NULL, customer_id INT, total DECIMAL(12, 2), created_at TIMESTAMP_NTZ, CONSTRAINT ${name}_orders PRIMARY KEY (id), CONSTRAINT ${name}_buyers FOREIGN KEY (customer_id) REFERENCES ${schema}.customers (id))`,
    `CREATE VIEW ${schema}.big_orders AS SELECT * FROM ${schema}.orders WHERE total > 100`,
    `CREATE TABLE ${schema}.types_demo (id INT, small_int INT, big_int BIGINT, ratio DOUBLE, amount DECIMAL(12, 2), wide DECIMAL(38, 6), flag BOOLEAN, day DATE, local_ts TIMESTAMP_NTZ, instant TIMESTAMP, doc VARIANT, bytes BINARY, label STRING)`,
    `INSERT INTO ${schema}.customers VALUES (1, 'Ann Okafor'), (2, 'Bo Lindqvist'), (3, "O'Brien; DROP TABLE customers")`,
    `INSERT INTO ${schema}.orders VALUES (1, 1, 25.5, TIMESTAMP_NTZ'2024-01-02 10:00:00'), (2, 1, 150, TIMESTAMP_NTZ'2024-02-03 11:00:00'), (3, 2, 300.25, TIMESTAMP_NTZ'2024-03-04 12:00:00')`,
    `INSERT INTO ${schema}.types_demo SELECT 1, 42, 9007199254740993, 1.25D, 12345.67, 12345678901234567890.123, true, DATE'2024-03-10', TIMESTAMP_NTZ'2024-03-10 12:30:00', TIMESTAMP'2024-03-10 12:30:00+00:00', PARSE_JSON('{"a": 1}'), X'0102', 'héllo'`,
    `INSERT INTO ${schema}.types_demo (id) VALUES (2)`,
  ]);
  const config = {
    host: target.host,
    warehouse: target.pathname.replace(/^\//, ""),
    signIn: "token",
    token: decodeURIComponent(target.password),
    catalogs: catalog,
    maxConnections: 1,
  };
  const context = contextFor("databricks");
  return {
    driver: inSchema(databricksDriver(), schema),
    config,
    context,
    param: (n) => `:p${n}`,
    slowQuery: "SELECT COUNT(DISTINCT id * 7919 % 1000003) FROM RANGE(0, 100000000000)",
    engineLimit: {
      lacking:
        "the API takes no time limit with a statement: the warehouse's own (STATEMENT_TIMEOUT) holds",
    },
    manyRows: (count) =>
      `SELECT g AS x, CONCAT('row ', CAST(g AS STRING)) AS label FROM ${numbers(count)} ORDER BY g`,
    wideRows: (count, width) =>
      `SELECT g AS x, REPEAT('x', ${width}) AS label FROM ${numbers(count)} ORDER BY g`,
    unevenRows: (count, most) =>
      `SELECT g AS x, REPEAT('x', CAST((g * 7919) % ${most} AS INT)) AS label FROM ${numbers(count)} ORDER BY g`,
    denseRows: (count) => `SELECT CAST(g % 2 AS DECIMAL(38, 0)) AS x FROM ${numbers(count)}`,
    schema,
    comments: true,
    wideDecimals: true,
    timeBounds: [
      ["SELECT DATE'0001-01-01'", Date.parse("0001-01-01")],
      ["SELECT DATE'9999-12-31'", Date.parse("9999-12-31")],
      ["SELECT TIMESTAMP'1969-12-31 23:59:59.999Z'", -1],
      ["SELECT TIMESTAMP'2026-03-08 02:30:00-05:00'", Date.parse("2026-03-08T07:30:00Z")],
      ["SELECT TIMESTAMP_NTZ'2026-03-08 02:30:00'", Date.parse("2026-03-08T02:30:00Z")],
    ],
    createdAt: "local",
    declaresKeys: true,
    lacks: { clock: "TIME is not in every version of a warehouse, so the fixture has none" },
    listing: listing(schema),
    stopWithinMs: 3000,
    rowPastRoom: "engine",
    confirmsStops: true,
    running: {
      lacking:
        "No reader of a warehouse's running statements is written: none could be checked against a warehouse here",
    },
    failsAfterReading: {
      lacking: "The Statement Execution API does not say what a statement read",
    },
    failures: [
      {
        name: "a cloud metadata address",
        config: { ...config, host: "169.254.169.254" },
        code: "forbidden",
        message: /link-local/,
      },
      {
        name: "a host the operator does not allow",
        config,
        context: contextFor("databricks", { allowedHosts: ["db.internal"] }),
        code: "forbidden",
        message: /NOVI_ALLOWED_HOSTS/,
      },
      {
        name: "a wrong token",
        config: { ...config, token: "dapi-not-the-token" },
        code: "datasource-unavailable",
        message: /refused the access token/,
      },
      {
        name: "a warehouse that is not there",
        config: { ...config, warehouse: "0000000000000000" },
        code: "datasource-unavailable",
        message: /warehouse/,
      },
      {
        name: "no address",
        config: { ...config, host: "" },
        code: "invalid-request",
        message: /address/,
      },
    ],
    stop: () => administer(target, [`DROP SCHEMA IF EXISTS ${schema} CASCADE`]),
  };
}
