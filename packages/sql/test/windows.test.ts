import type {
  BaseType,
  ColumnDecoding,
  ColumnInfo,
  NativeQuery,
  QueryColumn,
  RelationInfo,
  Stage,
  StructuredQuery,
  TableView,
  ViewGroupValue,
  ViewWindow,
} from "@novi/core";
import { call, col, metadataFrom, pivotColumns, TABLE_VIEW_VERSION } from "@novi/core";
import {
  isViewRefusal,
  outputColumns,
  type Place,
  placeAfter,
  type ReadingOrder,
  type ResolvedQuery,
  readingOrder,
  resolve,
  VIEW_SOURCE,
  type WindowQuery,
  windowQuery,
  windowResolveOptions,
} from "@novi/query";
import { beforeAll, describe, expect, it } from "vitest";
import { compile, type NestedQuestion, type SqlParam, viewEngine } from "../src/index.ts";
import { CLICKHOUSE } from "./engines/clickhouse.ts";
import { isLacking } from "./engines/descriptor.ts";
import { DUCKDB } from "./engines/duckdb.ts";
import { DESCRIPTORS } from "./engines/index.ts";
import { INFLUXDB } from "./engines/influxdb.ts";
import { POSTGRES } from "./engines/postgres.ts";
import { SQLITE } from "./engines/sqlite.ts";
import {
  decode,
  type Engine,
  forEachDialect,
  forEachEngine,
  insertNumbers,
  type Value,
} from "./engines.ts";
import { DATASOURCE, nativeTable, schemaOf } from "./fixtures.ts";
import { limitText } from "./row-limit.ts";

/**
 * Windows of a question's rows (`windowQuery`), read a window at a time
 * from places, are the rows the same view reads at once, value for value,
 * on every engine: sorted by each column both ways, with ties in the sort
 * key, missing values, doubles stored infinite or not a number, whole
 * numbers past a double's, and times finer than the millisecond they are
 * shown to; and a table without a key, whose rows repeat in every column.
 */

const TABLE = "windowed";
const ALIKE = "alike";
const ZONES = { reportTimeZone: "UTC", sourceTimeZone: "UTC" };
const SETTINGS = { ...ZONES, weekStart: 1 as const };

/** Whole numbers past 2^53: their digits, as a result holds them. */
const BIG = ["9007199254740993", "9007199254740992", "-9007199254740993", "12", null];
const TEXT = ["b", "a", null, "B", "a", "é", "a "];
const LABEL = "a' OR 1=1 --";
const DOUBLES = [
  1.5,
  -2,
  -0,
  0,
  null,
  1.5,
  Number.NaN,
  Number.POSITIVE_INFINITY,
  Number.NEGATIVE_INFINITY,
  3,
];
const ROWS = 40;

function info(name: string, baseType: BaseType, databaseType: string, key = false): ColumnInfo {
  return {
    name,
    displayName: name,
    baseType,
    databaseType,
    semanticType: null,
    temporalStorage: null,
    primaryKey: key,
    foreignKey: null,
    visibility: "visible",
    display: null,
    fingerprint: null,
  };
}

/** The keyed table as its engine describes it. */
function windowed(engine: Engine): RelationInfo {
  const types = engine.descriptor.types;
  const fine = engine.descriptor.fineInstant;
  // `time`, the one name InfluxDB gives its nanoseconds, which no row may lack there.
  const time = info("time", "datetime", isLacking(fine) ? types.instant : fine.type);
  if (!isLacking(fine)) time.temporalStorage = fine.storage;
  return {
    schema: schemaOf(engine.id),
    name: TABLE,
    displayName: TABLE,
    columns: [
      info("id", "integer", types.integer, true),
      info("grp", "string", types.text),
      info("x", "float", types.double),
      info("big", "integer", types.bigint),
      time,
      info("seen", "datetime", types.instant),
      info("day", "date", types.date),
      info("flag", "boolean", types.boolean),
    ],
  };
}

/** The table without a key, as its engine describes it. */
function alike(engine: Engine): RelationInfo {
  const types = engine.descriptor.types;
  return {
    schema: schemaOf(engine.id),
    name: ALIKE,
    displayName: ALIKE,
    columns: [
      info("a", "string", types.text),
      info("n", "integer", types.integer),
      info("x", "float", types.double),
    ],
  };
}

/** A double as an engine is given it: missing where its tables hold none that is not finite. */
function double(engine: Engine, value: number | null): SqlParam {
  return value !== null && !Number.isFinite(value) && isLacking(engine.descriptor.nonFinite)
    ? null
    : value;
}

async function create(engine: Engine): Promise<void> {
  const fine = engine.descriptor.fineInstant;
  const rows: SqlParam[][] = [];
  for (let i = 1; i <= ROWS; i++) {
    // Three rows to a millisecond, a tenth of one apart: one shown time each.
    const micros = Math.floor(i / 3) * 1000 + (i % 3) * 100;
    const iso = new Date(Date.UTC(2026, 0, 1) + Math.floor(micros / 1000)).toISOString();
    const fraction = `${iso.slice(0, 19)}.${String(micros % 1_000_000).padStart(6, "0")}Z`;
    rows.push([
      i,
      TEXT[i % TEXT.length] ?? null,
      double(engine, DOUBLES[i % DOUBLES.length] ?? null),
      BIG[i % BIG.length] ?? null,
      isLacking(fine) ? iso : fine.value(fraction),
      i % 7 === 0 ? null : new Date(Date.UTC(2026, 1, 1 + (i % 4))).toISOString(),
      i % 5 === 0 ? null : `2026-0${1 + (i % 3)}-1${i % 4}`,
      i % 3 === 0 ? null : i % 2 === 0,
    ]);
  }
  const relation = windowed(engine);
  await engine.create(
    TABLE,
    relation.columns.map((column) => [column.name, column.databaseType ?? ""]),
    rows,
  );
  const repeated: SqlParam[][] = [];
  const add = (count: number, row: SqlParam[]) => {
    for (let i = 0; i < count; i++) repeated.push(row);
  };
  add(9, ["p", 1, 1.5]);
  add(4, [null, 2, null]);
  add(3, ["q", null, double(engine, Number.NaN)]);
  add(3, ["q", null, double(engine, Number.POSITIVE_INFINITY)]);
  add(5, ["q", null, null]);
  add(2, ["p", 1, 2.5]);
  await engine.create(
    ALIKE,
    alike(engine).columns.map((column) => [column.name, column.databaseType ?? ""]),
    repeated,
  );
}

