import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { sqliteDriver } from "@novi/connectors";
import {
  datasourceRoutes,
  type ErrorCode,
  type Json,
  NoviError,
  type ResultSet,
  type RunEvent,
  runRoutes,
  type StructuredQuery,
  type ViewWindowAnswer,
} from "@novi/core";
import { sqlite } from "@novi/sql";
import { tableSource } from "@novi/viz";
import { blockAcross } from "@novi/viz/fixtures";
import {
  checkGridSource,
  type FixtureValue,
  GRID_SOURCE_FIXTURES,
  type SourceFixture,
} from "herceg/grid/conformance";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { freshDatabase, hasPostgres } from "./support/postgres.ts";
import { runEvents } from "./support/sample-world.ts";
import { createTestServer, type TestClient, type TestServer } from "./support/server.ts";
import { ServerStage } from "./support/stage.ts";

/**
 * Herceg's conformance fixtures against the source the web app hands its
 * remote grid (`tableSource` in `@novi/viz`), reading each fixture's rows
 * from a SQLite table through the server's window route, as a person's
 * table does. The source declares what the database does otherwise than
 * Herceg's defaults (`tableSchema`): text in the database's order, equal
 * as its dialect declares (SQLite's: only when identical), and no
 * infinities, which travel as missing values (`ResultColumn.nonFinite`).
 * Herceg counts the steps that assume otherwise as not applying. Of the
 * rest, these are left out, and why:
 *
 * | Left out | Why |
 * | --- | --- |
 * | Every step with a `filter` | A table is filtered by the page's filters, not in its headers: the source refuses a filter. |
 * | The check of a source's own text order and equality (`labels`) | It filters by each group's key (`==`), which the source refuses. |
 * | Every step grouping by a time's calendar bucket or a number's bin, or naming the zone or week start that shape them | The database groups a table by its columns' values only; buckets and bins are not read in it yet (architecture, "Large tables"). |
 * | Every `insert` step | A database queried where it is keeps no snapshot: a reading of it is at most its cache lifetime, and a window not yet read reads the rows as they are then (architecture, "Large tables"). |
 * | Pivots by several keys down | Only one grouping down is offered. |
 */

/** A fixture without the steps left out (above). */
function applying(fixture: SourceFixture): SourceFixture {
  return {
    ...fixture,
    steps: fixture.steps.filter((step) => {
      if ("insert" in step || "labels" in step) return false;
      const query = step.query;
      if (
        "pivot" in query &&
        query.pivot &&
        (typeof query.pivot.across !== "string" || query.pivot.by.length > 1)
      )
        return false;
      if (query.filter !== undefined) return false;
      if (query.timeZone !== undefined || query.weekStart !== undefined) return false;
      return !("group" in query && (query.group?.by ?? []).some((by) => typeof by !== "string"));
    }),
  };
}

const FIXTURES = GRID_SOURCE_FIXTURES.map(applying);

/** A fixture's value as SQLite stores it: a time as ISO text, an infinity as SQLite's. */
function stored(value: FixtureValue, kind: string): string | number | null {
  if (value === null) return null;
  if (typeof value === "object") {
    return value.number === "+infinity" ? Number.POSITIVE_INFINITY : Number.NEGATIVE_INFINITY;
  }
  if (kind === "time" && typeof value === "number") {
    return new Date(value).toISOString().replace("T", " ").replace("Z", "");
  }
  if (typeof value === "number" && Number.isNaN(value)) return null;
  return value;
}

const SQL_TYPES: Record<string, string> = { number: "REAL", category: "TEXT", time: "DATETIME" };

