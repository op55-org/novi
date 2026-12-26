import { type ChildProcess, spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import type { ParamKind } from "@novi/core";
import { expect } from "vitest";
import { type IntrospectedTable, trinoDriver } from "../../src/index.ts";
import type { ConformanceDescriptor, Engine } from "../support/conformance.ts";
import { contextFor } from "../support/languages.ts";

/**
 * Trino's part in the drivers' tests: a stand-in for its coordinator
 * (`support/trino-standin.ts`), in a process of its own, whose statements
 * run on DuckDB. It holds the driver to Trino's documented protocol; no
 * Trino server has run these cases. `trino.live.test.ts` runs what a server
 * named by NOVI_TEST_TRINO_URL can show.
 */

/** The type each kind of parameter is cast to, as the dialect binds it. */
export const CASTS: Partial<Record<ParamKind, string>> = {
  text: "varchar",
  integer: "bigint",
  number: "double",
  boolean: "boolean",
};

/**
 * Whole numbers from 1 to `count`, in a column named `sequential_number`. The
 * stand-in gives them in order without being asked to, and so at once.
 */
const numbers = (count: number): string => `TABLE(sequence(start => 1, stop => ${count}))`;

/** The statements of the suite as Trino's SQL, which Amazon Athena's shares. */
export const STATEMENTS = {
  param: (_: number, kind: ParamKind) => `CAST(? AS ${CASTS[kind] ?? "varchar"})`,
  slowQuery:
    "SELECT sum(sqrt(CAST(sequential_number AS double))) AS s FROM TABLE(sequence(start => 1, stop => 1000000000000))",
  manyRows: (count: number) =>
    `SELECT sequential_number AS x, 'row ' || CAST(sequential_number AS varchar) AS label FROM ${numbers(count)}`,
  wideRows: (count: number, width: number) =>
    `SELECT sequential_number AS x, rpad('x', ${width}, 'x') AS label FROM ${numbers(count)}`,
  unevenRows: (count: number, most: number) =>
    `SELECT sequential_number AS x, rpad('', CAST((sequential_number * 7919) % ${most} AS integer), 'x') AS label FROM ${numbers(count)}`,
  denseRows: (count: number) => `SELECT sequential_number % 2 AS x FROM ${numbers(count)}`,
  // A cast that fails on the last of two million rows.
  failsAfterReading:
    "SELECT sum(CAST(CASE WHEN sequential_number = 2000000 THEN 'x' ELSE '1' END AS integer)) AS s FROM TABLE(sequence(start => 1, stop => 2000000))",
};

/** What a listing of the fixture must say in the terms of Trino's catalogs, which tell of no keys. */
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
    { name: "id", databaseType: "integer", baseType: "integer", nullable: true, position: 0 },
    {
      name: "name",
      databaseType: "varchar",
      baseType: "string",
      nullable: false,
      description: "Full name",
      position: 1,
    },
  ]);
  const orders = tables[3];
  // The column a Hive table is partitioned by, of which nothing else is said.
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
    { name: "created_at", databaseType: "timestamp(3)", temporalStorage: "local" },
    { name: "region", description: null },
  ]);
  const types = new Map(tables[4]?.columns.map((column) => [column.name, column]));
  expect(types.get("instant")).toMatchObject({ baseType: "datetime", temporalStorage: "instant" });
  expect(types.get("day")).toMatchObject({ baseType: "date", temporalStorage: "date" });
  expect(types.get("doc")).toMatchObject({ databaseType: 'row("a" integer)', baseType: "json" });
  for (const column of tables.flatMap((table) => table.columns)) {
    expect(column).toMatchObject({ primaryKey: false, declaredPrimaryKey: false });
  }
}

/** Starts a stand-in's process; resolves with its port once it listens. */
export function startServed(script: string): Promise<{ port: number; child: ChildProcess }> {
  const helper = fileURLToPath(new URL(`../support/${script}`, import.meta.url));
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ["--no-warnings", helper], {
      stdio: ["ignore", "pipe", "inherit"],
    });
    let output = "";
    child.stdout?.on("data", (chunk: Buffer) => {
      output += chunk.toString();
      const [line] = output.split("\n");
      if (output.includes("\n") && line !== undefined) {
        resolve({ port: (JSON.parse(line) as { port: number }).port, child });
      }
    });
    child.on("error", reject);
    child.on("exit", (code) => reject(new Error(`${script} exited with ${code}`)));
  });
}

