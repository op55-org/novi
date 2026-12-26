import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  call,
  col,
  datasourceRoutes,
  type Expr,
  type FormValue,
  lit,
  type NamedExpr,
  questionRoutes,
  ROOT_COLLECTION_ID,
  resultRows,
  runRoutes,
  type Stage,
  type StructuredQuery,
} from "@novi/core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { builtinEngines } from "../src/engines.ts";
import { runResult } from "./support/sample-world.ts";
import { createTestServer, type TestClient, type TestServer } from "./support/server.ts";

/**
 * Questions asked of a SQL Server the whole way: compiled by its dialect,
 * bound, sent, and read by the driver Novi runs with. The compiler's own
 * suites send what it writes through a client of theirs, and the driver's
 * send statements written by hand, so only this file holds one to the other.
 *
 * | Server | Runs |
 * | --- | --- |
 * | DuckDB | Always: the same questions on an engine that is here, so that what is expected of SQL Server is known to be what the questions mean |
 * | The one `NOVI_TEST_SQLSERVER_URL` names | Where it is set (`docs/running.md`) |
 *
 * The rows are a saved SQL question's own (`VALUES`), and every other
 * question is built on it: nothing is made on the server, and an account
 * that may only sign in can run it.
 */

/** The rows, as each engine writes them: exact amounts at their ends, text that a code page or a collation would change, and times. */
const ROWS = [
  [1, "Lamp", "9999999999999999999999999990.9999999999", "0.0001", "2024-01-15 13:00:00"],
  [2, "lamp", "0.0000000001", "214748.3647", "2024-03-01 04:59:59.999"],
  [3, "東京 Łódź", "-9999999999999999999999999990.9999999999", "-1.25", "2024-03-01 05:00:00"],
  [4, "50% off [a_b]!", "2.5", null, "2024-06-30 22:30:00"],
  [5, null, null, "3", null],
] as const;

interface Asked {
  name: string;
  lacking: string | null;
  engine: string;
  settings: () => FormValue;
  /** The rows, as `id`, `title`, `total`, `cost`, `at`, and `reading` (the wall clock of `at` in UTC). */
  text: string;
}

const literal = (value: string | null, prefix = "") =>
  value === null ? "NULL" : `${prefix}'${value.replaceAll("'", "''")}'`;

const address = process.env.NOVI_TEST_SQLSERVER_URL;

const SERVERS: Asked[] = [
  {
    name: "DuckDB",
    lacking: null,
    engine: "duckdb",
    settings: () => {
      const file = join(dir, "one.csv");
      writeFileSync(file, "a\n1\n");
      return { dataFiles: file };
    },
    text: `SELECT id, title, CAST(total AS DECIMAL(38, 10)) AS total, CAST(cost AS DECIMAL(19, 4)) AS cost,
      CAST(wall || '+00' AS TIMESTAMPTZ) AS at, CAST(wall AS TIMESTAMP) AS reading
      FROM (VALUES ${ROWS.map(([id, ...rest]) => `(${id}, ${rest.map((value) => literal(value)).join(", ")})`).join(", ")}) AS t(id, title, total, cost, wall)`,
  },
  {
    name: "SQL Server",
    lacking: address ? null : "NOVI_TEST_SQLSERVER_URL names no server",
    engine: "sqlserver",
    settings: () => {
      const url = new URL(address ?? "");
      return {
        host: url.hostname,
        port: Number(url.port || 1433),
        database: decodeURIComponent(url.pathname.slice(1)),
        user: decodeURIComponent(url.username),
        password: decodeURIComponent(url.password),
        tls: url.searchParams.get("trust") === "1" ? "require" : "verify",
      };
    },
    text: `SELECT id, title, CAST(total AS decimal(38, 10)) AS total, CAST(cost AS smallmoney) AS cost,
      CAST(wall + N'+00:00' AS datetimeoffset(3)) AS at, CAST(wall AS datetime2(3)) AS reading
      FROM (VALUES ${ROWS.map(([id, ...rest]) => `(${id}, ${rest.map((value) => literal(value, "N")).join(", ")})`).join(", ")}) AS t(id, title, total, cost, wall)`,
  },
];

let dir: string;
let server: TestServer;
let admin: TestClient;

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), "novi-sqlserver-"));
  server = await createTestServer({ engines: builtinEngines() });
  admin = await server.setupAdmin();
});

afterAll(async () => {
  await server?.stop();
  rmSync(dir, { recursive: true, force: true });
});

/** A number without the zeros its type ends it in: `1.2500` and `1.25` are one amount. */
const amount = (value: unknown) =>
  typeof value === "string" && /^-?\d+\.\d+$/.test(value)
    ? value.replace(/\.?0+$/, "")
    : typeof value === "number"
      ? String(value)
      : value;

/** An exact number as its digits: an answer gives it as a number, which a double may not hold. */
const digits = (name: string, expr: Expr): NamedExpr => ({ name, expr: call("to-text", [expr]) });

const TITLES = ROWS.map(([, title]) => title);
const id = col("id");
const byId = { orderBy: [{ by: id, direction: "asc" as const }] };
const only = (filter: Expr): Stage => ({ filters: [filter], fields: [id], ...byId });