/** A value as a result holds it: whole numbers past a double's as their digits. */
function exact(value: unknown, decoding: ColumnDecoding): Value {
  if (decoding.baseType === "integer" && decoding.time === undefined && value !== null) {
    const text = typeof value === "bigint" ? value.toString() : String(value);
    if (/^-?\d+$/.test(text)) {
      const number = Number(text);
      return Number.isSafeInteger(number) ? number : text;
    }
  }
  return decode(value, decoding, ZONES);
}

/** A question of the whole table, as the server would run it. */
function questionOf(engine: Engine, relation: RelationInfo, stage: Stage = {}): ResolvedQuery {
  const query: StructuredQuery = {
    type: "structured",
    version: 1,
    datasourceId: DATASOURCE,
    source: { type: "table", schema: schemaOf(engine.id), table: relation.name },
    stages: [stage],
  };
  const resolved = resolve(query, metadataFrom([relation]));
  expect(resolved.diagnostics).toEqual([]);
  return resolved;
}

/** A question to read a view of: its columns, and the questions its statement reads. */
interface Question {
  /** Its query, resolved; null for one written in SQL. */
  resolved: ResolvedQuery | null;
  columns: QueryColumn[];
  questions: Record<string, NestedQuestion>;
}

const structured = (
  resolved: ResolvedQuery,
  more: Record<string, NestedQuestion> = {},
): Question => ({
  resolved,
  columns: outputColumns(resolved),
  questions: { ...more, [VIEW_SOURCE]: { type: "structured", resolved } },
});

/** The table's question, and a question built on it that lists it as it is. */
function builtOn(engine: Engine, relation: RelationInfo): Question {
  const inner = questionOf(engine, relation);
  const outer = resolve(
    {
      type: "structured",
      version: 1,
      datasourceId: DATASOURCE,
      source: { type: "question", questionId: "inner" },
      stages: [{}],
    },
    metadataFrom([relation], { inner: { name: "Inner", columns: outputColumns(inner) } }),
  );
  expect(outer.diagnostics).toEqual([]);
  return structured(outer, { inner: { type: "structured", resolved: inner } });
}

/**
 * The table, as a question written in SQL lists it, its columns as its
 * engine's driver describes them: those of times the dialect cannot tell
 * the kind of from their type (text) left out, as a question built on it
 * would refuse them.
 */
function written(engine: Engine, relation: RelationInfo): Question {
  const quote = (name: string) => engine.dialect.quoteIdentifier(name);
  const typeOf = (column: ColumnInfo) => engine.descriptor.nullable(column.databaseType ?? "");
  const listed = relation.columns.filter(
    (column) =>
      column.baseType !== "datetime" ||
      engine.dialect.nativeTimes.some((each) => each.pattern.test(typeOf(column))),
  );
  const names = listed.map((column) => quote(column.name)).join(", ");
  const query: NativeQuery = {
    type: "native",
    version: 1,
    language: "sql",
    datasourceId: DATASOURCE,
    text: `SELECT ${names} FROM ${nativeTable(engine, relation.name)}`,
    tags: [],
  };
  const columns = listed.map(
    (column): QueryColumn => ({
      name: column.name,
      displayName: column.name,
      reportedName: column.name,
      baseType: column.baseType,
      kind: "raw",
      role: "dimension",
      databaseType: typeOf(column),
    }),
  );
  return {
    resolved: null,
    columns,
    questions: { [VIEW_SOURCE]: { type: "native", query, values: {}, whole: true } },
  };
}

interface Reading {
  engine: Engine;
  question: Question;
  view: TableView;
  order: ReadingOrder;
}

/** The order a view of a question is read in, or why it is not read on. */
function orderOf(engine: Engine, question: Question, view: TableView) {
  return readingOrder(
    { resolved: question.resolved, columns: question.columns, unconditioned: true },
    view,
    viewEngine(engine.dialect),
  );
}

function reading(engine: Engine, question: Question, view: TableView): Reading {
  const order = orderOf(engine, question, view);
  if (isViewRefusal(order)) throw new Error(order.message);
  return { engine, question, view, order };
}

interface Window {
  rows: Value[][];
  more: boolean;
  next: Place | null;
  /** What the window's statement read. */
  built: WindowQuery;
}

async function read(
  subject: Reading,
  place: Place | null,
  skip: number,
  limit: number,
  part: { part: "rows" | "groups"; parent: ViewGroupValue[] } = { part: "rows", parent: [] },
): Promise<Window> {
  const { engine, question } = subject;
  const columns = question.columns;
  const built = windowQuery({
    datasourceId: DATASOURCE,
    columns,
    view: subject.view,
    order: subject.order,
    window: { ...part, after: null, skip, limit },
    place,
    engine: viewEngine(engine.dialect),
  });
  if (built === null) throw new Error("The place's values are not of their types.");
  if (isViewRefusal(built)) throw new Error(built.message);
  return { ...(await runWindow(engine, question, built, limit, place, skip)) };
}

