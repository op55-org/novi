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
import { metadataFrom, pivotColumns, TABLE_VIEW_VERSION } from "@novi/core";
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
import { expect } from "vitest";
import { compile, type NestedQuestion, type SqlParam, viewEngine } from "../src/index.ts";
import { isLacking } from "./engines/descriptor.ts";
import { decode, type Engine, type Value } from "./engines.ts";
import { DATASOURCE, nativeTable, schemaOf } from "./fixtures.ts";

/**
 * Tables, and questions of them read a window at a time (`windowQuery`), for
 * the tests of windows (`windows.test.ts`, `windows-ties.test.ts`).
 */

export const TABLE = "windowed";
export const ALIKE = "alike";
export const ZONES = { reportTimeZone: "UTC", sourceTimeZone: "UTC" };
export const SETTINGS = { ...ZONES, weekStart: 1 as const };

/** Whole numbers past 2^53: their digits, as a result holds them. */
export const BIG = ["9007199254740993", "9007199254740992", "-9007199254740993", "12", null];
export const TEXT = ["b", "a", null, "B", "a", "é", "a "];
export const LABEL = "a' OR 1=1 --";
export const DOUBLES = [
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
export const ROWS = 24;

export function info(
  name: string,
  baseType: BaseType,
  databaseType: string,
  key = false,
): ColumnInfo {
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
export function windowed(engine: Engine): RelationInfo {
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
export function alike(engine: Engine): RelationInfo {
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
export function double(engine: Engine, value: number | null): SqlParam {
  return value !== null && !Number.isFinite(value) && isLacking(engine.descriptor.nonFinite)
    ? null
    : value;
}

export async function create(engine: Engine): Promise<void> {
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
export function exact(value: unknown, decoding: ColumnDecoding): Value {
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
export function questionOf(
  engine: Engine,
  relation: RelationInfo,
  stage: Stage = {},
): ResolvedQuery {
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
export interface Question {
  /** Its query, resolved; null for one written in SQL. */
  resolved: ResolvedQuery | null;
  columns: QueryColumn[];
  questions: Record<string, NestedQuestion>;
}

export const structured = (
  resolved: ResolvedQuery,
  more: Record<string, NestedQuestion> = {},
): Question => ({
  resolved,
  columns: outputColumns(resolved),
  questions: { ...more, [VIEW_SOURCE]: { type: "structured", resolved } },
});

/** The table's question, and a question built on it that lists it as it is. */
export function builtOn(engine: Engine, relation: RelationInfo): Question {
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
export function written(engine: Engine, relation: RelationInfo): Question {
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

export interface Reading {
  engine: Engine;
  question: Question;
  view: TableView;
  order: ReadingOrder;
}

/** The order a view of a question is read in, or why it is not read on. */
export function orderOf(engine: Engine, question: Question, view: TableView) {
  return readingOrder(
    { resolved: question.resolved, columns: question.columns, unconditioned: true },
    view,
    viewEngine(engine.dialect),
  );
}

export function reading(engine: Engine, question: Question, view: TableView): Reading {
  const order = orderOf(engine, question, view);
  if (isViewRefusal(order)) throw new Error(order.message);
  return { engine, question, view, order };
}

export interface Window {
  rows: Value[][];
  /** The columns of its rows. */
  names: string[];
  more: boolean;
  next: Place | null;
  /** What the window's statement read. */
  built: WindowQuery;
}

export async function read(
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
export async function runWindow(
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
  return {
    rows: kept.map((row) => shown.map((index) => row[index] ?? null)),
    names: shown.map((index) => compiled.columns[index]?.name ?? ""),
    more,
    next,
    built,
  };
}

/** The parts of a pivot, compiled over the same question: `whole`, with what its reader checks them by. */
export function pivotWindows(
  engine: Engine,
  question: Question,
  pivot: NonNullable<TableView["pivot"]>,
  whole = false,
) {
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
    const { records, members, rows, shown, within } = pivotColumns;
    const extra = new Set<string>(whole ? [] : [records, members, shown, within]);
    if (!whole && window.part !== "totals") extra.add(rows);
    if ("keys" in window) {
      for (const i of window.keys.keys())
        for (const j of pivot.aggregates.keys()) extra.add(pivotColumns.several(i, j));
    }
    return runWindow(
      engine,
      question,
      built,
      window.part === "totals" ? 1 : window.part === "cells" ? window.rows.length : window.limit,
      place,
      0,
      extra,
    );
  };
}

/** Every row of the reading at once. */
export const whole = async (subject: Reading): Promise<Value[][]> =>
  (await read(subject, null, 0, 1000)).rows;

/**
 * Every row, a window of `size` at a time, each from the last place given,
 * or from the last before it with the rows since skipped, as the table's
 * source in the browser reads them; and the places given, by how many rows
 * came before each.
 */
export async function readAll(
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
export async function readAllOf(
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
 * Holds windows read in turn, of each of `sizes`, to the rows read at once;
 * and windows read anywhere, from the last place the last size gave before
 * them past the rows between, as a jump down the table reads them. In
 * windows of one row the reading goes on from every row there is.
 */
export async function expectWindows(subject: Reading, sizes: readonly number[]): Promise<void> {
  const all = await whole(subject);
  const label = JSON.stringify(subject.view.sort);
  let places: [number, Place][] = [];
  for (const size of sizes) {
    const read = await readAll(subject, size);
    expect({ label, size, rows: read.rows }).toEqual({ label, size, rows: all });
    places = read.places;
  }
  for (let start = 4; start < all.length; start += 5) {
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

export const sortsOf = (columns: readonly QueryColumn[]): TableView[] =>
  columns.flatMap((column) =>
    (["asc", "desc"] as const).map((direction) => ({
      version: TABLE_VIEW_VERSION,
      sort: [{ column: column.name, direction }],
    })),
  );

export const NO_SORT: TableView = { version: TABLE_VIEW_VERSION, sort: [] };
