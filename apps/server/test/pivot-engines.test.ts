import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { sqliteDriver } from "@novi/connectors";
import {
  call,
  col,
  datasourceRoutes,
  type ErrorCode,
  type Json,
  lit,
  NoviError,
  PIVOT_KEYS_TOO_LONG,
  type RunEvent,
  runRoutes,
  type StructuredQuery,
  type TableView,
  VIEW_PIVOT_KEY_TEXT,
  type ViewWindow,
  type ViewWindowAnswer,
} from "@novi/core";
import { sqlite } from "@novi/sql";
import {
  builtinVisualizations,
  createVisualizationRegistry,
  drawVisualization,
  PivotHeadingMismatch,
  pivotAggregates,
  ReadingPivotModel,
  ReadingTooLarge,
  remotePivotClick,
  remotePivotModelOptions,
  type TableSourceOptions,
  tableSource,
} from "@novi/viz";
import { blockAcross, WindowsFixture } from "@novi/viz/fixtures";
import type { PivotRequest, PivotWindow } from "herceg/grid/remote";
import mysql2 from "mysql2/promise";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import { builtinEngines } from "../src/engines.ts";
import { type FreshDatabase, freshDatabase, hasPostgres } from "./support/postgres.ts";
import { runEvents, runResult } from "./support/sample-world.ts";
import { createTestServer, type TestClient, type TestServer } from "./support/server.ts";
import { waitFor } from "./support/waiting.ts";

/**
 * A pivot read on from the database on every engine the suites start:
 * the source the web app hands its grid (`tableSource`), over the
 * server's window route. Its tables are written anew between two windows,
 * where a database queried where it is keeps no snapshot; hold texts whose
 * order by the column's collation, by UTF-16's code units, and by their
 * bytes all differ; texts padded to a width; whole numbers and decimals
 * alike to a double; and cells of text and of yes and no.
 */

/** Rows a window may hold, so the headings and every page take several. */
const CUT = 3;
const NAME = `novi_pivot_${process.pid}`;

type Cell = string | number | bigint | boolean | null;
type Kind = "text" | "loose" | "padded" | "int" | "big" | "decimal" | "flag";

const TABLES: Record<string, Record<string, Kind>> = {
  changing: { d: "text", a: "text", n: "int" },
  texts: { d: "text", a: "text", n: "int" },
  padded: { d: "padded", a: "padded", n: "int" },
  numbers: { k: "big", j: "big", m: "decimal", n: "int" },
  cells: { d: "text", a: "text", word: "loose", flag: "flag" },
};

/** Whole numbers a double tells apart, and two it does not. */
const WHOLE = [9n, 10n, 9007199254740992n, 9007199254740993n];
const CLOSE = ["0.10000000000000000001", "0.10000000000000000002"];

const two = (value: number) => String(value).padStart(2, "0");

/** In the order of their bytes, which is the order of their code points. */
const TEXTS = ["B", "E", "Z", "a", "e", "é", "\u{e000}", "\u{10000}"];

const ROWS: Record<string, Cell[][]> = {
  changing: [["A", "East", 1]],
  texts: TEXTS.map((text, i) => [text, text, i + 1]),
  padded: Array.from({ length: 66 }, (_, i) => [i % 2 ? "b" : "a", two(i), i + 1]),
  numbers: WHOLE.map((whole, i) => [whole, whole, CLOSE[i < 2 ? 0 : 1] ?? null, i + 1]),
  cells: [
    // Alike to a collation that sets accents, case, or a blank at the end aside.
    ["accent", "East", "e", true],
    ["accent", "East", "é", true],
    ["blank", "East", "red", false],
    ["blank", "East", "red ", false],
    ["case", "East", "Red", true],
    ["case", "East", "red", false],
    ["none", "East", null, null],
    ["one", "East", "red", true],
    ["one", "East", "red", true],
    ["west", "West", "red", true],
  ],
};

/**
 * An engine's tables, each made once and written whole as often as a test
 * changes it. Its `loose` texts are in a collation that finds different
 * texts equal, where it has one.
 */
interface Store {
  settings: Record<string, unknown>;
  schema: string | null;
  write(table: string, rows: readonly Cell[][]): Promise<void>;
  close(): Promise<void>;
}

const literal = (value: Cell) => (typeof value === "string" ? `'${value}'` : String(value));
const values = (rows: readonly Cell[][]) =>
  rows.map((row) => `(${row.map(literal).join(", ")})`).join(", ");
const columnsOf = (table: string, types: Record<Kind, string>) =>
  Object.entries(TABLES[table] ?? {})
    .map(([name, kind]) => `${name} ${types[kind]}`)
    .join(", ");

const clickhouse = inject("clickhouse");
const mariadb = inject("mariadb");

let dir: string;

