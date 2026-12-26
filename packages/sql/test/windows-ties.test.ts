import type { RelationInfo, TableView } from "@novi/core";
import { TABLE_VIEW_VERSION } from "@novi/core";
import { isViewRefusal, type Place } from "@novi/query";
import { beforeAll, describe, expect } from "vitest";
import { compile, type SqlParam } from "../src/index.ts";
import { isLacking } from "./engines/descriptor.ts";
import { INFLUXDB } from "./engines/influxdb.ts";
import { type Engine, forEachEngine, type Value } from "./engines.ts";
import { nativeTable, schemaOf } from "./fixtures.ts";
import {
  double,
  exact,
  info,
  orderOf,
  pivotWindows,
  questionOf,
  type Reading,
  read,
  reading,
  SETTINGS,
  sortsOf,
  structured,
  whole,
  written,
} from "./window-reading.ts";

/**
 * Windows of rows an order does not tell apart, read on by the place each
 * ends at: rows that share a time, and rows a database finds alike which are
 * not the same.
 */

/**
 * Places at times: a table sorted by a time that many rows share, by times
 * some microseconds apart within one millisecond, by a time column holding
 * days (as whole numbers of milliseconds, another way a time is stored),
 * or by one with missing times, read a window at a time, with a key
 * and without one, both ways: every row once, in the order the database
 * reads them at once. On an engine that gives a time back exactly
 * (`TimeDialect.exactTime`) each window skips at most the row its place is
 * at; on one that does not, a place stops at the time and counts.
 */
const AT_KEYED = "at_keyed";
const AT_ALIKE = "at_alike";
const AT_ROWS = 240;
const MIDNIGHT = Date.UTC(2026, 0, 1);

/** A table of times, with a key (`id`) or without one. */
function times(engine: Engine, keyed: boolean): RelationInfo {
  const types = engine.descriptor.types;
  const fine = engine.descriptor.fineInstant;
  const fineColumn = info("fine", "datetime", isLacking(fine) ? types.instant : fine.type);
  if (!isLacking(fine)) fineColumn.temporalStorage = fine.storage;
  return {
    schema: schemaOf(engine.id),
    name: keyed ? AT_KEYED : AT_ALIKE,
    displayName: keyed ? AT_KEYED : AT_ALIKE,
    columns: [
      ...(keyed ? [info("id", "integer", types.integer, true)] : []),
      fineColumn,
      { ...info("day", "datetime", types.bigint), temporalStorage: "epoch-ms" },
      info("gap", "datetime", types.instant),
      info("v", "integer", types.integer),
    ],
  };
}

/** `MIDNIGHT` moved by microseconds, as ISO text with six digits after the second. */
function micros(offset: number): string {
  const at = new Date(MIDNIGHT + Math.floor(offset / 1000)).toISOString();
  return `${at.slice(0, 19)}.${String(offset % 1_000_000).padStart(6, "0")}Z`;
}

async function createTimes(engine: Engine): Promise<void> {
  const fine = engine.descriptor.fineInstant;
  for (const keyed of [true, false]) {
    const rows: SqlParam[][] = [];
    for (let i = 0; i < AT_ROWS; i++) {
      const row: SqlParam[] = [
        // Ten microseconds apart: a hundred rows to each millisecond shown.
        isLacking(fine)
          ? new Date(MIDNIGHT + Math.floor(i / 100)).toISOString()
          : fine.value(micros(i * 10)),
        // Days, each the midnight of one of five.
        MIDNIGHT + (i % 5) * 86_400_000,
        // Missing a quarter of the time; otherwise one of seven seconds.
        i % 4 === 0 ? null : new Date(MIDNIGHT + (i % 7) * 1000).toISOString(),
        (i * 7919) % AT_ROWS,
      ];
      rows.push(keyed ? [i + 1, ...row] : row);
    }
    const relation = times(engine, keyed);
    await engine.create(
      relation.name,
      relation.columns.map((column) => [column.name, column.databaseType ?? ""]),
      rows,
    );
  }
}

/** Every row of a reading at once, as the database orders them. */
const all = async (subject: Reading): Promise<Value[][]> =>
  (await read(subject, null, 0, AT_ROWS * 2)).rows;