/** Stops a stand-in's process, and waits until it is gone. */
export async function stopServed(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null) return;
  const gone = new Promise<void>((resolve) => child.once("exit", () => resolve()));
  child.kill("SIGTERM");
  await gone;
}

/** Settings that reach a stand-in on `port`, with `extra` over them. */
export const trinoSettings = (port: number, extra: Record<string, unknown> = {}) => ({
  host: "127.0.0.1",
  port,
  signIn: "none",
  user: "novi_reader",
  catalog: "lake",
  schema: "shop",
  tls: "disable",
  maxConnections: 1,
  ...extra,
});

/** What a stand-in's process answers of itself, apart from the driver. */
export async function asked(port: number, path: string): Promise<unknown> {
  const response = await fetch(`http://127.0.0.1:${port}/stand-in/${path}`);
  if (!response.ok) throw new Error(await response.text());
  return response.json();
}

async function start(): Promise<Engine> {
  const { port, child } = await startServed("trino-serve.ts");
  const settings = (extra?: Record<string, unknown>) => trinoSettings(port, extra);
  return {
    ...STATEMENTS,
    driver: trinoDriver(),
    config: settings(),
    context: contextFor("trino"),
    // The stand-in's own function: Trino shows a session's limits outside a SELECT alone.
    engineLimit: "SELECT novi_time_limit() AS ms",
    schema: "shop",
    comments: true,
    wideDecimals: true,
    createdAt: "local",
    timeBounds: [
      ["SELECT DATE '0001-01-01' AS edge", Date.parse("0001-01-01")],
      ["SELECT DATE '9999-12-31' AS edge", Date.parse("9999-12-31")],
      ["SELECT CAST('0001-01-01 00:00:00' AS timestamp(3)) AS edge", Date.parse("0001-01-01")],
      [
        "SELECT CAST('9999-12-31 23:59:59.999999' AS timestamp(6)) AS edge",
        Date.parse("9999-12-31T23:59:59.999Z"),
      ],
      [
        "SELECT CAST('2024-03-10 12:30:00.123456 UTC' AS timestamp(6) with time zone) AS edge",
        Date.parse("2024-03-10T12:30:00.123Z"),
      ],
      ["SELECT TIME '00:00:00' AS edge", "00:00:00"],
      ["SELECT TIME '23:59:59.999999' AS edge", "23:59:59.999999"],
    ],
    listing: fixtureListing,
    stopWithinMs: 1500,
    rowPastRoom: "engine",
    confirmsStops: true,
    running: async (runId) =>
      (await asked(port, `running?label=novi-run-${runId}`)) as number | null,
    failures: [
      {
        name: "a port nothing listens on",
        config: settings({ port: 1 }),
        code: "datasource-unavailable",
        message: /127\.0\.0\.1:1\b/,
      },
      {
        name: "a cloud metadata address",
        config: settings({ host: "169.254.169.254" }),
        code: "forbidden",
        message: /link-local/,
      },
      {
        name: "a host the operator does not allow",
        config: settings(),
        context: contextFor("trino", { allowedHosts: ["db.internal"] }),
        code: "forbidden",
        message: /NOVI_ALLOWED_HOSTS/,
      },
      {
        name: "encryption a server does not offer",
        config: settings({ tls: "require" }),
        code: "datasource-unavailable",
        message: /TLS|closed/,
      },
      {
        name: "a catalog that is not there",
        config: settings({ catalog: "nowhere" }),
        code: "datasource-unavailable",
        message: /no catalog named "nowhere"/,
      },
      {
        name: "a password without encryption",
        config: settings({ signIn: "password", password: "secret-password" }),
        code: "invalid-request",
        message: /encrypted connection/,
      },
      {
        name: "no host",
        config: settings({ host: "" }),
        code: "invalid-request",
        message: /host/,
      },
      {
        name: "no user name",
        config: settings({ user: undefined }),
        code: "invalid-request",
        message: /user name/,
      },
    ],
    async stop() {
      const problems = await asked(port, "problems");
      await stopServed(child);
      expect(problems).toEqual([]);
    },
  };
}

export const TRINO: ConformanceDescriptor = {
  id: "trino",
  instances: [{ name: "Trino stand-in", start }],
};
