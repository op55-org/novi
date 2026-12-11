import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  datasourceRoutes,
  type ErrorBody,
  type NativeQuery,
  type QueryColumn,
  type RunEvent,
  runRoutes,
  SQL_LANGUAGE,
  type TableView,
  type ViewWindow,
} from "@novi/core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { builtinEngines } from "../src/engines.ts";
import { runEvents, runResult } from "./support/sample-world.ts";
import { createTestServer, type TestClient, type TestServer } from "./support/server.ts";

/**
 * A window of a large table that its engine cannot reach within what it
 * gives one statement, on a real engine: DuckDB with little memory and no
 * disk, which sorts every row to skip far past a place. The person reads
 * the reading's own refusal (sort or filter to reach the rows), never the
 * engine's words, as for a jump past the server's bound.
 */

/** Ten million rows in an order no index serves. */
const TEXT = "SELECT i, (i * 7919) % 10000019 AS h FROM range(10000000) t(i)";
const BY_H: TableView = { version: 1, sort: [{ column: "h", direction: "asc" }] };

let server: TestServer;
let admin: TestClient;
let query: NativeQuery;
let columns: QueryColumn[];

let dir: string;

beforeAll(async () => {
  // DuckDB opens a file or data files; the rows are its own `range`, and the file a line.
  dir = mkdtempSync(join(tmpdir(), "novi-out-of-reach-"));
  const file = join(dir, "one.csv");
  writeFileSync(file, "a\n1\n");
  server = await createTestServer({ engines: builtinEngines() });
  admin = await server.setupAdmin();
  const source = await admin.ok(datasourceRoutes.create, {
    body: {
      name: "Numbers",
      engine: "duckdb",
      settings: { dataFiles: file, memoryLimitMb: 64 },
      access: "query",
    },
  });
  await server.services.jobs.runDue();
  query = {
    type: "native",
    version: 1,
    datasourceId: source.id,
    language: SQL_LANGUAGE,
    text: TEXT,
    tags: [],
  };
  // Run once, as the SQL editor runs it; cut by the row limit. Its windows carry its columns.
  const run = await runResult(admin, runRoutes.adHoc, { body: { query } });
  expect(run.truncated).toBe(true);
  columns = run.columns.map(
    ({ encoding: _encoding, lossy: _lossy, nonFinite: _nonFinite, ...column }) => column,
  );
});

afterAll(async () => {
  await server?.stop();
  rmSync(dir, { recursive: true, force: true });
});

/** A window of the query's table sorted by `h`. */
const window = (window: ViewWindow, reading: string | null): Promise<RunEvent[]> =>
  runEvents(admin, runRoutes.queryWindow, {
    body: { query, columns, view: BY_H, window, reading },
  });

describe("a window DuckDB cannot reach for want of memory", { timeout: 120_000 }, () => {
  it("is the reading's own refusal, in its words and none of the engine's", async () => {
    const first = await window(
      { part: "rows", parent: [], after: null, skip: 0, limit: 512 },
      null,
    );
    const end = first.find((event) => event.type === "window");
    if (end?.type !== "window" || end.next === null) {
      throw new Error(`The first window was not read: ${JSON.stringify(first)}`);
    }
    // Within the server's bound, past the place the first window gave.
    const far = await window(
      { part: "rows", parent: [], after: end.next, skip: 100_000, limit: 512 },
      end.reading.token,
    );
    const refused = far.find((event) => event.type === "error");
    expect(refused?.type === "error" ? (refused.error as ErrorBody["error"]) : far).toEqual({
      code: "invalid-request",
      message:
        "The data source cannot skip this far past the last rows it read. Scroll down to these rows, sort the other way, or filter the table.",
      details: { reading: "too-far" },
    });
  });
});