let server: TestServer;
let admin: TestClient;
let dir: string;
let datasourceId: string;
const tables = new Map<string, string>();

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), "novi-conformance-"));
  const path = join(dir, "fixtures.sqlite");
  const db = new DatabaseSync(path);
  GRID_SOURCE_FIXTURES.forEach((fixture, index) => {
    const table = `fixture_${index}`;
    tables.set(fixture.name, table);
    const names = Object.keys(fixture.columns);
    const columns = names.map((name) => {
      const column = fixture.columns[name];
      const type = name === fixture.key ? "INTEGER PRIMARY KEY" : SQL_TYPES[column?.kind ?? ""];
      return `"${name}" ${type ?? "TEXT"}`;
    });
    db.exec(`CREATE TABLE ${table} (${columns.join(", ")})`);
    const insert = db.prepare(
      `INSERT INTO ${table} (${names.map((name) => `"${name}"`).join(", ")}) VALUES (${names.map(() => "?").join(", ")})`,
    );
    const count = fixture.columns[fixture.key]?.values.length ?? 0;
    for (let row = 0; row < count; row += 1) {
      insert.run(
        ...names.map((name) => {
          const column = fixture.columns[name];
          return stored(column?.values[row] ?? null, column?.kind ?? "");
        }),
      );
    }
  });
  db.exec("CREATE TABLE orders (customer INTEGER, product TEXT, amount INTEGER)");
  const order = db.prepare("INSERT INTO orders VALUES (?, ?, ?)");
  order.run(1, "A", 2);
  order.run(2, "B", 3);
  db.exec("CREATE TABLE widths (label TEXT, heading TEXT, amount INTEGER, position INTEGER)");
  const widths = db.prepare("INSERT INTO widths VALUES (?, ?, ?, ?)");
  for (let n = 1; n <= 65; n++)
    widths.run(String(n).padStart(4000, "0"), String(n).padStart(2000, "0"), n, n);
  db.close();
  server = await createTestServer({ engines: [{ driver: sqliteDriver(), dialect: sqlite }] });
  admin = await server.setupAdmin();
  const source = await admin.ok(datasourceRoutes.create, {
    body: {
      name: "Fixtures",
      engine: "sqlite",
      settings: { path },
      access: "none",
      cacheTtlSeconds: null,
    },
  });
  datasourceId = source.id;
  await server.services.jobs.runDue();
});

afterAll(async () => {
  await server?.close();
  if (dir) rmSync(dir, { recursive: true, force: true });
});

/** A window's events as the reader answers them: the window, or the server's refusal. */
function answered(events: RunEvent[]): ViewWindowAnswer {
  const error = events.find((event) => event.type === "error");
  if (error?.type === "error") {
    throw new NoviError(error.error.code as ErrorCode, error.error.message, {
      ...(error.error.details === undefined
        ? {}
        : { details: error.error.details as Record<string, Json> }),
    });
  }
  const result = events.find((event) => event.type === "result");
  const end = events.find((event) => event.type === "window");
  if (result?.type !== "result" || end?.type !== "window") {
    throw new Error(`A window without its answer: ${JSON.stringify(events)}`);
  }
  const { type: _type, ...rest } = end;
  return { ...rest, result: result.result };
}

describe("Herceg's conformance fixtures against a table that reads on", () => {
  it("answers every fixture that applies, as Herceg's remote grid asks", async () => {
    const report = await checkGridSource(
      {
        async install(fixture) {
          const query: StructuredQuery = {
            type: "structured",
            version: 1,
            datasourceId,
            source: { type: "table", schema: null, table: tables.get(fixture.name) ?? "" },
            stages: [{}],
          };
          const whole = await runEvents(admin, runRoutes.adHoc, { body: { query } });
          const result = whole.find((event) => event.type === "result");
          if (result?.type !== "result") throw new Error(JSON.stringify(whole));
          const columns = (result.result as ResultSet).columns;
          return tableSource({
            columns,
            // As the server says of an answer the row limit cut, from the dialect's declaration.
            textEquality: sqlite.textOrderTotal ? "identical" : "source",
            read: async (ask) =>
              answered(
                await runEvents(admin, runRoutes.queryWindow, {
                  body: {
                    query,
                    view: ask.view,
                    window: ask.window,
                    reading: ask.reading,
                    ...(ask.fresh ? { fresh: true } : {}),
                  },
                }),
              ),
          });
        },
      },
      FIXTURES,
    );
    expect(report.failures).toEqual([]);
    expect(report.checked).toBe(33);
  });
});

