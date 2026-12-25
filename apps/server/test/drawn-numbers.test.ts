import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { sqliteDriver } from "@novi/connectors";
import { datasourceRoutes, type Query, type ResultSet, runRoutes } from "@novi/core";
import { sqlite } from "@novi/sql";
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
import { runResult } from "./support/sample-world.ts";
import { createTestServer, type TestClient, type TestServer } from "./support/server.ts";

/**
 * What a table and a scatter plot show of numbers written every way a
 * SQLite column of whole numbers can hand them over, from the file to the
 * drawing: SQLite gives each value its own type, whatever its column says.
 */

let dir: string;
let server: TestServer;
let admin: TestClient;
let datasourceId: string;

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), "novi-drawn-numbers-"));
  const path = join(dir, "figures.sqlite");
  const db = new DatabaseSync(path);
  db.exec("CREATE TABLE figures (place INTEGER, n INTEGER); INSERT INTO figures VALUES (1, 3)");
  db.close();
  server = await createTestServer({ engines: [{ driver: sqliteDriver(), dialect: sqlite }] });
  admin = await server.setupAdmin();
  const source = await admin.ok(datasourceRoutes.create, {
    body: {
      name: "Figures",
      engine: "sqlite",
      settings: { path },
      access: "none",
      cacheTtlSeconds: 600,
    },
  });
  datasourceId = source.id;
  await server.services.jobs.runDue();
});

afterAll(async () => {
  await server?.close();
  if (dir) rmSync(dir, { recursive: true, force: true });
});

/**
 * The whole number 3 and then `texts`, each beside its place, as a
 * question's answer, read as an amount a question works out: a column's own
 * whole numbers are written without a fraction.
 */
async function answer(texts: readonly string[], fresh: boolean): Promise<ResultSet> {
  const rows = texts.map((text, index) => ` UNION ALL SELECT ${index + 2}, '${text}'`);
  const query: Query = {
    type: "native",
    version: 1,
    datasourceId,
    language: "sql",
    text: `SELECT place, n FROM figures${rows.join("")}`,
    tags: [],
  };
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

const SMALL = ["1e-7", "0.0000001"] as const;
const WIDE = ["1e18", "1,000,000,000,000,000,000"] as const;
const LARGE = ["9223372036854775807", "9,223,372,036,854,775,807"] as const;

describe("numbers written with an exponent, beside whole numbers", () => {
  it.each([
    ["the small one first", [SMALL, WIDE]],
    ["the large one first", [WIDE, SMALL]],
    ["before a whole number past 2^53", [SMALL, LARGE]],
    ["after a whole number past 2^53", [LARGE, SMALL]],
  ])("are each written in a table and drawn in a chart: %s", async (_name, numbers) => {
    for (const fresh of [true, false]) {
      const result = await answer(
        numbers.map(([text]) => text),
        fresh,
      );
      expect(result.fromCache).toBe(!fresh);
      expect(await cells(result)).toEqual(["3", ...numbers.map(([, shown]) => shown)]);
      expect(await points(result)).toEqual({ drawn: 3, said: [] });
    }
  });
});

describe("a number too large to hold", () => {
  it.each([
    ["400 digits", "9".repeat(400)],
    ["a thousand digits", `1${"0".repeat(999)}`],
    ["an exponent", "-1e999"],
  ])("is left out of a table and a chart, which say so: %s", async (_name, text) => {
    const result = await answer([text], true);
    expect(await cells(result)).toEqual(["3", ""]);
    const { drawn, said } = await points(result);
    expect(drawn).toBe(1);
    expect(said).toContain("Some n values are infinite or cannot be shown, and appear as missing.");
  });
});
