import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  datasourceRoutes,
  type NativeQuery,
  type ResultSet,
  type RunEvent,
  resultRows,
  runRoutes,
  SQL_LANGUAGE,
  type TableView,
  type ViewWindow,
  type ViewWindowEnd,
} from "@novi/core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { builtinEngines } from "../src/engines.ts";
import { runEvents, runResult } from "./support/sample-world.ts";
import { createTestServer, type TestClient, type TestServer } from "./support/server.ts";

/**
 * A table without a key sorted by exact decimals, read a window at a time
 * on DuckDB, whose decimals hold more digits than a double. Decimals a
 * double holds exactly, however close, are read every row once; where a
 * window holds one a double does not, the reading stops there in words of
 * its own and reads none of its rows twice.
 */

let server: TestServer;
let admin: TestClient;
let source: string;
let dir: string;

beforeAll(async () => {
  // DuckDB opens a file or data files; the rows are the statement's own, and the file a line.
  dir = mkdtempSync(join(tmpdir(), "novi-decimals-"));
  const file = join(dir, "one.csv");
  writeFileSync(file, "a\n1\n");
  // An answer of more rows than three is cut, and its table reads on in windows of up to three.
  server = await createTestServer({ engines: builtinEngines(), runLimits: { maxRows: 3 } });
  admin = await server.setupAdmin();
  source = (
    await admin.ok(datasourceRoutes.create, {
      body: {
        name: "Decimals",
        engine: "duckdb",
        settings: { dataFiles: file },
        access: "query",
        cacheTtlSeconds: null,
      },
    })
  ).id;
  await server.services.jobs.runDue();
});

afterAll(async () => {
  await server?.stop();
  rmSync(dir, { recursive: true, force: true });
});

/** Rows of `n` and a decimal of 38 digits, 20 after the point, from their digits. */
const decimals = (rows: [number, string][]): NativeQuery => ({
  type: "native",
  version: 1,
  datasourceId: source,
  language: SQL_LANGUAGE,
  text: `SELECT n, CAST(d AS DECIMAL(38, 20)) AS d FROM (VALUES ${rows
    .map(([n, d]) => `(${n}, '${d}')`)
    .join(", ")}) t(n, d)`,
  tags: [],
});

/** Every window of the query's table in windows of `limit`, and how the last one ended. */
async function readOn(query: NativeQuery, view: TableView, limit: number) {
  const run = await runResult(admin, runRoutes.adHoc, { body: { query } });
  const columns = run.sealedColumns;
  if (columns === undefined) throw new Error("The answer was not cut, or carries no columns.");
  let reading: string | null = null;
  let after: string | null = null;
  const rows: Record<string, unknown>[] = [];
  for (let round = 0; round < 40; round++) {
    const events: RunEvent[] = await runEvents(admin, runRoutes.queryWindow, {
      body: {
        query,
        columns,
        view,
        window: { part: "rows", parent: [], after, skip: 0, limit },
        reading,
      },
    });
    const result = events.find((event) => event.type === "result");
    const end = events.find((event) => event.type === "window");
    if (result?.type !== "result" || end?.type !== "window")
      throw new Error(JSON.stringify(events));
    rows.push(...resultRows(result.result as ResultSet));
    const ended: ViewWindowEnd = end;
    if (!ended.more || ended.next === null) return { rows, end: ended };
    reading = ended.reading.token;
    after = ended.next;
  }
  throw new Error(`The reading did not end: ${JSON.stringify(rows)}`);
}

/** Rows in an order of their own, to compare as the rows held. */
const held = (rows: readonly unknown[]) => rows.map((row) => JSON.stringify(row)).sort();