/** How each engine here holds the tables, its texts in a collation of its own where it has them. */
const STORES: Record<string, () => Promise<Store>> = {
  async sqlite() {
    const path = join(dir, "pivots.sqlite");
    const db = new DatabaseSync(path);
    for (const table of Object.keys(TABLES))
      db.exec(
        `CREATE TABLE ${table} (${columnsOf(table, {
          text: "TEXT COLLATE NOCASE",
          loose: "TEXT COLLATE NOCASE",
          padded: "CHAR(6)",
          int: "INTEGER",
          big: "BIGINT",
          decimal: "DECIMAL(38, 20)",
          flag: "BOOLEAN",
        })})`,
      );
    return {
      settings: { path },
      schema: null,
      async write(table, rows) {
        db.exec(`BEGIN; DELETE FROM ${table}; INSERT INTO ${table} VALUES ${values(rows)}; COMMIT`);
      },
      async close() {
        db.close();
      },
    };
  },
  async duckdb() {
    // Its source reads files, and reads them again for each statement.
    const file = (table: string) => join(dir, `${table}.csv`);
    const write = (table: string, rows: readonly Cell[][]) =>
      writeFileSync(
        file(table),
        [Object.keys(TABLES[table] ?? {}), ...rows]
          .map((row) => `${row.map((value) => value ?? "").join(",")}\n`)
          .join(""),
      );
    for (const table of Object.keys(TABLES)) write(table, ROWS[table] ?? []);
    return {
      settings: { dataFiles: Object.keys(TABLES).map(file).join("\n") },
      schema: "main",
      write: async (table, rows) => write(table, rows),
      close: async () => undefined,
    };
  },
  async postgres() {
    const database: FreshDatabase = await freshDatabase();
    const client = new pg.Client({ connectionString: database.url });
    await client.connect();
    // Finds texts equal that differ in case or accents alone, as its other collations never do.
    await client.query(
      "CREATE COLLATION loose (provider = icu, locale = 'und-u-ks-level1', deterministic = false)",
    );
    for (const table of Object.keys(TABLES))
      await client.query(
        `CREATE TABLE ${table} (${columnsOf(table, {
          text: 'text COLLATE "en-US-x-icu"',
          loose: "text COLLATE loose",
          padded: "char(6)",
          int: "integer",
          big: "bigint",
          decimal: "numeric(38, 20)",
          flag: "boolean",
        })})`,
      );
    const url = new URL(database.url);
    return {
      settings: {
        host: url.hostname,
        port: Number(url.port),
        database: url.pathname.slice(1),
        user: decodeURIComponent(url.username),
        password: decodeURIComponent(url.password),
        tls: "disable",
      },
      schema: "public",
      async write(table, rows) {
        await client.query(
          `BEGIN; DELETE FROM ${table}; INSERT INTO ${table} VALUES ${values(rows)}; COMMIT`,
        );
      },
      async close() {
        await client.end();
        await database.drop();
      },
    };
  },
  async mariadb() {
    const s = mariadb.server;
    if (s === null) throw new Error("No MariaDB server.");
    const connection = await mysql2.createConnection({
      host: s.host,
      port: s.port,
      user: s.user,
      password: s.password,
      charset: "utf8mb4",
      ...(s.ca ? { ssl: { ca: s.ca } } : {}),
    });
    await connection.query(`DROP DATABASE IF EXISTS ${NAME}`);
    await connection.query(`CREATE DATABASE ${NAME} CHARACTER SET utf8mb4`);
    await connection.query(`USE ${NAME}`);
    for (const table of Object.keys(TABLES))
      await connection.query(
        `CREATE TABLE ${table} (${columnsOf(table, {
          text: "VARCHAR(40) COLLATE utf8mb4_unicode_ci",
          loose: "VARCHAR(40) COLLATE utf8mb4_unicode_ci",
          padded: "CHAR(6)",
          int: "INT",
          big: "BIGINT",
          decimal: "DECIMAL(38, 20)",
          flag: "BOOLEAN",
        })})`,
      );
    return {
      settings: {
        host: s.host,
        port: s.port,
        database: NAME,
        user: s.user,
        password: s.password,
        tls: s.ca ? "require" : "disable",
      },
      schema: NAME,
      async write(table, rows) {
        await connection.beginTransaction();
        await connection.query(`DELETE FROM ${table}`);
        await connection.query(`INSERT INTO ${table} VALUES ${values(rows)}`);
        await connection.commit();
      },
      async close() {
        await connection.query(`DROP DATABASE IF EXISTS ${NAME}`);
        await connection.end();
      },
    };
  },
  async clickhouse() {
    if (clickhouse.url === null) throw new Error("No ClickHouse server.");
    const url = new URL(clickhouse.url);
    const query = async (text: string) => {
      const response = await fetch(url, { method: "POST", body: text });
      if (!response.ok) throw new Error(await response.text());
    };
    await query(`DROP DATABASE IF EXISTS ${NAME}`);
    await query(`CREATE DATABASE ${NAME}`);
    for (const table of Object.keys(TABLES))
      await query(
        `CREATE TABLE ${NAME}.${table} (${columnsOf(table, {
          text: "Nullable(String)",
          loose: "Nullable(String)",
          padded: "Nullable(FixedString(6))",
          int: "Nullable(Int32)",
          big: "Nullable(Int64)",
          decimal: "Nullable(Decimal(38, 20))",
          flag: "Nullable(Bool)",
        })}) ENGINE = MergeTree ORDER BY tuple()`,
      );
    return {
      settings: {
        host: url.hostname,
        port: Number(url.port),
        database: NAME,
        user: "default",
        tls: "disable",
      },
      schema: NAME,
      async write(table, rows) {
        await query(`TRUNCATE TABLE ${NAME}.${table}`);
        await query(`INSERT INTO ${NAME}.${table} VALUES ${values(rows)}`);
      },
      close: () => query(`DROP DATABASE IF EXISTS ${NAME}`),
    };
  },
};