/**
 * Rows a database finds alike that are not the same text: a table without
 * a key whose text column compares by a collation of its own, which sets
 * case, trailing blanks, accents, or Unicode's forms aside, beside doubles
 * a person cannot tell apart (zero and minus zero; not a number, the
 * infinities, and missing, all sent as missing), and exact decimals a
 * double holds, a hundred-millionth of a millionth apart. Read in windows
 * of 1, 2, and 3 rows, sorted by each column both ways: every row the
 * database holds once, then the end; or a refusal before the first window,
 * where the engine cannot compare text by its bytes. (A decimal a double
 * does not hold stops a reading at the window that holds it:
 * `windows-decimals.test.ts` of the server.)
 */
const TIED_ROWS: [number, string | null, number | null, string | null][] = [
  [1, "A", 0, "0.1"],
  [1, "a", -0, "0.1"],
  [1, "A", 0, "0.10000000000001"],
  [1, "a", -0, "0.09999999999999"],
  [1, "a ", 0, "-0.1"],
  [1, "A ", 1.5, "0"],
  [2, "b", 1.5, "0.1"],
  [2, "B", 1.5, "0.10000000000001"],
  [2, String.fromCodePoint(0xe9), 2.5, "12345678.123456"],
  [2, `e${String.fromCodePoint(0x301)}`, 2.5, "12345678.123457"],
  [2, "E", null, null],
  [3, "c", Number.NaN, "0.09999999999999"],
  [3, "C", Number.POSITIVE_INFINITY, "-0.1"],
  [3, "c", null, "0.1"],
  [3, null, Number.NEGATIVE_INFINITY, "0"],
];

/**
 * The text columns each engine is read with: types a column declares that
 * compare loosely, and the statements that make what they name. An
 * engine whose text always compares by its bytes has only its own. Where
 * values cannot be cast to such a type as they are inserted (`copied`),
 * the table is made from one of plain text.
 */
function looseTexts(engine: Engine): { type: string; setup: string[]; copied?: true }[] {
  const nondeterministic = (name: string, level: string) =>
    `CREATE COLLATION IF NOT EXISTS ${name} (provider = icu, locale = 'und-u-ks-${level}', deterministic = false)`;
  switch (engine.id) {
    case "sqlite":
      return [
        { type: "TEXT COLLATE NOCASE", setup: [] },
        { type: "TEXT COLLATE RTRIM", setup: [] },
      ];
    case "duckdb":
      return [
        { type: "VARCHAR COLLATE NOACCENT.NOCASE", setup: [], copied: true },
        { type: "VARCHAR COLLATE NFC", setup: [], copied: true },
      ];
    case "postgres":
      return [
        {
          type: "text COLLATE novi_case",
          setup: [nondeterministic("novi_case", "level2")],
          copied: true,
        },
        {
          type: "text COLLATE novi_accent",
          setup: [nondeterministic("novi_accent", "level1")],
          copied: true,
        },
        { type: "char(4)", setup: [] },
        ...(engine.name === "postgres (server)"
          ? [{ type: "citext", setup: ["CREATE EXTENSION IF NOT EXISTS citext"] }]
          : []),
      ];
    case "mariadb":
    case "mysql":
      return [
        { type: "varchar(20) character set utf8mb4 collate utf8mb4_general_ci", setup: [] },
        { type: "char(4) character set utf8mb4 collate utf8mb4_unicode_ci", setup: [] },
      ];
    default:
      return [{ type: engine.descriptor.types.text, setup: [] }];
  }
}

/**
 * The table of tied rows with text of `type`, as its engine describes it:
 * its decimals doubles where it keeps none exactly.
 */
function tied(engine: Engine, index: number, type: string): RelationInfo {
  const types = engine.descriptor.types;
  const decimals = engine.descriptor.decimals;
  return {
    schema: schemaOf(engine.id),
    name: `tied_${index}`,
    displayName: `tied_${index}`,
    columns: [
      info("n", "integer", types.integer),
      info("t", "string", type),
      info("x", "float", types.double),
      isLacking(decimals) || decimals.inexact !== undefined
        ? info("d", "float", types.double)
        : info("d", "decimal", decimals.type(Math.min(decimals.most, 30), 15)),
    ],
  };
}