/** A window's statement run: its rows (one more than its limit, to tell whether more follow), and its place after. */
async function runWindow(
  engine: Engine,
  question: Question,
  built: WindowQuery,
  limit: number,
  place: Place | null,
  skip: number,
  extra: ReadonlySet<string> = new Set(),
): Promise<Window> {
  const columns = question.columns;
  const resolved = resolve(
    built.query,
    metadataFrom([], { [VIEW_SOURCE]: { name: "Question", columns } }),
    windowResolveOptions(),
  );
  expect(resolved.diagnostics).toEqual([]);
  const compiled = compile(resolved, engine.dialect, {
    ...SETTINGS,
    maxRows: limit + 1,
    offset: built.offset,
    questions: question.questions,
  });
  if (JSON.stringify(built.query).includes(LABEL)) {
    expect(compiled.request.text).not.toContain(LABEL);
    expect(compiled.request.params).toContain(LABEL);
    expect(compiled.request.text).toMatch(/GROUP BY/i);
    expect(compiled.request.text).toMatch(/CASE WHEN/i);
  }
  const raw = await engine.raw(
    compiled.request.text,
    compiled.request.params,
    compiled.request.kinds,
  );
  const hidden = new Set(built.hidden);
  // A place's own column is text, as the server collects it (`collect.ts` of `@novi/connectors`).
  const rows = raw.map((row) =>
    row.map((value, index) =>
      hidden.has(compiled.columns[index]?.name ?? "") && value !== null
        ? String(value)
        : exact(value, compiled.decoding[index] ?? { baseType: "unknown" }),
    ),
  );
  const more = rows.length > limit;
  const kept = rows.slice(0, limit);
  const indexOf = (name: string) => compiled.columns.findIndex((column) => column.name === name);
  const at = built.placeColumns.map(indexOf);
  const types = built.keys.map(
    (key) => compiled.columns[indexOf(key.column)]?.baseType ?? "unknown",
  );
  const next = more
    ? placeAfter(
        kept.map((row) => at.map((index) => row[index] ?? null)),
        types,
        place,
        skip,
        built.exact,
      )
    : null;
  const shown = compiled.columns.flatMap((column, index) =>
    hidden.has(column.name) || extra.has(column.name) ? [] : [index],
  );
  return { rows: kept.map((row) => shown.map((index) => row[index] ?? null)), more, next, built };
}

/** The three parts of a pivot, compiled over the same question. */
function pivotWindows(engine: Engine, question: Question, pivot: NonNullable<TableView["pivot"]>) {
  return async (window: ViewWindow, place: Place | null = null) => {
    const built = windowQuery({
      datasourceId: DATASOURCE,
      columns: question.columns,
      view: { ...NO_SORT, pivot },
      order: { keys: [], unique: true },
      window,
      place,
      engine: viewEngine(engine.dialect),
    });
    if (!built || isViewRefusal(built)) throw new Error("No pivot.");
    // These comparisons cover keys, membership and values. pivot-windows
    // also checks the reconciliation counts and cell states.
    const extra = new Set<string>([pivotColumns.records, pivotColumns.members]);
    if (window.part === "pivot") extra.add(pivotColumns.rows);
    if ("keys" in window && window.keys) {
      for (const i of window.keys.keys())
        for (const j of pivot.aggregates.keys()) extra.add(pivotColumns.several(i, j));
    }
    return runWindow(
      engine,
      question,
      built,
      window.part === "totals" ? 1 : window.limit,
      place,
      0,
      extra,
    );
  };
}

/** Every row of the reading at once. */
const whole = async (subject: Reading): Promise<Value[][]> =>
  (await read(subject, null, 0, 1000)).rows;

/**
 * Every row, a window of `size` at a time, each from the last place given,
 * or from the last before it with the rows since skipped, as the table's
 * source in the browser reads them; and the places given, by how many rows
 * came before each.
 */
async function readAll(
  subject: Reading,
  size: number,
): Promise<{ rows: Value[][]; places: [number, Place][] }> {
  const rows: Value[][] = [];
  const places: [number, Place][] = [];
  let anchor: Place | null = null;
  let since = 0;
  for (let round = 0; round < 1000; round++) {
    const window = await read(subject, anchor, since, size);
    rows.push(...window.rows);
    if (!window.more) return { rows, places };
    if (window.next !== null) {
      anchor = window.next;
      places.push([rows.length, anchor]);
      since = 0;
    } else since += window.rows.length;
  }
  throw new Error("The reading did not end.");
}

/** Every row or group of a part of the reading, a window of `size` at a time. */
async function readAllOf(
  subject: Reading,
  size: number,
  part: { part: "rows" | "groups"; parent: ViewGroupValue[] },
): Promise<Value[][]> {
  const rows: Value[][] = [];
  let anchor: Place | null = null;
  let since = 0;
  for (let round = 0; round < 1000; round++) {
    const window = await read(subject, anchor, since, size, part);
    rows.push(...window.rows);
    if (!window.more) return rows;
    if (window.next !== null) {
      anchor = window.next;
      since = 0;
    } else since += window.rows.length;
  }
  throw new Error("The reading did not end.");
}

/**
 * Holds windows read in turn, of several sizes, to the rows read at once;
 * and windows read anywhere, from the last place before them past the rows
 * between, as a jump down the table reads them.
 */
