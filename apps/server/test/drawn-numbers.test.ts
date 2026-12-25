import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { PGlite } from "@electric-sql/pglite";
import { PGLiteSocketServer } from "@electric-sql/pglite-socket";
import { postgresDriver, sqliteDriver } from "@novi/connectors";
import {
  col,
  datasourceRoutes,
  type FormValue,
  type Query,
  type ResultSet,
  runRoutes,
} from "@novi/core";
import { postgres, sqlite } from "@novi/sql";
import {
  builtinVisualizations,
  createVisualizationRegistry,
  drawVisualization,
  gridModelOptions,
  toHercegTable,
  type VizContext,
} from "@novi/viz";
import { renderToSVG } from "herceg";
import { createGridModel } from "herceg/grid/model";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { runError, runResult } from "./support/sample-world.ts";
import { createTestServer, type TestClient, type TestServer } from "./support/server.ts";

/**
 * What a table and a scatter plot show of numbers a double writes with an
 * exponent, does not hold exactly, or does not hold at all, from the source
 * to the drawing. A question on a SQLite table reads each value as the type
 * it is stored as, whatever its column is declared: a whole column can hold
 * 0.0000001. PostgreSQL's `numeric` holds a thousand digits.
 */

/** Numbers as SQLite stores them after a 3 in a column declared INTEGER, by table. */
const STORED = {
  small_wide: ["1e-7", "1e18"],
  wide_small: ["1e18", "1e-7"],
  small_large: ["1e-7", "9223372036854775807"],
  large_small: ["9223372036854775807", "1e-7"],
  infinite: ["9e999"],
} as const;

let dir: string;
let server: TestServer;
let admin: TestClient;
let pglite: PGlite;
let socket: PGLiteSocketServer;
/** The data sources' ids. */
let files: string;
let numerics: string;

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), "novi-drawn-numbers-"));
  const path = join(dir, "figures.sqlite");
  const db = new DatabaseSync(path);
  for (const [table, numbers] of Object.entries(STORED)) {
    const rows = ["3", ...numbers].map((number, row) => `(${row + 1}, ${number})`);
    db.exec(`CREATE TABLE ${table} (place INTEGER, n INTEGER);
      INSERT INTO ${table} VALUES ${rows.join(", ")}`);
  }
  db.close();
  pglite = await PGlite.create();
  // Port 0: any free one.
  socket = new PGLiteSocketServer({
    db: pglite,
    port: 0,
    host: "127.0.0.1",
    maxConnections: 4,
  });
  await socket.start();
  server = await createTestServer({
    engines: [
      { driver: sqliteDriver(), dialect: sqlite },
      { driver: postgresDriver(), dialect: postgres },
    ],
  });
  admin = await server.setupAdmin();
  const source = async (engine: string, settings: FormValue) =>
    (
      await admin.ok(datasourceRoutes.create, {
        body: { name: engine, engine, settings, access: "none", cacheTtlSeconds: 600 },
      })
    ).id;
  files = await source("sqlite", { path });
  numerics = await source("postgres", {
    host: "127.0.0.1",
    port: Number(socket.getServerConn().split(":").at(-1)),
    database: "postgres",
    user: "postgres",
    password: "postgres",
    tls: "disable",
    maxConnections: 1,
  });
  await server.services.jobs.runDue();
}, 60_000);

afterAll(async () => {
  await server?.close();
  await socket?.stop();
  await pglite?.close();
  if (dir) rmSync(dir, { recursive: true, force: true });
});

/** A question on one of the tables of `STORED`, in the rows' order. */
const onTable = (table: keyof typeof STORED): Query => ({
  type: "structured",
  version: 1,
  datasourceId: files,
  source: { type: "table", schema: null, table },
  stages: [
    {
      fields: [col("place"), col("n")],
      orderBy: [{ by: col("place"), direction: "asc" }],
    },
  ],
});

const ownSql = (datasourceId: string, text: string): Query => ({
  type: "native",
  version: 1,
  datasourceId,
  language: "sql",
  text,
  tags: [],
});

/**
 * A question's answer, its numbers read as an amount a question works out:
 * a column's own whole numbers are written without a fraction.
 */