describe("a table sorted by exact decimals", () => {
  it("reads every row once where a double holds each decimal, however close", async () => {
    const rows: [number, string][] = [
      [1, "0.1"],
      [2, "0.1"],
      [3, "0.10000000000001"],
      [4, "0.09999999999999"],
      [5, "0.1"],
      [6, "-0.1"],
      [7, "0"],
      [8, "0.10000000000001"],
    ];
    const query = decimals(rows);
    const expected = held(rows.map(([n, d]) => ({ n, d: Number(d) })));
    for (const direction of ["asc", "desc"] as const)
      for (const limit of [1, 2, 3]) {
        const read = await readOn(query, { version: 1, sort: [{ column: "d", direction }] }, limit);
        expect({ direction, limit, end: read.end.more, rows: held(read.rows) }).toEqual({
          direction,
          limit,
          end: false,
          rows: expected,
        });
      }
  });

  it("stops in words of its own at a window holding a decimal a double does not, reading no row twice", async () => {
    const rows: [number, string][] = [
      [1, "0.1"],
      [2, "0.2"],
      [3, "0.10000000000000000001"],
      [4, "0.3"],
      [5, "0.1"],
      [6, "0.4"],
    ];
    for (const limit of [1, 2, 3]) {
      const read = await readOn(
        decimals(rows),
        { version: 1, sort: [{ column: "d", direction: "asc" }] },
        limit,
      );
      expect({ limit, end: read.end }).toMatchObject({
        limit,
        end: {
          more: true,
          next: null,
          stop: "This table cannot read on past these rows: a number it is sorted by has more digits than Novi can compare exactly. Sort by another column, or filter the table.",
        },
      });
      // The rows before the stop, each once, in the database's order: two of 0.1, then the one past a double.
      expect(
        read.rows
          .map((row) => row.n)
          .slice(0, 2)
          .sort(),
      ).toEqual([1, 5]);
      expect(new Set(read.rows.map((row) => row.n)).size).toBe(read.rows.length);
      expect(read.rows.some((row) => row.n === 3)).toBe(true);
    }
  });
});

it("pivots exact decimal keys and only values through sealed SQL windows", async () => {
  const a = "0.10000000000000000001";
  const b = "0.10000000000000000002";
  const query = decimals([
    [1, a],
    [2, b],
    [3, a],
    [4, a],
    [4, b],
  ]);
  query.text = `SELECT n, d, n % 2 AS flag, TIMESTAMP '0000-01-01 00:00:00' AS ancient FROM (${query.text}) q`;
  const run = await runResult(admin, runRoutes.adHoc, { body: { query } });
  const pivot: NonNullable<TableView["pivot"]> = {
    by: [{ kind: "value", column: "n" }],
    across: { kind: "value", column: "flag" },
    aggregates: ["d", "ancient"].map((column) => ({
      name: column,
      of: { kind: "column", function: "only", column },
    })),
    totals: { columns: false, row: false },
    acrossOrder: "asc",
    maxKeys: 8,
    sort: [{ by: { kind: "cell", name: "d", across: 0 }, direction: "asc" }],
  };
  const window = async (part: ViewWindow, reading: string | null) => {
    const events = await runEvents(admin, runRoutes.queryWindow, {
      body: {
        query,
        columns: run.sealedColumns,
        view: { version: 1, sort: [], pivot },
        window: part,
        reading,
      },
    });
    const result = events.find((e) => e.type === "result");
    const end = events.find((e) => e.type === "window");
    if (!result || !end) throw new Error(JSON.stringify(events));
    return { rows: resultRows(result.result), end };
  };
  const axis = { part: "across" as const, after: null, limit: 8, skip: 0 };
  const first = await window(axis, null);
  const page = {
    part: "pivot" as const,
    keys: [0, 1],
    last: true as const,
    limit: 1,
    skip: 0,
    after: null,
  };
  let answer = await window(page, first.end.reading.token);
  expect(answer.rows[0]).toMatchObject({ __key: 2, __c0_0: b, __c0_1: -62167219200000 });
  const rows = [...answer.rows];
  while (answer.end.more && rows.length < 5) {
    expect(answer.end.next).toBeTruthy();
    answer = await window({ ...page, after: answer.end.next }, answer.end.reading.token);
    rows.push(...answer.rows);
  }
  expect(rows.map((row) => row.__key)).toEqual([2, 4, 1, 3]);
  expect(rows[1]).toMatchObject({ __c0_0: null, __s0_0: true });
  pivot.across = { kind: "value", column: "d" };
  pivot.by = [{ kind: "value", column: "flag" }];
  pivot.aggregates = [{ name: "n", of: { kind: "column", column: "n", function: "sum" } }];
  pivot.sort = [];
  const keys = await window(axis, null);
  expect(keys.rows.map((r) => r.__key)).toEqual([a, b]);
  const sums = await window({ ...page, keys: [a, b], limit: 3 }, keys.end.reading.token);
  expect(sums.rows).toMatchObject([
    { __key: 0, __c0_0: 4, __c1_0: 6 },
    { __key: 1, __c0_0: 4, __c1_0: null },
  ]);
});