const HERE: Record<string, boolean> = {
  sqlite: true,
  duckdb: true,
  postgres: hasPostgres,
  mariadb: mariadb.server !== null,
  clickhouse: clickhouse.url !== null,
};

let server: TestServer;
let admin: TestClient;
const stores = new Map<string, Store & { id: string }>();

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), "novi-pivot-engines-"));
  server = await createTestServer({ engines: builtinEngines(), runLimits: { maxRows: CUT } });
  admin = await server.setupAdmin();
  for (const [engine, open] of Object.entries(STORES)) {
    if (!HERE[engine]) continue;
    const store = await open();
    stores.set(engine, { ...store, id: "" });
    for (const [table, rows] of Object.entries(ROWS)) await store.write(table, rows);
    const made = await admin.ok(datasourceRoutes.create, {
      body: {
        name: engine,
        engine,
        settings: store.settings,
        timeZone: null,
        access: "none",
        cacheTtlSeconds: null,
      } as never,
    });
    stores.set(engine, { ...store, id: made.id });
  }
  await server.services.jobs.runDue();
});

afterAll(async () => {
  await server?.stop();
  for (const store of stores.values()) await store.close();
  if (dir) rmSync(dir, { recursive: true, force: true });
});

const storeOf = (engine: string) => {
  const store = stores.get(engine);
  if (store === undefined) throw new Error(`No ${engine} here.`);
  return store;
};

const tableOf = (engine: string, name: string): StructuredQuery => {
  const { id, schema } = storeOf(engine);
  return {
    type: "structured",
    version: 1,
    datasourceId: id,
    source: { type: "table", schema, table: name },
    stages: [{}],
  };
};

/** A window's events as the page's reader answers them: the window, or the server's refusal. */
function answered(events: RunEvent[]): ViewWindowAnswer {
  const error = events.find((event) => event.type === "error");
  if (error?.type === "error")
    throw new NoviError(error.error.code as ErrorCode, error.error.message, {
      ...(error.error.details === undefined
        ? {}
        : { details: error.error.details as Record<string, Json> }),
    });
  const result = events.find((event) => event.type === "result");
  const end = events.find((event) => event.type === "window");
  if (result?.type !== "result" || end?.type !== "window") throw new Error(JSON.stringify(events));
  const { type: _type, ...rest } = end;
  return { ...rest, result: result.result };
}

type Pivot = NonNullable<PivotRequest["query"]["pivot"]>;

/** The web app's source of a pivot of a table, telling `heard` of each part once it was read. */
async function reading(
  engine: string,
  table: string,
  pivot: Pivot,
  options: Partial<Pick<TableSourceOptions, "only" | "pivotKeys">> & {
    heard?: (part: ViewWindow["part"]) => Promise<void>;
  } = {},
) {
  const { heard, ...rest } = options;
  const query = tableOf(engine, table);
  const { columns } = await runResult(admin, runRoutes.adHoc, { body: { query } });
  const parts: ViewWindow["part"][] = [];
  const source = tableSource({
    ...rest,
    columns,
    read: async (ask) => {
      const answer = answered(
        await runEvents(admin, runRoutes.queryWindow, { body: { query, ...ask, fresh: true } }),
      );
      parts.push(ask.window.part);
      await heard?.(ask.window.part);
      return answer;
    },
  });
  const listed = new Map<string, PivotWindow["across"]>();
  const rows = new Map<string, Awaited<ReturnType<typeof source.pivotBlock>>["rows"]>();
  /** A window of rows, or of those it read before under a later block of the keys across. */
  const page = async (
    snapshot: string | null,
    offset: number,
    limit: number,
    asked = pivot,
    across = 0,
  ) => {
    const { window, rows: read } = await source.pivotBlock(
      {
        ...blockAcross(snapshot === null ? null : (listed.get(snapshot) ?? null), across),
        query: { version: 1, source: "answer", pivot: asked },
        schemaVersion: source.schema.version,
        revision: 1,
        snapshot,
        offset,
        limit,
      },
      new AbortController().signal,
      across > 0 ? rows.get(`${snapshot} ${offset}`) : undefined,
    );
    listed.set(window.snapshot, window.across);
    rows.set(`${window.snapshot} ${offset}`, read);
    return window;
  };
  return { source, page, parts };
}

const sum: Pivot["aggregate"] = [{ op: "sum", field: "n", as: "n" }];
const totalled: Pivot = { by: ["d"], across: "a", aggregate: sum, totals: true };