async function expectWindows(subject: Reading, sizes: readonly number[]): Promise<void> {
  const all = await whole(subject);
  const label = JSON.stringify(subject.view.sort);
  for (const size of sizes) {
    const { rows } = await readAll(subject, size);
    expect({ label, size, rows }).toEqual({ label, size, rows: all });
  }
  const { places } = await readAll(subject, 3);
  for (let start = 0; start < all.length; start += 4) {
    const before = places.filter(([at]) => at <= start).at(-1);
    const skip = start - (before?.[0] ?? 0);
    const window = await read(subject, before?.[1] ?? null, skip, 5);
    expect({ label, start, rows: window.rows }).toEqual({
      label,
      start,
      rows: all.slice(start, start + 5),
    });
  }
}

const sortsOf = (columns: readonly QueryColumn[]): TableView[] =>
  columns.flatMap((column) =>
    (["asc", "desc"] as const).map((direction) => ({
      version: TABLE_VIEW_VERSION,
      sort: [{ column: column.name, direction }],
    })),
  );

const NO_SORT: TableView = { version: TABLE_VIEW_VERSION, sort: [] };

forEachEngine(({ engines, it: test }) => {
  beforeAll(async () => {
    for (const engine of engines) await create(engine);
  });

  /** Skips the case where the engine cannot compare text by its bytes, and so reads on no table without a key. */
  const keylessOrSkip = (engine: Engine, question: Question, skip: (note: string) => void) => {
    if (engine.dialect.textBytes !== null) return;
    const order = orderOf(engine, question, sortsOf(question.columns)[0] ?? NO_SORT);
    expect(isViewRefusal(order) && order.code).toBe("unsortable");
    skip(
      `${engine.dialect.displayName} compares text by a collation and cannot by its bytes: a table without a key does not read on.`,
    );
  };

  describe("windows of a table with a key", () => {
    test("read every row once, in the order the view reads them at once, by each column both ways", async () => {
      for (const engine of engines) {
        const question = structured(questionOf(engine, windowed(engine)));
        for (const view of sortsOf(question.columns)) {
          const subject = reading(engine, question, view);
          expect(await whole(subject)).toHaveLength(ROWS);
          await expectWindows(subject, [1, 2, 7, 16]);
        }
      }
    }, 300_000);

    test("read on in the question's own order where the view has none", async () => {
      for (const engine of engines) {
        const question = structured(
          questionOf(engine, windowed(engine), {
            orderBy: [{ by: col("grp"), direction: "desc" }],
          }),
        );
        const subject = reading(engine, question, NO_SORT);
        expect(subject.order.keys).toEqual([
          { column: "grp", direction: "desc" },
          { column: "id", direction: "asc", present: true },
        ]);
        await expectWindows(subject, [3]);
      }
    });

    test("read a view of a question with its own sort and limit within its rows", async () => {
      for (const engine of engines) {
        const question = structured(
          questionOf(engine, windowed(engine), {
            orderBy: [{ by: col("id"), direction: "desc" }],
            limit: 25,
          }),
        );
        const subject = reading(engine, question, {
          version: TABLE_VIEW_VERSION,
          sort: [{ column: "time", direction: "asc" }],
        });
        const all = await whole(subject);
        expect(all.map((row) => row[0]).sort((a, b) => Number(a) - Number(b))).toEqual(
          Array.from({ length: 25 }, (_, index) => 16 + index),
        );
        await expectWindows(subject, [1, 4]);
      }
    });

    test("read a summarized question's groups on, by its groupings", async () => {
      for (const engine of engines) {
        const question = structured(
          questionOf(engine, windowed(engine), {
            breakouts: [
              { name: "grp", expr: col("grp") },
              { name: "flag", expr: col("flag") },
            ],
            aggregations: [{ name: "count", expr: call("count", []) }],
          }),
        );
        const subject = reading(engine, question, NO_SORT);
        expect(subject.order.unique).toBe(true);
        await expectWindows(subject, [1, 2]);
      }
    });
  });

  describe("windows of groups and totals", () => {
    /** The rows of the keyed table, read at once in the order of their ids. */
    const rowsOf = async (engine: Engine, question: Question) =>
      whole(
        reading(engine, question, {
          version: TABLE_VIEW_VERSION,
          sort: [{ column: "id", direction: "asc" }],
        }),
      );
    const COLUMN = { id: 0, big: 3, time: 4, day: 6, flag: 7 } as const;
    const VIEW: TableView = {
      version: TABLE_VIEW_VERSION,
      sort: [],
      groups: {
        by: [
          { kind: "value", column: "flag" },
          { kind: "value", column: "day" },
        ],
        aggregates: [
          { name: "ids", of: { kind: "column", function: "sum", column: "id" } },
          { name: "mean", of: { kind: "column", function: "avg", column: "id" } },
          { name: "largest", of: { kind: "column", function: "max", column: "big" } },
          { name: "first", of: { kind: "column", function: "min", column: "time" } },
          { name: "listed", of: { kind: "rows" } },
        ],
        sort: [{ by: { kind: "aggregate", name: "ids" }, direction: "desc" }],
      },
      totals: [
        { name: "ids", of: { kind: "column", function: "sum", column: "id" } },
        { name: "largest", of: { kind: "column", function: "max", column: "big" } },
        { name: "first", of: { kind: "column", function: "min", column: "time" } },
      ],
    };

    /** Missing last, false before true, numbers by value, text by its digits' value. */
    const compare = (a: Value, b: Value): number => {
      if (a === b) return 0;
      if (a === null) return 1;
      if (b === null) return -1;
      if (typeof a === "string" && typeof b === "string" && /^-?\d+$/.test(a) && /^-?\d+$/.test(b))
        return BigInt(a) < BigInt(b) ? -1 : 1;
      return Number(a) < Number(b) ? -1 : 1;
    };
    const largest = (values: Value[]): Value =>
      values.reduce<Value>(
        (best, value) =>
          value !== null && (best === null || compare(value, best) > 0) ? value : best,
        null,
      );
    const smallest = (values: Value[]): Value =>
      values.reduce<Value>(
        (best, value) =>
          value !== null && (best === null || compare(value, best) < 0) ? value : best,
        null,
      );

    test("pivots milliseconds before year one as the question reads them", async () => {
      for (const engine of engines) {
        const types = engine.descriptor.types;
        const time = info("stamp", "datetime", types.bigint);
        time.temporalStorage = "epoch-ms";
        const relation = {
          schema: schemaOf(engine.id),
          name: "pivot_time",
          displayName: "Times",
          columns: [
            info("id", "integer", types.integer, true),
            info("label", "string", types.text),
            time,
          ],
        };
        const ancient = -62167219200000;
        await engine.create(
          relation.name,
          [
            ["id", types.integer],
            ["label", types.text],
            ["stamp", types.bigint],
          ],
          [
            [1, "a", ancient],
            [2, "a", -1],
            [3, "a", null],
          ],
        );
        const question = structured(questionOf(engine, relation));
        const rows = await rowsOf(engine, question);
        const run = pivotWindows(engine, question, {
          by: [{ kind: "value", column: "id" }],
          across: { kind: "value", column: "label" },
          maxKeys: 1,
          acrossOrder: "asc",
          sort: [],
          totals: { row: false, columns: false },
          aggregates: [
            { name: "stamp", of: { kind: "column", column: "stamp", function: "only" } },
          ],
        });
        const answer = await run({ part: "pivot", keys: ["a"], after: null, skip: 0, limit: 3 });
        // The test driver's Date parser cannot read PostgreSQL's "1 BC".
        // Use the input millisecond as the oracle where the question has a
        // timestamp. Engines outside their timestamp range give null.
        expect(answer.rows).toEqual([
          [1, 1, rows[0]?.[2] === null ? null : ancient],
          [2, 1, -1],
          [3, 1, null],
        ]);
      }
    }, 120_000);

    test("pivots a looked-up column through the engine's exact text key", async () => {
      for (const engine of engines) {
        const relation = windowed(engine);
        const rows = await rowsOf(engine, structured(questionOf(engine, relation)));
        const d = engine.descriptor;
        const labels = ["a", "A", "a ", "b", "B", "é"];
        const lookup = {
          name: "pivot_labels",
          schema: relation.schema,
          displayName: "Labels",
          columns: [
            info("code", "string", d.types.text, true),
            info("label", "integer", d.types.integer),
          ],
        };
        await engine.create(
          lookup.name,
          [
            ["code", d.keys.folded ?? d.types.text],
            ["label", d.types.integer],
          ],
          labels.map((label, i) => [label, i]),
        );
        const field = relation.columns.find((column) => column.name === "grp");
        if (!field) throw new Error("Missing group.");
        field.foreignKey = { schema: lookup.schema, table: lookup.name, column: "code" };
        const resolved = resolve(
          {
            type: "structured",
            version: 1,
            datasourceId: DATASOURCE,
            source: { type: "table", schema: relation.schema, table: relation.name },
            stages: [{ fields: [col("label", { via: ["grp"] }), col("flag")] }],
          },
          { ...metadataFrom([relation, lookup]), keyTypes: engine.dialect.keyTypes },
        );
        if (
          d.keys.none ||
          d.keys.refused?.includes("string") ||
          d.keys.refused?.includes(d.types.text)
        ) {
          expect(resolved.diagnostics[0]?.message).toMatch(/cannot be matched exactly/);
          continue;
        }
        expect(resolved.diagnostics).toEqual([]);
        const question = structured(resolved);
        const column = question.columns[0]?.name;
        if (!column) throw new Error("Missing label.");
        const run = pivotWindows(engine, question, {
          by: [{ kind: "value", column }],
          across: { kind: "value", column: "flag" },
          maxKeys: 3,
          acrossOrder: "asc",
          sort: [],
          aggregates: [{ name: "amount", of: { kind: "rows" } }],
          totals: { row: true, columns: true },
        });
        const flags = [false, true, null];
        const read = await run({ part: "pivot", keys: flags, limit: 10, after: null, skip: 0 });
        const expected = [...labels, null].flatMap((label, i) => {
          const group = rows.filter((row) => row[1] === label);
          return group.length
            ? [
                [
                  label === null ? null : i,
                  ...flags.flatMap((flag) => {
                    const count = group.filter((row) => row[7] === flag).length;
                    return [count, count];
                  }),
                  group.length,
                ],
              ]
            : [];
        });
        expect(read.rows).toEqual(expected);
      }
    }, 120_000);

    test("pivots the whole answer, with a missing key in both directions, exact single values and bound labels", async () => {
      for (const engine of engines) {
        const question = structured(questionOf(engine, windowed(engine)));
        const rows = await rowsOf(engine, question);
        const keys = ["B", "a", "a ", "b", "é", null];
        const pivot: NonNullable<TableView["pivot"]> = {
          by: [{ kind: "value", column: "flag" }],
          across: { kind: "value", column: "grp" },
          maxKeys: 6,
          acrossOrder: "asc",
          sort: [],
          totals: { row: false, columns: false },
          aggregates: [
            { name: "amount", of: { kind: "column", column: "x", function: "sum" } },
            { name: "number", of: { kind: "column", column: "big", function: "only" } },
            { name: "when", of: { kind: "column", column: "time", function: "only" } },
          ],
        };
        const run = pivotWindows(engine, question, pivot);
        const page = { after: null, skip: 0, limit: 6 };
        expect((await run({ ...page, part: "across", keys: [] })).rows).toEqual(
          keys.map((key) => [key]),
        );
        const sum = (members: Value[][]) => {
          const values = members.flatMap((row) => (typeof row[2] === "number" ? [row[2]] : []));
          return values.length ? values.reduce((total, n) => total + n, 0) : null;
        };
        const only = (members: Value[][], at: number) => {
          const values = new Set(members.flatMap((row) => (row[at] == null ? [] : [row[at]])));
          return values.size === 1 ? [...values][0] : null;
        };
        const list = { ...page, part: "pivot" as const, keys, limit: 2 };
        const expected = [false, true, null].map((flag) => [
          flag,
          ...keys.flatMap((key) => {
            const members = rows.filter((row) => row[7] === flag && row[1] === key);
            return [members.length, sum(members), only(members, 3), only(members, 4)];
          }),
        ]);
        expect((await run({ ...list, keys: [LABEL], limit: 4 })).rows).toEqual(
          [false, true, null].map((flag) => [flag, 0, null, null, null]),
        );
        const page1 = await run(list);
        expect(page1.next).not.toBeNull();
        expect([...page1.rows, ...(await run(list, page1.next)).rows]).toEqual(expected);
        pivot.aggregates = pivot.aggregates.slice(0, 1);
        pivot.totals = { row: true, columns: true };
        const kept = keys.slice(0, 2);
        pivot.maxKeys = 2;
        // The records under each heading, those without an amount too, then its sum.
        const under = kept.flatMap((key) => {
          const members = rows.filter((row) => row[1] === key);
          return [members.length, sum(members)];
        });
        expect((await run({ part: "totals", keys: kept })).rows).toEqual([
          [3, 6, ...under, sum(rows)],
        ]);
        pivot.sort = [{ by: { kind: "cell", name: "amount", across: "a" }, direction: "desc" }];
        const sorted = [false, true, null]
          .map((flag) => {
            const group = rows.filter((row) => row[7] === flag);
            return [
              flag,
              ...kept.flatMap((key) => {
                const cell = group.filter((row) => row[1] === key);
                return [cell.length, sum(cell)];
              }),
              sum(group),
            ];
          })
          .sort((a, b) => compare(b[4] ?? null, a[4] ?? null));
        expect((await run({ ...list, keys: kept, limit: 4 })).rows).toEqual(sorted);

        // Group on the values the answer shows, including both signs of
        // zero, non-finite values shown as missing and submillisecond times.
        pivot.maxKeys = 64;
        pivot.sort = [];
        pivot.across = { kind: "value", column: "flag" };
        pivot.aggregates = [{ name: "n", of: { kind: "rows" } }];
        const flags = [false, true, null];
        for (const [column, index] of [
          ["x", 2],
          ["big", 3],
          ["time", 4],
          ["day", 6],
        ] as const) {
          pivot.by = [{ kind: "value", column }];
          const distinct = [...new Set(rows.map((row) => row[index] ?? null))];
          const body = await run({ ...list, keys: flags, limit: 64 });
          expect(body.rows.length, column).toBe(distinct.length);
          for (const key of distinct) {
            const matching = rows.filter((row) => row[index] === key);
            expect(body.rows.find((r) => r[0] === key)?.slice(1), column).toEqual([
              ...flags.flatMap((flag) => {
                const n = matching.filter((row) => row[7] === flag).length;
                return [n, n];
              }),
              matching.length,
            ]);
          }
          expect((await run({ part: "totals", keys: flags })).rows[0]?.slice(0, 2), column).toEqual(
            [distinct.length, flags.length],
          );
        }
      }
    }, 120_000);

    /** A level's groups as the rows say: value, rows, subgroups (above the last level), and the aggregates. */
    function expected(rows: Value[][], at: number, under: number | undefined): Value[][] {
      const groups = new Map<Value, Value[][]>();
      for (const row of rows) {
        const key = row[at] ?? null;
        groups.set(key, [...(groups.get(key) ?? []), row]);
      }
      const listed = [...groups.entries()].map(([value, members]) => {
        const ids = members.map((row) => Number(row[COLUMN.id]));
        const sum = ids.reduce((total, id) => total + id, 0);
        const children =
          under === undefined ? [] : [new Set(members.map((row) => row[under] ?? null)).size];
        return [
          value,
          members.length,
          ...children,
          sum,
          sum / ids.length,
          largest(members.map((row) => row[COLUMN.big] ?? null)),
          smallest(members.map((row) => row[COLUMN.time] ?? null)),
          members.length,
        ];
      });
      return listed.sort(
        (a, b) =>
          compare(
            b[2 + (under === undefined ? 0 : 1)] ?? null,
            a[2 + (under === undefined ? 0 : 1)] ?? null,
          ) || compare(a[0] ?? null, b[0] ?? null),
      );
    }

    test("read a level of groups in windows, as the rows say, under each group above it", async () => {
      for (const engine of engines) {
        const question = structured(questionOf(engine, windowed(engine)));
        const rows = await rowsOf(engine, question);
        const subject = reading(engine, question, VIEW);
        const top = { part: "groups" as const, parent: [] };
        const level = (await read(subject, null, 0, 1000, top)).rows;
        expect(level).toEqual(expected(rows, COLUMN.flag, COLUMN.day));
        for (const size of [1, 2]) {
          const read1 = await readAllOf(subject, size, top);
          expect({ size, rows: read1 }).toEqual({ size, rows: level });
        }
        for (const flag of [true, false, null]) {
          const under = { part: "groups" as const, parent: [flag] };
          const members = rows.filter((row) => row[COLUMN.flag] === flag);
          const days = (await read(subject, null, 0, 1000, under)).rows;
          expect({ flag, days }).toEqual({ flag, days: expected(members, COLUMN.day, undefined) });
          expect({ flag, days: await readAllOf(subject, 2, under) }).toEqual({ flag, days });
          // The rows of one group, in windows.
          const day = days[0]?.[0] ?? null;
          const inGroup = { part: "rows" as const, parent: [flag, day] };
          const listed = (await read(subject, null, 0, 1000, inGroup)).rows;
          expect(listed.map((row) => row[COLUMN.id])).toEqual(
            members.filter((row) => row[COLUMN.day] === day).map((row) => row[COLUMN.id]),
          );
          expect(await readAllOf(subject, 1, inGroup)).toEqual(listed);
        }
      }
    }, 120_000);

    test("total every row", async () => {
      for (const engine of engines) {
        const question = structured(questionOf(engine, windowed(engine)));
        const rows = await rowsOf(engine, question);
        const built = windowQuery({
          datasourceId: DATASOURCE,
          columns: question.columns,
          view: VIEW,
          order: { keys: [], unique: true },
          window: { part: "totals" },
          place: null,
          engine: { textBytes: "own", exactTimes: false },
        });
        if (built === null || isViewRefusal(built)) throw new Error("No totals.");
        const totals = await runWindow(engine, question, built, 1, null, 0);
        expect(totals.rows).toEqual([
          [
            rows.length,
            rows.reduce((total, row) => total + Number(row[COLUMN.id]), 0),
            largest(rows.map((row) => row[COLUMN.big] ?? null)),
            smallest(rows.map((row) => row[COLUMN.time] ?? null)),
          ],
        ]);
      }
    });
  });

  describe("windows of a table without a key", () => {
    test("read rows that repeat in every column across a window's edge, once each", async ({
      skip,
    }) => {
      for (const engine of engines) {
        const question = structured(questionOf(engine, alike(engine)));
        keylessOrSkip(engine, question, skip);
        for (const view of sortsOf(question.columns)) {
          const subject = reading(engine, question, view);
          expect(subject.order.unique).toBe(false);
          expect(await whole(subject)).toHaveLength(26);
          await expectWindows(subject, [1, 2, 4, 5, 10]);
        }
      }
    }, 120_000);

    test("read a question built on a question, which has no key", async ({ skip }) => {
      for (const engine of engines) {
        const question = builtOn(engine, windowed(engine));
        keylessOrSkip(engine, question, skip);
        for (const view of sortsOf(question.columns).filter((_, index) => index % 3 === 0)) {
          const subject = reading(engine, question, view);
          expect(subject.order.unique).toBe(false);
          await expectWindows(subject, [3]);
        }
      }
    }, 120_000);

    test("read a question written in SQL", async ({ skip }) => {
      for (const engine of engines) {
        const question = written(engine, windowed(engine));
        keylessOrSkip(engine, question, skip);
        for (const view of sortsOf(question.columns).filter((_, index) => index % 3 === 1)) {
          const subject = reading(engine, question, view);
          await expectWindows(subject, [3]);
        }
      }
    }, 120_000);
  });
});