describe.for(SERVERS)("questions on $name", ({ lacking, engine, settings, text }) => {
  let datasourceId: string;
  let questionId: string;

  beforeAll(async () => {
    if (lacking !== null) return;
    datasourceId = (
      await admin.ok(datasourceRoutes.create, {
        body: { name: engine, engine, settings: settings(), access: "query" },
      })
    ).id;
    questionId = (
      await admin.ok(questionRoutes.create, {
        body: {
          collectionId: ROOT_COLLECTION_ID,
          name: `Rows of ${engine}`,
          query: { version: 1, type: "native", language: "sql", datasourceId, text, tags: [] },
        },
      })
    ).id;
    // What the question's columns are is known from a run of it.
    await runResult(admin, runRoutes.question, { params: { id: questionId }, body: {} });
  });

  const ask = async (stages: Stage[], timeZone?: string) => {
    const query: StructuredQuery = {
      version: 1,
      type: "structured",
      datasourceId,
      source: { type: "question", questionId },
      stages,
      ...(timeZone ? { options: { timeZone } } : {}),
    };
    const result = await runResult(admin, runRoutes.adHoc, { body: { query } });
    return resultRows(result).map((row) => Object.values(row).map(amount));
  };

  it.skipIf(lacking !== null)("reads each value as it is", async () => {
    const rows = await ask([
      {
        custom: [digits("exact_total", col("total")), digits("exact_cost", col("cost"))],
        fields: [id, col("title"), col("reading")],
        ...byId,
      },
    ]);
    expect(rows.map(([key, title, , total, cost]) => [Number(key), title, total, cost])).toEqual(
      ROWS.map(([key, title, total, cost]) => [key, title, amount(total), amount(cost)]),
    );
    // A wall-clock time is read in the data source's zone, which is UTC.
    expect(rows.map(([, , reading]) => (reading === null ? null : Number(reading)))).toEqual(
      ROWS.map(([, , , , wall]) =>
        wall === null ? null : Date.parse(`${wall.replace(" ", "T")}Z`),
      ),
    );
  });

  it.skipIf(lacking !== null).for([
    ["one title, by its case", call("=", [col("title"), lit("lamp")]), [2]],
    ["a title of two scripts", call("=", [col("title"), lit("東京 Łódź")]), [3]],
    ["part of a title, whatever its case", call("contains", [col("title"), lit("LAMP")]), [1, 2]],
    [
      "part of a title that a pattern would read",
      call("contains", [col("title"), lit("% off [a_b]!")]),
      [4],
    ],
    ["a pattern that is none", call("contains", [col("title"), lit("L%p")]), []],
    [
      "an amount to its last digit",
      call("=", [col("total"), lit("9999999999999999999999999990.9999999999", "number")]),
      [1],
    ],
    [
      "an amount past what a double tells apart",
      call("<", [col("total"), lit("0.0000000002", "number")]),
      [2, 3],
    ],
    ["one of several", call("in", [id, lit(1), lit(4), lit(9)]), [1, 4]],
    ["an instant", call(">=", [col("at"), lit("2024-03-01T05:00:00Z", "datetime")]), [3, 4]],
    ["a missing title", call("is-empty", [col("title")]), [5]],
  ] as const)("finds %s", async ([, filter, expected]) => {
    expect((await ask([only(filter)])).map(([key]) => Number(key))).toEqual(expected);
  });

  it.skipIf(lacking !== null)("multiplies and adds amounts without losing a digit", async () => {
    const product = call("*", [col("cost"), col("cost")]);
    const rows = await ask([{ custom: [digits("square", product)], fields: [id], ...byId }]);
    expect(rows.map(([, square]) => square)).toEqual([
      "0.00000001",
      "46116860141.32420609",
      "1.5625",
      null,
      "9",
    ]);
    const [totals] = await ask([
      {
        aggregations: [
          digits("total", call("sum", [col("total")])),
          digits("cost", call("sum", [col("cost")])),
          { name: "rows", expr: call("count", []) },
        ],
      },
    ]);
    expect(totals).toEqual(["2.5000000001", "214750.1148", "5"]);
  });

  it.skipIf(lacking !== null)("groups instants by the month of a zone", async () => {
    const month = call("time-bucket", [col("at")], { unit: "month" });
    const rows = await ask(
      [
        {
          breakouts: [{ name: "month", expr: month }],
          aggregations: [{ name: "rows", expr: call("count", []) }],
          orderBy: [{ by: { type: "output", name: "month" }, direction: "asc" }],
        },
      ],
      "America/New_York",
    );
    const counted = rows.filter(([key]) => key !== null);
    // Each month by its first moment there. Midnight of 1 March is five hours later in UTC,
    // and one row a millisecond before it.
    expect(counted.map(([key, rows]) => [new Date(Number(key)).toISOString(), rows])).toEqual([
      ["2024-01-01T05:00:00.000Z", "1"],
      ["2024-02-01T05:00:00.000Z", "1"],
      ["2024-03-01T05:00:00.000Z", "1"],
      ["2024-06-01T04:00:00.000Z", "1"],
    ]);
    expect(rows.length).toBe(5);
  });

  it.skipIf(lacking !== null)("groups text by its characters", async () => {
    const rows = await ask([
      {
        breakouts: [{ name: "title", expr: col("title") }],
        aggregations: [{ name: "rows", expr: call("count", []) }],
      },
    ]);
    expect(new Set(rows.map(([title]) => title))).toEqual(new Set(TITLES));
    expect(rows.map(([, rows]) => rows)).toEqual(["1", "1", "1", "1", "1"]);
  });
});