for (const engine of Object.keys(STORES)) {
  describe.skipIf(!HERE[engine])(`a pivot read on from ${engine}`, () => {
    it("draws no totals row over a heading that changed after it was listed", async () => {
      const store = storeOf(engine);
      await store.write("changing", [
        ["A", "East", 1],
        ["B", "West", 2],
      ]);
      let change = true;
      const { page, parts } = await reading(engine, "changing", totalled, {
        async heard(part) {
          // As many headings, groups and records as before: only the heading is another.
          if (change && part === "across")
            await store.write("changing", [
              ["A", "East", 1],
              ["B", "North", 2],
            ]);
        },
      });
      await expect(page(null, 0, 2)).rejects.toBeInstanceOf(PivotHeadingMismatch);
      expect(parts).toEqual(["across", "totals", "pivot"]);
      change = false;
      const next = await page(null, 0, 2);
      expect(next.across).toEqual(["East", "North"]);
      expect(next.columnTotals).toEqual([[1], [2]]);
      expect(next.grandTotal).toEqual([3]);
    });

    it("draws the totals of headings left out, missing, and without a value", async () => {
      await storeOf(engine).write("changing", [
        ["A", "East", 1],
        ["A", null, 2],
        ["B", "West", null],
        ["C", "Yak", 5],
      ]);
      const { page } = await reading(engine, "changing", totalled);
      const whole = await page(null, 0, 10);
      expect(whole.across).toEqual(["East", "West", "Yak", null]);
      expect(whole.columnTotals).toEqual([[1], [null], [5], [2]]);
      expect(whole.grandTotal).toEqual([8]);
      const bounded = await page(null, 0, 10, { ...totalled, maxKeys: 2 });
      expect(bounded.across).toEqual(["East", "West"]);
      expect(bounded).toMatchObject({ acrossCount: 4, truncated: true });
      expect(bounded.columnTotals).toEqual([[1], [null]]);
      expect(bounded.grandTotal).toEqual([8]);
    });

    it("reads keys past the first block under themselves, for the same rows, and tells a change between two", async () => {
      const store = storeOf(engine);
      const keys = [
        ...Array.from({ length: 70 }, (_, i) => `k${String(i).padStart(3, "0")}`),
        null,
      ];
      // B holds the most under a key of the second block, which orders the rows; A lacks every third.
      const records = (last: Cell[][] = []): Cell[][] => [
        ...keys.flatMap((key, i): Cell[][] => [
          ...(i % 3 ? [["A", key, i] as Cell[]] : []),
          ["B", key, 1000 + i],
        ]),
        ["C", "k001", 7],
        ...last,
      ];
      await store.write("changing", records());
      const pivot: Pivot = {
        ...totalled,
        maxKeys: 100,
        sort: [{ across: "k068", aggregate: "n", order: "descending" }],
      };
      const { page, parts } = await reading(engine, "changing", pivot);
      const first = await page(null, 0, 3);
      expect(first.across).toEqual(keys);
      const second = await page(first.snapshot, 0, 3, pivot, 64);
      expect(second.rows.map(({ key }) => key[0])).toEqual(["B", "A", "C"]);
      expect(second.rows.map(({ rowTotals }) => rowTotals)).toEqual(
        first.rows.map(({ rowTotals }) => rowTotals),
      );
      const places = keys.map((_, i) => i).slice(64);
      expect(second.rows.map(({ cells }) => cells)).toEqual([
        places.map((i) => [1000 + i]),
        places.map((i) => (i % 3 ? [i] : null)),
        places.map(() => null),
      ]);
      expect(second.columnTotals).toEqual(places.map((i) => [1000 + i + (i % 3 ? i : 0)]));
      expect(second.grandTotal).toEqual(first.grandTotal);
      expect(parts.filter((part) => part !== "across")).toEqual(["totals", "pivot", "cells"]);
      // As many records as before on each row and in all: one of B's is under a key between two.
      const moved = records().map((row): Cell[] =>
        row[0] === "B" && row[1] === "k066" ? ["B", "k066a", row[2] ?? null] : row,
      );
      for (const changed of [records([["C", "k002", 1]]), moved]) {
        await store.write("changing", changed);
        await expect(page(first.snapshot, 0, 3, pivot, 64)).rejects.toMatchObject({
          code: "snapshot-expired",
        });
      }
    });

    it("ends on a narrowed page with a record more than there is room for, and not on a changed amount", async () => {
      const store = storeOf(engine);
      const before: Cell[][] = [
        ["A", "East", 1],
        ["B", "West", 2],
        ["C", "West", 4],
      ];
      await store.write("changing", before);
      const { page } = await reading(engine, "changing", totalled);
      const first = await page(null, 0, 1);
      expect(first.grandTotal).toEqual([7]);
      // West has room for two records, and the answer none for B's second beside C's.
      await store.write("changing", [...before, ["B", "West", 2]]);
      await expect(page(first.snapshot, 1, 1)).rejects.toMatchObject({ code: "snapshot-expired" });
      await store.write("changing", before);
      const again = await page(null, 0, 1);
      await store.write("changing", [
        ["A", "East", 1],
        ["B", "West", 50],
        ["C", "West", 4],
      ]);
      const next = await page(again.snapshot, 1, 1);
      expect(next.rows).toMatchObject([{ key: ["B"], cells: [null, [50]] }]);
    });

    it("lists texts by their bytes, down and across, whatever the column's collation", async () => {
      const cells = (key: string) => TEXTS.map((text, i) => (text === key ? [i + 1] : null));
      for (const order of ["ascending", "descending"] as const) {
        const texts = order === "ascending" ? TEXTS : TEXTS.toReversed();
        const pivot: Pivot = { ...totalled, acrossOrder: order, sort: [{ field: "d", order }] };
        const { page, parts } = await reading(engine, "texts", pivot);
        const whole = await page(null, 0, 100);
        // The server takes each next window, and every page, for the headings it read itself:
        // their digest is of the keys as this source sends them back.
        expect(parts.filter((part) => part === "across").length).toBeGreaterThan(1);
        expect(whole.across).toEqual(texts);
        expect(whole.rows.map((row) => row.key[0])).toEqual(texts);
        const across = order === "ascending" ? cells : (key: string) => cells(key).toReversed();
        expect(whole.rows.map((row) => row.cells)).toEqual(texts.map(across));
        const one = await page(null, 0, 1);
        const rows = [...one.rows];
        for (let offset = 1; offset < texts.length; offset++)
          rows.push(...(await page(one.snapshot, offset, 1)).rows);
        expect(rows).toEqual(whole.rows);
      }
    });

    it("finds the records of texts stored at a width, under the text the table shows", async () => {
      const { columns, data } = await runResult(admin, runRoutes.adHoc, {
        body: { query: tableOf(engine, "padded") },
      });
      const shown = data[columns.findIndex(({ name }) => name === "a")] as string[];
      const filled = shown[0]?.slice(2) ?? "";
      const pivot: Pivot = { ...totalled, maxKeys: 100 };
      const { page, parts } = await reading(engine, "padded", pivot);
      const first = await page(null, 0, 10);
      const second = await page(first.snapshot, 0, 10, pivot, 64);
      expect(parts.at(-1)).toBe("cells");
      const places = Array.from({ length: 66 }, (_, i) => i);
      expect(first.across).toEqual(places.map((i) => two(i) + filled));
      for (const [window, from] of [
        [first, 0],
        [second, 64],
      ] as const) {
        const own = places.slice(from, from + 64);
        expect(window.columnTotals).toEqual(own.map((i) => [i + 1]));
        expect(window.rows.map((row) => row.cells)).toEqual(
          [0, 1].map((r) => own.map((i) => (i % 2 === r ? [i + 1] : null))),
        );
      }
    });

    it("keeps whole numbers a double cannot tell apart as two, in order, and opens each exactly", async () => {
      const pivot: Pivot = { by: ["k"], across: "j", aggregate: sum, totals: true };
      const { source } = await reading(engine, "numbers", pivot, { pivotKeys: ["k", "j"] });
      const model = new ReadingPivotModel({ source, query: { pivot }, settleDelay: 0 });
      try {
        model.setViewport(1000, 500);
        await waitFor(() => {
          if (model.status.error) throw model.status.error;
          return model.row(3).kind === "row";
        }, "the model's rows");
        const digits = WHOLE.map(String);
        expect(model.columnLayout.slice(1, -1).map(({ title }) => title)).toEqual(digits);
        expect(digits.map((_, row) => model.textAt(row, 0))).toEqual(digits);
        for (const [i, key] of digits.entries())
          expect(
            remotePivotClick(
              model,
              { rows: "k", pivot: "j" },
              { rowIndex: i, column: model.columnLayout[i + 1]?.id ?? "" },
            ),
          ).toEqual({
            kind: "row",
            values: { k: key, j: key, n: i + 1 },
            column: "n",
            every: true,
          });
      } finally {
        model.dispose();
      }
    });

    // SQLite holds a decimal as a double, and a CSV file's decimals are read as doubles.
    it.skipIf(engine === "sqlite" || engine === "duckdb")(
      "keeps decimals a double cannot tell apart as two headings",
      async () => {
        const pivot: Pivot = { by: ["k"], across: "m", aggregate: sum, totals: true };
        const { page } = await reading(engine, "numbers", pivot, { pivotKeys: ["k", "m"] });
        const whole = await page(null, 0, 10);
        expect(whole.across).toEqual(CLOSE);
        expect(whole.columnTotals).toEqual([[3], [7]]);
      },
    );

    it("says the one text or yes or no of a cell, none, or several", async () => {
      const pivot: Pivot = {
        by: ["d"],
        across: "a",
        aggregate: [{ aggregate: "word" }, { aggregate: "flag" }],
        sort: [{ across: "East", aggregate: "word", order: "descending" }],
      };
      const { page } = await reading(engine, "cells", pivot, {
        only: [
          { name: "word", kind: "category" },
          { name: "flag", kind: "category" },
        ],
      });
      const several = { several: true };
      const whole = await page(null, 0, 10);
      expect(whole.across).toEqual(["East", "West"]);
      expect(whole.rows.map(({ key, cells }) => [key[0], ...cells])).toEqual([
        ["one", ["red", "true"], null],
        ["accent", [several, "true"], null],
        ["blank", [several, "false"], null],
        ["case", [several, several], null],
        ["none", [null, null], null],
        ["west", null, ["red", "true"]],
      ]);
      const first = await page(null, 0, 1);
      const rows = [...first.rows];
      for (let offset = 1; offset < whole.rows.length; offset++)
        rows.push(...(await page(first.snapshot, offset, 1)).rows);
      expect(rows).toEqual(whole.rows);
    });
  });
}