/**
 * Places at times: a table sorted by a time that many rows share, by times
 * a microsecond apart within one millisecond, by a time column holding
 * days, or by one with missing times, read a window at a time, with a key
 * and without one, both ways: every row once, in the order the database
 * reads them at once. On an engine that gives a time back exactly
 * (`TimeDialect.exactTime`) each window skips at most the row its place is
 * at; on one that does not, a place stops at the time and counts.
 */
const AT_KEYED = "at_keyed";
const AT_ALIKE = "at_alike";
const AT_ROWS = 1_200;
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
      info("day", "datetime", types.instant),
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
        // A microsecond apart: a thousand rows to each millisecond shown.
        isLacking(fine)
          ? new Date(MIDNIGHT + Math.floor(i / 1000)).toISOString()
          : fine.value(micros(i)),
        // Days, each the midnight of one of five.
        new Date(MIDNIGHT + (i % 5) * 86_400_000).toISOString(),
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

forEachEngine(
  ({ engines, it: test }) => {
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
            for (const size of [13, 250]) {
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
      }, 600_000);
    }
  },
  { of: DESCRIPTORS.filter((descriptor) => descriptor !== INFLUXDB) },
);

/** A million rows at one instant, read on by it. */
const ONE_INSTANT = "one_instant";
const ONE_INSTANT_ALIKE = "one_instant_alike";
const MILLION = 1_000_000;