for (const database of ["PGlite", "PostgreSQL"] as const) {
  it.skipIf(database === "PostgreSQL" && !hasPostgres)(
    `one pivot reading keeps its keys and totals across a live insert or ends on ${database}`,
    async () => {
      const pg = database === "PostgreSQL" ? await freshDatabase() : null;
      const secondServer = pg
        ? await createTestServer({
            database: await pg.open(),
            engines: [{ driver: sqliteDriver(), dialect: sqlite }],
          })
        : null;
      const reader = secondServer ? await secondServer.setupAdmin() : admin;
      const path = join(dir, "fixtures.sqlite");
      const db = new DatabaseSync(path);
      try {
        const id = secondServer
          ? (
              await reader.ok(datasourceRoutes.create, {
                body: {
                  name: "Pivot",
                  engine: "sqlite",
                  settings: { path },
                  access: "none",
                  cacheTtlSeconds: null,
                },
              })
            ).id
          : datasourceId;
        if (secondServer) await secondServer.services.jobs.runDue();
        const stage = new ServerStage();
        const query: StructuredQuery = {
          type: "structured",
          version: 1,
          datasourceId: id,
          source: { type: "table", schema: null, table: "orders" },
          stages: [{}],
        };
        const whole = await runEvents(reader, runRoutes.adHoc, { body: { query } });
        const result = whole.find((event) => event.type === "result");
        if (result?.type !== "result") throw new Error("No orders");
        const parts: string[] = [];
        const source = tableSource({
          columns: result.result.columns,
          read: async (ask) => {
            parts.push(ask.window.part);
            await stage.before(ask.window.part, () => "");
            return answered(
              await runEvents(reader, runRoutes.queryWindow, {
                body: { query, ...ask, fresh: true },
              }),
            );
          },
        });
        if (!source.pivot) throw new Error("No pivot");
        const read = (snapshot: string | null, offset: number) =>
          source.pivot?.(
            {
              query: {
                version: 1,
                source: "answer",
                pivot: {
                  by: ["customer"],
                  across: "product",
                  aggregate: [{ field: "amount", op: "sum", as: "amount" }],
                  totals: true,
                },
              },
              schemaVersion: source.schema.version,
              revision: 1,
              ...blockAcross(snapshot === null ? null : ["A", "B"]),
              snapshot,
              limit: 1,
              offset,
            },
            new AbortController().signal,
          );
        const first = await read(null, 0);
        if (!first) throw new Error("No pivot");
        expect(first.across).toEqual(["A", "B"]);
        expect(first.grandTotal).toEqual([5]);
        const gate = stage.hold((part) => part === "pivot");
        const later = read(first.snapshot, 1);
        await gate.reached;
        try {
          db.prepare("INSERT INTO orders VALUES (?, ?, ?)").run(2, "C", 10);
        } finally {
          gate.release();
        }
        await expect(later).rejects.toMatchObject({ code: "snapshot-expired" });
        expect(parts).toEqual(["across", "totals", "pivot", "pivot"]);
        const fresh = await read(null, 0);
        expect(fresh?.across).toEqual(["A", "B", "C"]);
        expect(fresh?.grandTotal).toEqual([15]);
      } finally {
        db.exec("DELETE FROM orders WHERE product='C'");
        db.close();
        await secondServer?.close();
        await pg?.drop();
      }
    },
  );
}

it.each([true, false])(
  "keeps the rows at a long place and all 64 long headings (long key down %s)",
  async (longDown) => {
    const query: StructuredQuery = {
      type: "structured",
      version: 1,
      datasourceId,
      source: { type: "table", schema: null, table: "widths" },
      stages: [{}],
    };
    const whole = await runEvents(admin, runRoutes.adHoc, { body: { query } });
    const result = whole.find((event) => event.type === "result");
    if (!result) throw new Error("No rows");
    const stops: string[] = [];
    const source = tableSource({
      columns: result.result.columns,
      read: async (ask) =>
        answered(
          await runEvents(admin, runRoutes.queryWindow, { body: { query, ...ask, fresh: true } }),
        ),
      onReading: (state) => {
        if (state.stop) stops.push(state.stop);
      },
    });
    if (!source.pivot) throw new Error("No pivot");
    const first = await source.pivot(
      {
        schemaVersion: source.schema.version,
        revision: 1,
        ...blockAcross(null),
        snapshot: null,
        offset: 0,
        limit: 2,
        query: {
          version: 1,
          source: "answer",
          pivot: {
            by: [longDown ? "label" : "position"],
            across: longDown ? "heading" : "label",
            aggregate: [{ op: "sum", field: "amount", as: "amount" }],
            totals: true,
          },
        },
      },
      new AbortController().signal,
    );
    expect(first.across).toHaveLength(64);
    expect(first.across[0]).toBe("1".padStart(longDown ? 2000 : 4000, "0"));
    expect(first.rows[0]?.cells[0]).toEqual([1]);
    expect(first.rows[1]?.cells[1]).toEqual([2]);
    expect(first.grandTotal).toEqual([2145]);
    expect(first.total).toBe(longDown ? 2 : 65);
    expect(stops).toHaveLength(longDown ? 1 : 0);
    if (longDown) expect(stops[0]).toMatch(/too long.*filter/i);
  },
);
