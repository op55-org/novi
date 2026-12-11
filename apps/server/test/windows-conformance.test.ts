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
import {
  checkGridSource,
  type FixtureValue,
  GRID_SOURCE_FIXTURES,
  type SourceFixture,
} from "herceg/grid/conformance";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { runEvents } from "./support/sample-world.ts";
import { createTestServer, type TestClient, type TestServer } from "./support/server.ts";

/**
 * Herceg's conformance fixtures against the source the web app hands its
 * remote grid (`tableSource` in `@novi/viz`), reading each fixture's rows
 * from a SQLite table through the server's window route, as a person's
 * table does. What does not apply, and why:
 *
 * | Not applied | Why |
 * | --- | --- |
 * | "string order", whole | Text sorts as the database's collation orders it (SQLite's: by bytes), not by UTF-16 code units; the source does not declare its text order (Herceg's issue 66). |
 * | "missing values and NaN", whole | Its numbers hold both infinities, which travel as missing values (`ResultColumn.nonFinite`), so they sort and total as missing; the source does not declare its infinities (Herceg's issue 66). |
 * | Steps of "group and leaf sorts" grouping by `k` | The same: `k` holds both infinities. |
 * | Every step with a `filter` | A table is filtered by the page's filters, not in its headers: the source refuses a filter. |
 * | Every `insert` step | A database queried where it is keeps no snapshot: a reading of it is at most its cache lifetime, and a window not yet read reads the rows as they are then (architecture, "Large tables"). |
 */

/** Whole fixtures that do not apply, by name, with why. */
const NOT_APPLYING: Record<string, string> = {
  "string order": "text sorts as the database's collation orders it",
  "missing values and NaN": "infinities travel as missing values",
};

/** Steps of a fixture that do not apply: a filter, an insert, and a grouping by a column with infinities. */
function applying(fixture: SourceFixture): SourceFixture {
  const infinite = new Set(
    Object.entries(fixture.columns)
      .filter(([, column]) =>
        column.values.some((value) => typeof value === "object" && value !== null),
      )
      .map(([name]) => name),
  );
  return {
    ...fixture,
    steps: fixture.steps.filter((step) => {
      if ("insert" in step) return false;
      if (step.query.filter !== undefined) return false;
      return !(step.query.group?.by ?? []).some((field) => infinite.has(field));
    }),
  };
}

const FIXTURES = GRID_SOURCE_FIXTURES.filter((fixture) => !(fixture.name in NOT_APPLYING)).map(
  applying,
);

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
  db.close();
  server = await createTestServer({ engines: [{ driver: sqliteDriver(), dialect: sqlite }] });
  admin = await server.setupAdmin();
  const source = await admin.ok(datasourceRoutes.create, {
    body: { name: "Fixtures", engine: "sqlite", settings: { path }, access: "none" },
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
    expect(report.checked).toBeGreaterThan(0);
  });

  it("names every fixture it does not apply whole", () => {
    const names = GRID_SOURCE_FIXTURES.map((fixture) => fixture.name);
    for (const name of Object.keys(NOT_APPLYING)) expect(names).toContain(name);
  });
});