/**
 * The table of a million rows at one instant: in SQLite, a whole number of
 * milliseconds, which it compares as stored, rather than text it reads
 * through a function of Novi's for each row.
 */
function oneInstant(engine: Engine, keyed: boolean): RelationInfo {
  const types = engine.descriptor.types;
  const sqlite = engine.descriptor === SQLITE;
  const at = info("at", "datetime", sqlite ? types.integer : types.instant);
  if (sqlite) at.temporalStorage = "epoch-ms";
  return {
    schema: schemaOf(engine.id),
    name: keyed ? ONE_INSTANT : ONE_INSTANT_ALIKE,
    displayName: keyed ? ONE_INSTANT : ONE_INSTANT_ALIKE,
    columns: [
      ...(keyed ? [info("id", "integer", types.integer, true)] : []),
      at,
      info("v", "integer", types.integer),
    ],
  };
}

forEachEngine(
  ({ engines, it: test }) => {
    beforeAll(async () => {
      for (const engine of engines) {
        const instant =
          engine.descriptor === SQLITE
            ? String(MIDNIGHT)
            : engine.descriptor.times.instant(String(MIDNIGHT / 1000));
        for (const keyed of [true, false]) {
          const relation = oneInstant(engine, keyed);
          await engine.create(
            relation.name,
            relation.columns.map((column) => [column.name, column.databaseType ?? ""]),
            [],
          );
          await insertNumbers(
            engine,
            relation.name,
            { from: 1, to: MILLION },
            (n) => (keyed ? [n, instant, `${n} * 7`] : [instant, `${n} * 7`]),
            () => [],
          );
        }
      }
    }, 600_000);

    for (const keyed of [true, false]) {
      test(`read a million rows at one instant ${keyed ? "with" : "without"} a key, every row once, each window from the place before`, async () => {
        for (const engine of engines) {
          const question = structured(questionOf(engine, oneInstant(engine, keyed)));
          const passes: [TableView["sort"][number]["direction"], number][] = keyed
            ? [
                ["asc", 10_000],
                ["desc", 7_777],
              ]
            : [["asc", 9_999]];
          for (const [direction, size] of passes) {
            const subject = reading(engine, question, {
              version: TABLE_VIEW_VERSION,
              sort: [{ column: "at", direction }],
            });
            const costs: number[] = [];
            let count = 0;
            let expected = 7;
            let place: Place | null = null;
            for (let round = 0; round <= MILLION / size + 1; round++) {
              const started = performance.now();
              const window = await read(subject, place, 0, size);
              costs.push(performance.now() - started);
              if (place !== null) expect(window.built.offset).toBe(1);
              const vAt = keyed ? 2 : 1;
              for (const row of window.rows) {
                // In the database's order: by the instant, all one, then the key or `v`, both rising.
                if (row[vAt] !== expected)
                  expect({ count, v: row[vAt] }).toEqual({ count, v: expected });
                expected += 7;
                count++;
              }
              if (!window.more) break;
              expect(window.next).not.toBeNull();
              place = window.next;
            }
            expect(count).toBe(MILLION);
            const sorted = [...costs].sort((a, b) => a - b);
            const ms = (value: number | undefined) => Math.round(value ?? 0);
            console.log(
              `${engine.name}, ${keyed ? "key" : "no key"}, ${direction}, windows of ${size}: ${costs.length} windows, first ${ms(costs[0])} ms, median ${ms(sorted[Math.floor(sorted.length / 2)])} ms, last ${ms(costs.at(-1))} ms, slowest ${ms(sorted.at(-1))} ms, all ${ms(costs.reduce((total, each) => total + each, 0))} ms`,
            );
          }
        }
      }, 1_800_000);
    }
  },
  { of: [POSTGRES, CLICKHOUSE, DUCKDB, SQLITE] },
);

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
    case "example":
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