/** Rows as the page is sent them, in an order of their own: a multiset to compare. */
const asSent = (rows: readonly Value[][]): string[] =>
  rows.map((row) => JSON.stringify(row)).sort();

/** Every row, a window of `size` at a time, or the rounds' end where the reading does not end. */
async function readOn(subject: Reading, size: number, rounds: number): Promise<Value[][]> {
  const rows: Value[][] = [];
  let anchor: Place | null = null;
  let since = 0;
  for (let round = 0; round < rounds; round++) {
    const window = await read(subject, anchor, since, size);
    rows.push(...window.rows);
    if (!window.more) return rows;
    if (window.next !== null) {
      anchor = window.next;
      since = 0;
    } else since += window.rows.length;
  }
  throw new Error(`The reading did not end after ${rounds} windows: ${JSON.stringify(rows)}`);
}

forEachEngine(({ engines, descriptor, it: test }) => {
  // InfluxDB's tables hold one timestamp: its `time` is among the columns read above.
  const block = descriptor === INFLUXDB ? describe.skip : describe;
  block("windows of rows that share a time", () => {
    beforeAll(async () => {
      for (const engine of engines) await createTimes(engine);
    });

    const VIEWS = ["fine", "day", "gap"].flatMap((column) =>
      (["asc", "desc"] as const).map(
        (direction): TableView => ({
          version: TABLE_VIEW_VERSION,
          sort: [{ column, direction }],
        }),
      ),
    );

    for (const keyed of [true, false]) {
      test(`read a table ${keyed ? "with" : "without"} a key sorted by times many rows share, every row once`, async () => {
        for (const engine of engines) {
          const question = structured(questionOf(engine, times(engine, keyed)));
          const exactly = engine.dialect.time.exactTime !== null;
          for (const view of VIEWS) {
            const subject = reading(engine, question, view);
            expect(subject.order.unique).toBe(keyed);
            const every = await all(subject);
            expect(every).toHaveLength(AT_ROWS);
            for (const size of [13, 200]) {
              const label = { view: view.sort[0], size };
              const rows: Value[][] = [];
              let place: Place | null = null;
              let since = 0;
              for (let round = 0; round < AT_ROWS; round++) {
                const window = await read(subject, place, since, size);
                rows.push(...window.rows);
                // Exactly: a window skips no more than the row its place is at.
                if (exactly && place !== null)
                  expect({ label, offset: window.built.offset }).toEqual({ label, offset: 1 });
                if (!window.more) break;
                if (window.next !== null) {
                  place = window.next;
                  since = 0;
                } else since += window.rows.length;
              }
              expect({ label, rows }).toEqual({ label, rows: every });
            }
          }
        }
      });
    }
  });

  describe("windows of rows a database finds alike", () => {
    const made: { relation: RelationInfo; type: string }[] = [];
    beforeAll(async () => {
      for (const engine of engines) {
        for (const [index, { type, setup, copied }] of looseTexts(engine).entries()) {
          try {
            for (const statement of setup) await engine.raw(statement, []);
          } catch (error) {
            // A server without the extension or ICU: said, and that type left out.
            console.log(`${engine.name}: ${type} left out: ${String(error)}`);
            continue;
          }
          const relation = tied(engine, index, type);
          const columns = relation.columns.map((column): [string, string] => [
            column.name,
            column.databaseType ?? "",
          ]);
          const rows = TIED_ROWS.map(([n, t, x, d]) => [n, t, double(engine, x), d]);
          if (copied) {
            const plain = `${relation.name}_plain`;
            const text = engine.descriptor.types.text;
            await engine.create(
              plain,
              columns.map(([name, of]) => [name, name === "t" ? text : of]),
              rows,
            );
            const quote = (name: string) => engine.dialect.quoteIdentifier(name);
            const table = nativeTable(engine, relation.name);
            const list = columns.map(([name, of]) => `${quote(name)} ${of}`).join(", ");
            await engine.raw(`CREATE TABLE ${table} (${list})`, []);
            await engine.raw(
              `INSERT INTO ${table} SELECT * FROM ${nativeTable(engine, plain)}`,
              [],
            );
          } else await engine.create(relation.name, columns, rows);
          made.push({ relation, type });
        }
      }
    });

    test("pivots loose text by its bytes and compares decimal endpoints in the database", async () => {
      for (const engine of engines) {
        for (const { relation, type } of made) {
          const resolved = questionOf(engine, relation);
          const question = structured(resolved);
          const compiled = compile(resolved, engine.dialect, { ...SETTINGS, maxRows: 64 });
          const { text, params, kinds } = compiled.request;
          const rows = (await engine.raw(text, params, kinds)).map((row) =>
            row.map((v, i) => exact(v, compiled.decoding[i] ?? { baseType: "unknown" })),
          );
          const run = pivotWindows(engine, question, {
            by: [{ kind: "value", column: "n" }],
            across: { kind: "value", column: "t" },
            maxKeys: 64,
            acrossOrder: "asc",
            sort: [],
            aggregates: [{ name: "d", of: { kind: "column", column: "d", function: "only" } }],
            totals: { row: false, columns: false },
          });
          const page = { after: null, skip: 0, limit: 64 };
          const keys = (await run({ ...page, part: "across", keys: [] })).rows.map(
            (row) => row[0] ?? null,
          );
          expect(new Set(keys), type).toEqual(new Set(rows.map((row) => row[1])));
          expect(keys.length, type).toBe(new Set(keys).size);
          const counts = (await run({ part: "totals", keys })).rows;
          expect(counts, type).toEqual([[3, keys.length]]);
          const body = (await run({ ...page, part: "pivot", keys })).rows;
          const expected = [1, 2, 3].map((n) => [
            n,
            ...keys.flatMap((key) => {
              const cell = rows.filter((row) => row[0] === n && row[1] === key);
              const values = new Set(
                cell.flatMap((row) => (row[3] == null ? [] : [Number(row[3])])),
              );
              return [cell.length, values.size === 1 ? [...values][0] : null];
            }),
          ]);
          // These fixtures fit a double. Exact projections may include trailing zeros.
          expect(
            body.map((row) => row.map((value) => (value === null ? null : Number(value)))),
            type,
          ).toEqual(expected);
        }
      }
    });

    test("read rows the database finds alike, which are not the same, every row once in windows of 1, 2, and 3, or refuse before the first", async () => {
      for (const engine of engines) {
        expect(made.length).toBeGreaterThan(0);
        for (const { relation, type } of made) {
          // The database finds rows alike that are not the same text, where the type says so.
          const distinct = await engine.raw(
            `SELECT COUNT(DISTINCT ${engine.dialect.quoteIdentifier("t")}) FROM ${nativeTable(engine, relation.name)}`,
            [],
          );
          const own = new Set(TIED_ROWS.flatMap(([, t]) => (t === null ? [] : [t]))).size;
          const found = Number(distinct[0]?.[0]);
          if (type !== engine.descriptor.types.text)
            expect({ type, found }).not.toEqual({ type, found: own });
          for (const question of [
            structured(questionOf(engine, relation)),
            written(engine, relation),
          ]) {
            for (const view of sortsOf(question.columns)) {
              const label = { type, sort: view.sort[0], sql: question.resolved === null };
              const order = orderOf(engine, question, view);
              if (isViewRefusal(order)) {
                // Refused before the first window, only where text cannot be compared by its bytes.
                expect({ label, refused: order.code, bytes: engine.dialect.textBytes }).toEqual({
                  label,
                  refused: "unsortable",
                  bytes: null,
                });
                continue;
              }
              const subject: Reading = { engine, question, view, order };
              const all = asSent(await whole(subject));
              expect({ label, rows: all.length }).toEqual({ label, rows: TIED_ROWS.length });
              for (const size of question.resolved === null ? [2] : [1, 3]) {
                const rows = await readOn(subject, size, TIED_ROWS.length * 2 + 2);
                expect({ label, size, rows: asSent(rows) }).toEqual({ label, size, rows: all });
              }
            }
          }
        }
      }
    });
  });
});