async function answer(query: Query, fresh = true): Promise<ResultSet> {
  const result = await runResult(admin, runRoutes.adHoc, { body: { query, fresh } });
  return {
    ...result,
    columns: result.columns.map((column) =>
      column.name === "n" ? { ...column, kind: "aggregation" as const } : column,
    ),
  };
}

const registry = createVisualizationRegistry(builtinVisualizations());
const CONTEXT: VizContext = {
  mode: "static",
  theme: "light",
  width: 640,
  height: 360,
  locale: "en-US",
  timeZone: "UTC",
};

/** The texts of the numbers' cells in a table of `result`. */
async function cells(result: ResultSet): Promise<string[]> {
  const { drawing } = await drawVisualization(
    registry,
    result,
    { type: "table", settings: {} },
    CONTEXT,
  );
  if (drawing.kind !== "grid") throw new Error("A table is drawn as a grid.");
  const model = createGridModel(gridModelOptions(drawing, toHercegTable(result)));
  return Array.from({ length: model.rowCount }, (_, row) => model.cellAt(row, 1).text);
}

/** How many points a scatter plot of `result` draws, and what it says beside them. */
async function points(result: ResultSet): Promise<{ drawn: number; said: string[] }> {
  const { drawing } = await drawVisualization(
    registry,
    result,
    { type: "scatter", settings: { x: "place", y: "n" } },
    CONTEXT,
  );
  if (drawing.kind !== "chart") throw new Error("A scatter plot is drawn as a chart.");
  const size = { width: CONTEXT.width, height: CONTEXT.height };
  const { items } = renderToSVG({ ...drawing.options, ...size }, { report: "items" });
  return { drawn: items.length, said: (drawing.issues ?? []).map((issue) => issue.message) };
}

const SMALL = "0.0000001";
const WIDE = "1,000,000,000,000,000,000";
const LARGE = "9,223,372,036,854,775,807";

describe("a number a double writes with an exponent, in a whole column with one it does not hold exactly", () => {
  it.each([
    ["small_wide", [SMALL, WIDE]],
    ["wide_small", [WIDE, SMALL]],
    ["small_large", [SMALL, LARGE]],
    ["large_small", [LARGE, SMALL]],
  ] as const)(
    "is written in a table and drawn in a chart, as the other is: %s",
    async (table, shown) => {
      for (const fresh of [true, false]) {
        const result = await answer(onTable(table), fresh);
        expect(result.fromCache).toBe(!fresh);
        expect(await cells(result)).toEqual(["3", ...shown]);
        expect(await points(result)).toEqual({ drawn: 3, said: [] });
      }
    },
  );

  it("is refused where a person's own SQL gives it as text, with what to do", async () => {
    const query = ownSql(
      files,
      "SELECT place, n FROM infinite WHERE place = 1 UNION ALL SELECT 2, '1e-7'",
    );
    expect(await runError(admin, runRoutes.adHoc, { body: { query } })).toMatchObject({
      code: "invalid-query",
      message:
        "“n” holds text where its type is a whole number. In the SQL, convert it to text to show the values as they are stored, or to a number, then run it again.",
    });
  });
});

describe("a number too large for a double", () => {
  const numeric = (text: string) => () =>
    ownSql(
      numerics,
      `SELECT place, n FROM (VALUES (1, 3::numeric), (2, '${text}'::numeric)) AS given (place, n) ORDER BY place`,
    );
  it.each([
    ["400 digits of a numeric", numeric("9".repeat(400))],
    ["a thousand digits of one", numeric("1e999")],
    ["a thousand digits below zero", numeric("-1e999")],
    ["an infinity SQLite stores", () => onTable("infinite")],
  ])("is left out of a table and a chart, which say so: %s", async (_name, query) => {
    for (const fresh of [true, false]) {
      const result = await answer(query(), fresh);
      expect(result.fromCache).toBe(!fresh);
      expect(await cells(result)).toEqual(["3", ""]);
      const { drawn, said } = await points(result);
      expect(drawn).toBe(1);
      // A table's field is called N, a column of SQL by its own name.
      expect(said.map((text) => text.replace(" N ", " n "))).toEqual([
        "1 row has no n and is not shown.",
        "Some n values are infinite or cannot be shown, and appear as missing.",
      ]);
    }
  });
});