forEachEngine(({ engines, it: test }) => {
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
          await engine.raw(`INSERT INTO ${table} SELECT * FROM ${nativeTable(engine, plain)}`, []);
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
            const values = new Set(cell.flatMap((row) => (row[3] == null ? [] : [Number(row[3])])));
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
  }, 120_000);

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
            for (const size of [1, 2, 3]) {
              const rows = await readOn(subject, size, TIED_ROWS.length * 2 + 2);
              expect({ label, size, rows: asSent(rows) }).toEqual({ label, size, rows: all });
            }
          }
        }
      }
    }
  }, 300_000);
});

forEachDialect(({ dialect }) => {
  it("skips a window's rows after its limit, after its order", () => {
    const relation: RelationInfo = {
      schema: null,
      name: "t",
      displayName: "t",
      columns: [info("id", "integer", "integer", true), info("x", "float", "double")],
    };
    const question = resolve(
      {
        type: "structured",
        version: 1,
        datasourceId: DATASOURCE,
        source: { type: "table", schema: null, table: "t" },
        stages: [{}],
      },
      metadataFrom([relation]),
    );
    const columns = outputColumns(question);
    const order: ReadingOrder = {
      keys: [
        { column: "x", direction: "desc" },
        { column: "id", direction: "asc", present: true },
      ],
      unique: true,
    };
    const built = windowQuery({
      datasourceId: DATASOURCE,
      columns,
      view: { version: TABLE_VIEW_VERSION, sort: [{ column: "x", direction: "desc" }] },
      order,
      window: { part: "rows", parent: [], after: null, skip: 3, limit: 50 },
      place: { values: [1.5, 7], types: ["float", "integer"], equal: 1 },
      engine: { textBytes: "own", exactTimes: false },
    });
    if (built === null || isViewRefusal(built)) throw new Error("No window.");
    expect(built.offset).toBe(4);
    const resolved = resolve(
      built.query,
      metadataFrom([relation], { [VIEW_SOURCE]: { name: "Q", columns } }),
    );
    expect(resolved.diagnostics).toEqual([]);
    const compiled = compile(resolved, dialect, {
      ...SETTINGS,
      maxRows: 51,
      offset: built.offset,
      questions: { [VIEW_SOURCE]: { type: "structured", resolved: question } },
    });
    const text = compiled.request.text;
    const { tail } = limitText(dialect, 51, { skip: 4, ordered: true });
    expect(text.trimEnd().endsWith(tail), text).toBe(true);
    // The place's values are bound, never written.
    expect(text).not.toMatch(/1\.5/);
    // Some drivers are given a double as its text.
    const bound = compiled.request.params.map(String);
    expect(bound).toContain("1.5");
    expect(bound).toContain("7");
  });
});