it.skipIf(!HERE.clickhouse)(
  "finds rows and a later block by keys that hold a NUL, on an engine whose texts do",
  async () => {
    const keys = Array.from({ length: 66 }, (_, i) => (i === 63 ? "63\0a" : two(i)));
    await storeOf("clickhouse").write(
      "changing",
      keys.map((a, i) => [i % 2 ? "r\0b" : "r", a, i]),
    );
    const pivot: Pivot = { ...totalled, maxKeys: 100 };
    const { page, parts } = await reading("clickhouse", "changing", pivot);
    const first = await page(null, 0, 10);
    // The grid's labels show a NUL as its picture.
    expect([first.across[63], first.rows.map(({ key }) => key[0])]).toEqual(["63␀a", ["r", "r␀b"]]);
    expect(first.rows[1]?.cells[63]).toEqual([63]);
    // Named by the rows' keys, past the last key of the block before; then from the rows' place.
    const second = await page(first.snapshot, 0, 10, pivot, 64);
    expect(second.rows.map(({ cells }) => cells)).toEqual([
      [[64], null],
      [null, [65]],
    ]);
    const next = await page(first.snapshot, 1, 1, pivot, 64);
    expect(next.rows).toMatchObject([{ key: ["r␀b"], cells: [null, [65]] }]);
    expect(parts.slice(-2)).toEqual(["cells", "pivot"]);
  },
);

