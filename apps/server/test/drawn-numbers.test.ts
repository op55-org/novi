import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { PGlite } from "@electric-sql/pglite";
import { PGLiteSocketServer } from "@electric-sql/pglite-socket";
import { postgresDriver, sqliteDriver } from "@novi/connectors";
import {
  call,
  col,
  datasourceRoutes,
  type FormValue,
  type Query,
  questionRoutes,
  type ResultSet,
  ROOT_COLLECTION_ID,
  runRoutes,
} from "@novi/core";
import { postgres, sqlite } from "@novi/sql";
import {
  builtinVisualizations,
  chartToSVG,
  createVisualizationRegistry,
  drawVisualization,
  gridModelOptions,
  type StoredSettings,
  toHercegTable,
  type VizContext,
} from "@novi/viz";
import { renderToSVG } from "herceg";
import { createGridModel } from "herceg/grid/model";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { draw } from "../src/subscriptions/draw.ts";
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
  small: ["1e-7"],
  halves: ["0.5", "0.2"],
  whole: ["2000", "7"],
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

/** A question on one of the tables of `STORED`, in the rows' order or from the last. */
const onTable = (table: keyof typeof STORED, direction: "asc" | "desc" = "asc"): Query => ({
  type: "structured",
  version: 1,
  datasourceId: files,
  source: { type: "table", schema: null, table },
  stages: [
    {
      fields: [col("place"), col("n")],
      orderBy: [{ by: col("place"), direction }],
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

/** A question's answer. */
const answer = (query: Query, fresh = true): Promise<ResultSet> =>
  runResult(admin, runRoutes.adHoc, { body: { query, fresh } });

const registry = createVisualizationRegistry(builtinVisualizations());
const CONTEXT: VizContext = {
  mode: "static",
  theme: "light",
  width: 640,
  height: 360,
  locale: "en-US",
  timeZone: "UTC",
};

/** `result` drawn as a visualization. */
async function drawingOf(result: ResultSet, type: string, settings: StoredSettings = {}) {
  return (await drawVisualization(registry, result, { type, settings }, CONTEXT)).drawing;
}

/** The texts of the numbers' cells in a table of `result`: those of its second column. */
async function cells(result: ResultSet, column = 1): Promise<string[]> {
  const drawing = await drawingOf(result, "table");
  if (drawing.kind !== "grid") throw new Error("A table is drawn as a grid.");
  const model = createGridModel(gridModelOptions(drawing, toHercegTable(result)));
  return Array.from({ length: model.rowCount }, (_, row) => model.cellAt(row, column).text);
}

/** How many points a scatter plot of `result` draws, and what it says beside them. */
async function points(result: ResultSet): Promise<{ drawn: number; said: string[] }> {
  const drawing = await drawingOf(result, "scatter", { x: "place", y: "n" });
  if (drawing.kind !== "chart") throw new Error("A scatter plot is drawn as a chart.");
  const size = { width: CONTEXT.width, height: CONTEXT.height };
  const { items } = renderToSVG({ ...drawing.options, ...size }, { report: "items" });
  return { drawn: items.length, said: (drawing.issues ?? []).map((issue) => issue.message) };
}

/** The texts of a scatter plot of `result`: its axes', and its points' tooltips. */
async function plotted(result: ResultSet, settings: StoredSettings = {}) {
  const svg = chartToSVG(
    await drawingOf(result, "scatter", { x: "place", y: "n", ...settings }),
    CONTEXT,
  );
  const texts = (tag: string) =>
    Array.from(svg.matchAll(new RegExp(`<${tag}[^>]*>([^<]*)</${tag}>`, "g")), ([, text]) => text);
  return { axes: texts("text"), tooltips: texts("title").map((text) => text?.split("N: ")[1]) };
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

describe("a fraction in a column declared whole", () => {
  it.each([
    ["small_large", [SMALL, LARGE]],
    ["large_small", [LARGE, SMALL]],
  ] as const)(
    "is written in a chart's tooltips and a report's table: %s",
    async (table, numbers) => {
      const result = await answer(onTable(table));
      const shown = ["3", ...numbers];
      expect((await plotted(result)).tooltips).toEqual(shown);
      const mailed = await draw(registry, {
        title: "Figures",
        result,
        choice: { type: "table", settings: {} },
        locale: "en-US",
      });
      expect(mailed).toMatchObject({
        kind: "table",
        lines: [["Place", "N"], ...shown.map((text, row) => [String(row + 1), text])],
      });
    },
  );

  it.each(["small", "large_small"] as const)("is written on a number card: %s", async (table) => {
    const drawing = await drawingOf(await answer(onTable(table, "desc")), "number", { value: "n" });
    expect(drawing).toMatchObject({ kind: "tile", tile: { text: SMALL } });
  });

  it("is written on an axis", async () => {
    const { axes } = await plotted(await answer(onTable("halves")), { yScale: "log" });
    expect(axes).toEqual(expect.arrayContaining(["0.1", "0.2", "1", "10"]));
    expect(axes).not.toContain("0");
  });

  it("is written in a question on a saved question, and in a grouping", async () => {
    const saved = await admin.ok(questionRoutes.create, {
      body: { name: "Halves", collectionId: ROOT_COLLECTION_ID, query: onTable("halves") },
    });
    const base = { type: "structured", version: 1, datasourceId: files } as const;
    const over = await answer({
      ...base,
      source: { type: "question", questionId: saved.id },
      stages: [{ orderBy: [{ by: col("place"), direction: "asc" }] }],
    });
    expect(await cells(over)).toEqual(["3", "0.5", "0.2"]);
    const grouped = await answer({
      ...base,
      source: { type: "table", schema: null, table: "halves" },
      stages: [
        {
          breakouts: [{ name: "n", expr: col("n") }],
          aggregations: [{ name: "count", expr: call("count", []) }],
          orderBy: [{ by: { type: "output", name: "n" }, direction: "asc" }],
        },
      ],
    });
    expect(await cells(grouped, 0)).toEqual(["0.2", "0.5", "3"]);
  });

  it("leaves whole numbers without places after the point", async () => {
    const result = await answer(onTable("whole"));
    expect(await cells(result)).toEqual(["3", "2,000", "7"]);
    expect((await plotted(result)).tooltips).toEqual(["3", "2,000", "7"]);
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