/**
 * A pivot is held to what was read of it before wherever an answer allows
 * it (docs/architecture.md, "What a live pivot tells of a change").
 */
describe("a table that changes under a pivot being read", () => {
  const key = (i: number) => `k${two(i)}`;
  /** A row with a record under each of two blocks of keys, of the amounts given and otherwise missing. */
  const row = (amounts: Record<number, number>, keys = 65, rest: number | null = null): Cell[][] =>
    Array.from({ length: keys }, (_, i) => ["A", key(i), amounts[i] ?? rest]);
  const ones = row({}, 65, 1);
  const bare: Cell[][] = ["A", "B", "C", "D"].flatMap((d) => [
    [d, "x", null],
    [d, "y", null],
  ]);
  /** The same records, the one under key `from` now under the first. */
  const moved = (rows: Cell[][], ...from: number[]) =>
    rows.map(([d, a, n]): Cell[] => [
      d ?? null,
      from.some((i) => a === key(i)) ? key(0) : (a ?? null),
      n ?? null,
    ]);
  /** What changes, the table before, the part of the reading after which it does, the table then, and the rows read at a time. */
  const cases: [string, Cell[][], ViewWindow["part"], Cell[][], number?][] = [
    [
      "the one amount goes missing before the totals",
      [["A", "x", 1]],
      "across",
      [["A", "x", null]],
    ],
    [
      "an amount comes where all were missing, though it adds nothing",
      row({}),
      "pivot",
      row({ 64: 0 }),
    ],
    ["two amounts of a row change places", row({ 0: 1, 64: 2 }), "pivot", row({ 0: 2, 64: 1 })],
    ["a key's one record goes under another", ones, "pivot", moved(ones, 64)],
    [
      "an amount under a key left out changes before the rows are read",
      row({}, 67, 1),
      "totals",
      row({ 66: 5 }, 67, 1),
    ],
    [
      "an amount comes where all were missing, on a page of some of the rows",
      bare,
      "totals",
      [["A", "x", 7], ...bare.slice(1)],
      1,
    ],
    [
      "an amount changes on a page of some of the rows, the only one under its key",
      [
        ["A", "x", 1],
        ["B", "y", 1],
      ],
      "totals",
      [
        ["A", "x", 5],
        ["B", "y", 1],
      ],
      1,
    ],
    [
      "more records leave their keys than the rows not read can hold",
      [...row({}, 66, 1), ["B", key(0), 1]],
      "pivot",
      [...moved(row({}, 66, 1), 64, 65), ["B", key(0), 1]],
      1,
    ],
    [
      "a record without a value goes from a row read after the run's limit cut the page",
      [...bare, ["D", "y", null]],
      "pivot",
      bare,
    ],
  ];
  it.each(cases)("is told of where %s", async (_, before, after, then, limit = 10) => {
    const store = storeOf("sqlite");
    await store.write("changing", before);
    let change = false;
    const pivot: Pivot = { ...totalled, maxKeys: 66 };
    const { page } = await reading("sqlite", "changing", pivot, {
      async heard(part) {
        if (change && part === after) await store.write("changing", then);
      },
    });
    /** The first rows under the first block of keys, and under the second where there is one. */
    const read = async () => {
      const first = await page(null, 0, limit);
      if (first.across.length > 64) await page(first.snapshot, 0, limit, pivot, 64);
    };
    await read();
    change = true;
    await expect(read()).rejects.toMatchObject({ code: "snapshot-expired" });
  });
});

describe("the headings' window", () => {
  const view = (maxKeys: number): TableView => ({
    version: 1,
    sort: [],
    pivot: {
      by: [{ kind: "value", column: "d" }],
      across: { kind: "value", column: "a" },
      aggregates: [{ name: "m0", of: { kind: "column", column: "n", function: "sum" } }],
      totals: { row: true, columns: true },
      sort: [],
      acrossOrder: "asc",
      maxKeys,
    },
  });

  it.each([1, 2, 3, 4])(
    "ends the same on the server and on the fixture the web app is tested with, %i headings shown of 4",
    async (maxKeys) => {
      const rows: Cell[][] = ["East", "North", "South", "West"].map((a, i) => ["A", a, i]);
      await storeOf("sqlite").write("changing", rows);
      const query = tableOf("sqlite", "changing");
      const { columns } = await runResult(admin, runRoutes.adHoc, { body: { query } });
      const fixture = new WindowsFixture({
        columns,
        rows: rows.map(([d, a, n]) => ({ d: d as string, a: a as string, n: n as number })),
        cut: CUT,
      });
      type Ask = Parameters<WindowsFixture["answer"]>[0];
      const ends = async (read: (ask: Ask) => ViewWindowAnswer | Promise<ViewWindowAnswer>) => {
        const told: unknown[] = [];
        const keys: (string | null)[] = [];
        let after: string | null = null;
        let token: string | null = null;
        do {
          const answer: ViewWindowAnswer = await read({
            view: view(maxKeys),
            window: {
              part: "across",
              limit: maxKeys - keys.length,
              after,
              skip: 0,
            },
            reading: token,
            fresh: true,
          });
          const page = answer.result.data[0] as string[];
          keys.push(...page);
          told.push([page, answer.more, answer.next !== null, answer.stop]);
          after = answer.next;
          token = answer.reading.token;
        } while (after !== null);
        return told;
      };
      const served = await ends(async (ask) =>
        answered(await runEvents(admin, runRoutes.queryWindow, { body: { query, ...ask } })),
      );
      expect(await ends((ask) => fixture.answer(ask))).toEqual(served);
      // The last heading within the bound has none after it to read, even where more are left out.
      expect(served.at(-1)).toMatchObject([expect.any(Array), maxKeys < 4, false, undefined]);
    },
  );

  it("ends the list at a heading too long to read on from, and says that others are left out", async () => {
    const headings = ["k0", "k1", `k2${"x".repeat(3000)}`, "k3", "k4"];
    await storeOf("sqlite").write(
      "changing",
      headings.map((a, i) => ["A", a, i + 1]),
    );
    const { page } = await reading("sqlite", "changing", { ...totalled, maxKeys: 1023 });
    const window = await page(null, 0, 10);
    // The run's limit cuts the list after the long one, the last it keeps.
    expect(window).toMatchObject({
      across: headings.slice(0, CUT),
      acrossCount: 5,
      truncated: true,
    });
    expect(window.rows).toMatchObject([{ cells: [[1], [2], [3]], rowTotals: [15] }]);
    expect(window.grandTotal).toEqual([15]);
  });

  it("is refused, for the page to draw its own rows, where a block of them is too long to travel", async () => {
    const long = VIEW_PIVOT_KEY_TEXT / 2;
    const read = async (length: number) => {
      await storeOf("sqlite").write(
        "changing",
        ["a", "b"].map((a) => ["A", a.repeat(length), 1]),
      );
      const query = tableOf("sqlite", "changing");
      const window = { part: "across", limit: 8, after: null, skip: 0 };
      const body = { query, view: view(8), window, reading: null, fresh: true } as const;
      return runEvents(admin, runRoutes.queryWindow, { body } as never);
    };
    expect(answered(await read(long)).result.rowCount).toBe(2);
    expect((await read(long + 1)).find((event) => event.type === "error")).toMatchObject({
      error: { message: PIVOT_KEYS_TOO_LONG, details: { reading: "too-large" } },
    });
  });

  it("is refused in a pivot's words, and for a reason of its own, where its statement is longer than the database takes", async () => {
    const path = join(dir, "pivots.sqlite");
    const small = await createTestServer({
      engines: [{ driver: sqliteDriver(), dialect: { ...sqlite, maxStatementBytes: 64 } }],
    });
    try {
      const reader = await small.setupAdmin();
      const { id } = await reader.ok(datasourceRoutes.create, {
        body: {
          name: "Small",
          engine: "sqlite",
          settings: { path },
          access: "none",
          cacheTtlSeconds: null,
        },
      });
      await small.services.jobs.runDue();
      const query = { ...tableOf("sqlite", "changing"), datasourceId: id };
      const refusal = async (client: TestClient, view: TableView, window: ViewWindow) => {
        const events = await runEvents(client, runRoutes.queryWindow, {
          body: { query, view, window, reading: null },
        });
        const error = events.find((event) => event.type === "error");
        if (error?.type !== "error") throw new Error(JSON.stringify(events));
        return error.error;
      };
      const page = { limit: 64, after: null, skip: 0 };
      const headings: ViewWindow = { ...page, part: "across" };
      expect(await refusal(reader, view(64), headings)).toMatchObject({
        code: "invalid-query",
        message: expect.stringMatching(
          /^This pivot is too large for the database\. Choose fewer values or filter the column across/,
        ),
        details: { reading: "too-large" },
      });
      // Who may not read the data is told that alone, however large the pivot is.
      const other = await small.addUser(reader, { email: "bo@example.com", name: "Bo" });
      const denied = await refusal(other, view(64), headings);
      expect(denied.code).toBe("not-found");
      expect(denied.details?.reading).toBeUndefined();
      // A table of the same question is told of its question.
      const table = await refusal(
        reader,
        { version: 1, sort: [{ column: "d", direction: "asc" }] },
        { ...page, part: "rows", parent: [] },
      );
      expect(table.message).toMatch(/^This question's query is longer than SQLite accepts/);
      expect(table.details?.reading).toBeUndefined();
    } finally {
      await small.stop();
    }
  });
});

/**
 * ClickHouse takes a statement of 128 KiB at most, which a pivot's page
 * nears by what it writes for each cell. The question sums a number under
 * 64 headings and asks whether each sum is over 0, over 1 and so on.
 */
describe.skipIf(!HERE.clickhouse)("a pivot of yes or no under 64 headings on clickhouse", () => {
  const DOWN = 200;
  const ACROSS = 64;
  let wide: TestServer;
  let reader: TestClient;
  let datasourceId: string;

  beforeAll(async () => {
    const store = storeOf("clickhouse");
    await store.write(
      "changing",
      Array.from({ length: DOWN * ACROSS }, (_, i) => [
        `d${String(Math.floor(i / ACROSS)).padStart(3, "0")}`,
        `k${two(i % ACROSS)}`,
        i % 8,
      ]),
    );
    // With the limit a server has, which cuts the 12,800 rows.
    wide = await createTestServer({ engines: builtinEngines() });
    reader = await wide.setupAdmin();
    const made = await reader.ok(datasourceRoutes.create, {
      body: {
        name: "Wide",
        engine: "clickhouse",
        settings: store.settings,
        timeZone: null,
        access: "none",
        cacheTtlSeconds: null,
      } as never,
    });
    datasourceId = made.id;
    await wide.services.jobs.runDue();
  });

  afterAll(async () => {
    await wide?.stop();
  });

  /** The question's answer, and the grid's model of its pivot, once it drew or was refused. */
  async function opened(filters: StructuredQuery["stages"][number]["filters"] = []) {
    const measures = Array.from({ length: 6 }, (_, i) => `over${i}`);
    const query: StructuredQuery = {
      ...tableOf("clickhouse", "changing"),
      datasourceId,
      stages: [
        {
          filters,
          breakouts: ["d", "a"].map((name) => ({ name, expr: col(name) })),
          aggregations: measures.map((name, i) => ({
            name,
            expr: call(">", [call("sum", [col("n")]), lit(i)]),
          })),
        },
      ],
    };
    const result = await runResult(reader, runRoutes.adHoc, { body: { query } });
    const { drawing } = await drawVisualization(
      createVisualizationRegistry(builtinVisualizations()),
      result,
      { type: "pivot", settings: { rows: "d", pivot: "a", measures, totals: false } },
      {
        timeZone: "UTC",
        locale: "en-US",
        width: 1280,
        height: 820,
        mode: "interactive",
        theme: "auto",
      },
    );
    if (drawing.kind !== "pivot") throw new Error("Expected a pivot");
    const source = tableSource({
      columns: result.columns,
      only: pivotAggregates(drawing, result),
      pivotKeys: ["d", "a"],
      read: async (ask) =>
        answered(await runEvents(reader, runRoutes.queryWindow, { body: { query, ...ask } })),
    });
    const model = new ReadingPivotModel({
      ...remotePivotModelOptions(drawing, source),
      settleDelay: 0,
    });
    model.setViewport(1280, 820);
    await waitFor(
      () => model.status.error !== null || model.status.total !== null,
      "the model's total or its refusal",
    );
    return { result, drawing, model };
  }

  it("reads six on past the rows the question returned, each cell its own", async () => {
    const { result, drawing, model } = await opened();
    try {
      expect(result).toMatchObject({ rowCount: 10_000, truncated: true });
      expect(drawing.reading?.allowed).toBe(true);
      expect(model.status.error).toBeNull();
      expect(model.rowCount).toBe(DOWN);
      // One record a cell, its number the heading's place in turns of eight.
      const flags = Array.from({ length: ACROSS * 6 }, (_, i) =>
        (Math.floor(i / 6) % 8) - (i % 6) > 0 ? "Yes" : "No",
      );
      for (const row of [0, DOWN - 1])
        expect(model.columnLayout.map((_, i) => model.textAt(row, i))).toEqual([
          `d${String(row).padStart(3, "0")}`,
          ...flags,
        ]);
    } finally {
      model.dispose();
    }
  });

  it("says they are too large under a long filter, for a reason the page draws its own rows on", async () => {
    // As many parts as a step takes. Every row passes, and the question itself is well within
    // what ClickHouse takes.
    const other = (value: number) => call("!=", [col("n"), lit(value)]);
    const { result, model } = await opened(
      Array.from({ length: 200 }, (_, i) => call("or", [other(100 + i), other(300 + i)])),
    );
    try {
      expect(result.truncated).toBe(true);
      expect(model.status.error).toBeInstanceOf(ReadingTooLarge);
      expect(model.status.error?.message).toMatch(/^This pivot is too large for the database\./);
    } finally {
      model.dispose();
    }
  });
});
