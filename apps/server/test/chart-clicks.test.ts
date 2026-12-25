import { DatabaseSync } from "node:sqlite";
import {
  type BaseType,
  type ClickedValue,
  type ColumnInfo,
  call,
  col,
  type Expr,
  lit,
  metadataFrom,
  type NamedExpr,
  type ResultSet,
  SQLITE_FUNCTIONS,
  type StructuredQuery,
  valueAt,
  viewGroups,
} from "@novi/core";
import { drills, resolve } from "@novi/query";
import { compile, sqlite } from "@novi/sql";
import {
  builtinVisualizations,
  type ChartDrawing,
  clickedValues,
  createVisualizationRegistry,
  type Drawing,
  drawVisualization,
  gridGroupClick,
  gridModelOptions,
  isEmptyKey,
  resultStats,
  type StoredSettings,
  toHercegTable,
  type VizContext,
} from "@novi/viz";
import { makeResult } from "@novi/viz/fixtures";
import { type ItemTarget, referenceOf, renderToSVG } from "herceg";
import { createGridModel } from "herceg/grid";
import { describe, expect, it } from "vitest";

/**
 * Clicks, followed to the rows they select. Every item a chart draws is
 * clicked as the page reads a click (`clickedValues`), the click is given
 * to the query library's drills, the drill to the compiler, and its SQL is
 * run on SQLite over the source table: the rows it selects must be
 * exactly those the item stands for.
 *
 * What an item stands for is this suite's own reading. An item of rows
 * of a mark's table stands for the result's rows holding the same values
 * of every column of the result the table holds, or a tree's group and a
 * density's cell for the rows the mark says it gathered (`members`, which
 * the visualizations' own suite holds to the result); a dial and a tile
 * for the row they show (the first, or the one the tile names). A
 * result's row of a summary stands for the source rows whose groupings,
 * worked out here from the source's values, are its own; a row of a
 * question of rows is its source row. The rows a click selects are those
 * of the drill that shows them ("See these …"). A number that counts the
 * rows where something holds ("sum where") stands for those of them alone.
 */

const SOURCE = { schema: null, table: "facts" } as const;

interface SourceRow {
  id: number;
  name: string | null;
  other: string | null;
  region: string | null;
  latitude: number;
  longitude: number;
  amount: number;
  value: number;
  at: string;
  /** The day of `at`, a date of its own. */
  day: string;
}

/**
 * The hard rows: groups of one row and of several, a missing name and a
 * missing other, a group whose amounts add up to zero (London's Retail, a
 * stacked segment of none) and one below zero, two series meeting (Oslo's
 * Retail and Corporate), a place of two regions, and days in three months.
 */
const ROWS: SourceRow[] = (
  [
    {
      id: 1,
      name: "London",
      other: "x",
      region: "Retail",
      latitude: 51.5,
      longitude: -0.1,
      amount: 0,
      value: 1,
      at: "2026-01-01T09:00:00Z",
    },
    {
      id: 2,
      name: "London",
      other: "x",
      region: "Corporate",
      latitude: 51.5,
      longitude: -0.1,
      amount: 5,
      value: 2,
      at: "2026-01-01T18:00:00Z",
    },
    {
      id: 3,
      name: "London",
      other: "y",
      region: "Corporate",
      latitude: 51.5,
      longitude: -0.1,
      amount: 3,
      value: 3,
      at: "2026-01-02T09:00:00Z",
    },
    {
      id: 4,
      name: "Paris",
      other: "y",
      region: "Retail",
      latitude: 48.9,
      longitude: 2.35,
      amount: -2,
      value: 4,
      at: "2026-01-03T09:00:00Z",
    },
    {
      id: 5,
      name: "Paris",
      other: "z",
      region: "Corporate",
      latitude: 48.9,
      longitude: 2.35,
      amount: 7,
      value: 5,
      at: "2026-02-01T09:00:00Z",
    },
    {
      id: 6,
      name: null,
      other: "z",
      region: "Retail",
      latitude: 40,
      longitude: 3,
      amount: 4,
      value: 6,
      at: "2026-02-02T09:00:00Z",
    },
    {
      id: 7,
      name: "Oslo",
      other: "x",
      region: "Corporate",
      latitude: 59.9,
      longitude: 10.7,
      amount: 7,
      value: 7,
      at: "2026-03-01T09:00:00Z",
    },
    {
      id: 8,
      name: "Oslo",
      other: null,
      region: "Retail",
      latitude: 59.9,
      longitude: 10.7,
      amount: 7,
      value: 8,
      at: "2026-03-01T12:00:00Z",
    },
  ] satisfies Omit<SourceRow, "day">[]
).map((row) => ({ ...row, day: row.at.slice(0, 10) }));

const COLUMNS: [keyof SourceRow, BaseType, Partial<ColumnInfo>?][] = [
  ["id", "integer", { semanticType: "key", primaryKey: true }],
  ["name", "string"],
  ["other", "string"],
  ["region", "string"],
  ["latitude", "float", { semanticType: "latitude" }],
  ["longitude", "float", { semanticType: "longitude" }],
  ["amount", "float"],
  ["value", "float"],
  ["at", "datetime"],
  ["day", "date"],
];

const metadata = metadataFrom([
  {
    schema: null,
    name: "facts",
    displayName: "Facts",
    columns: COLUMNS.map(([name, baseType, extra]) => ({
      name,
      displayName: name.replace(/^./, (first) => first.toUpperCase()),
      baseType,
      databaseType: null,
      semanticType: null,
      temporalStorage: baseType === "datetime" ? "instant" : null,
      primaryKey: false,
      foreignKey: null,
      visibility: "visible",
      display: null,
      fingerprint: null,
      ...extra,
    })),
  },
]);

/** The source, in SQLite with Novi's functions, as the server's SQLite engine runs it. */
function database(): DatabaseSync {
  const db = new DatabaseSync(":memory:");
  const own = { deterministic: true, directOnly: true, useBigIntArguments: true };
  for (const [name, fn] of Object.entries(SQLITE_FUNCTIONS.scalar)) {
    db.function(name, own, fn as never);
  }
  for (const [name, aggregate] of Object.entries(SQLITE_FUNCTIONS.aggregate)) {
    db.aggregate(name, { ...own, ...aggregate } as never);
  }
  db.exec(
    "CREATE TABLE facts (id INTEGER, name TEXT, other TEXT, region TEXT, latitude REAL, longitude REAL, amount REAL, value REAL, at TEXT, day TEXT)",
  );
  const insert = db.prepare("INSERT INTO facts VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)");
  for (const row of ROWS) {
    insert.run(
      row.id,
      row.name,
      row.other,
      row.region,
      row.latitude,
      row.longitude,
      row.amount,
      row.value,
      row.at,
      row.day,
    );
  }
  return db;
}

const db = database();
const OPTIONS = { reportTimeZone: "UTC", weekStart: 1, maxRows: 10_000 } as const;

/** A question of the source table. */
function question(stage: StructuredQuery["stages"][number]): StructuredQuery {
  return {
    type: "structured",
    version: 1,
    datasourceId: "0193a000-0000-7000-8000-000000000001",
    source: { type: "table", ...SOURCE },
    stages: [stage],
  } as StructuredQuery;
}

const sum = (name: string): NamedExpr => ({ name, expr: call("sum", [col(name)]) });
const by = (name: string): NamedExpr => ({ name, expr: col(name) });
const month = (name: string): NamedExpr => ({
  name,
  expr: call("time-bucket", [col(name)], { unit: "month" }),
});

/** Runs a question: its columns and rows, times as instants. */
function run(query: StructuredQuery): { result: ResultSet } {
  const resolved = resolve(query, metadata);
  const compiled = compile(resolved, sqlite, OPTIONS);
  const statement = db.prepare(compiled.request.text);
  statement.setReturnArrays(true);
  const rows = statement.all(...(compiled.request.params as never[])) as unknown as unknown[][];
  const values = rows.map((row) =>
    row.map((value, index) => {
      const column = compiled.columns[index];
      if (typeof value === "bigint") return Number(value);
      const time = column?.baseType === "datetime" || column?.baseType === "date";
      if (time && typeof value === "string") return Date.parse(value);
      return value as string | number | null;
    }),
  );
  return { result: makeResult(compiled.columns, values) };
}

/** The ids of the source rows a drill's question selects. */
function selected(query: StructuredQuery): number[] {
  const resolved = resolve(query, metadata);
  const compiled = compile(resolved, sqlite, OPTIONS);
  const statement = db.prepare(compiled.request.text);
  statement.setReturnArrays(true);
  const rows = statement.all(...(compiled.request.params as never[])) as unknown as unknown[][];
  const at = compiled.columns.findIndex((column) => column.name === "id");
  if (at < 0) throw new Error("the drill's question shows no id");
  return rows.map((row) => Number(row[at])).sort((a, b) => a - b);
}

const HOUR = 3_600_000;

/** A grouping's value of a source row, worked out here: a column, a month, a day, or an hour, a bin. */
function groupingOf(expr: Expr, row: SourceRow): string | number | null {
  if (expr.type === "column" && expr.name === "day") return Date.parse(row.day);
  if (expr.type === "column") return row[expr.name as keyof SourceRow] ?? null;
  if (expr.type === "call" && expr.fn === "time-bucket") {
    const [of] = expr.args;
    if (of?.type !== "column") throw new Error("a bucket of no column");
    const time = new Date(String(row[of.name as keyof SourceRow]));
    const unit = (expr.options as { unit?: string } | undefined)?.unit;
    if (unit === "month") return Date.UTC(time.getUTCFullYear(), time.getUTCMonth(), 1);
    if (unit === "day") {
      return Date.UTC(time.getUTCFullYear(), time.getUTCMonth(), time.getUTCDate());
    }
    if (unit === "hour") return Math.floor(time.getTime() / HOUR) * HOUR;
  }
  if (expr.type === "call" && expr.fn === "bin") {
    const [of] = expr.args;
    if (of?.type !== "column") throw new Error("a bin of no column");
    const { width, origin } = expr.options as { width: number; origin: number };
    const value = Number(row[of.name as keyof SourceRow]);
    return Math.floor((value - origin) / width) * width + origin;
  }
  throw new Error(`no reading of ${JSON.stringify(expr)}`);
}

/** Two values alike: equal, numbers but for a double's rounding, or a number and its digits as a chart names it. */
function alike(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  const number = (value: unknown) =>
    typeof value === "number"
      ? value
      : typeof value === "string" && value.trim() !== ""
        ? Number(value)
        : Number.NaN;
  if (typeof a !== "number" && typeof b !== "number") return false;
  const [x, y] = [number(a), number(b)];
  return (
    Number.isFinite(x) && Number.isFinite(y) && Math.abs(x - y) <= 1e-9 * Math.max(1, Math.abs(x))
  );
}

/** The source rows each row of a question's result stands for. */
function sourcesOf(query: StructuredQuery, result: ResultSet): (row: number) => number[] {
  const stage = query.stages[0];
  const breakouts = stage?.breakouts ?? [];
  if (breakouts.length === 0) {
    // A question of rows: each row is its source row, by its id.
    const ids = result.columns.findIndex((column) => column.name === "id");
    return (row) => {
      const data = result.data[ids];
      return data === undefined ? [] : [Number(valueAt(data, row))];
    };
  }
  return (row) => {
    const own = breakouts.map((breakout) => {
      const index = result.columns.findIndex((column) => column.name === breakout.name);
      const data = result.data[index];
      return data === undefined ? null : valueAt(data, row);
    });
    return ROWS.filter((source) =>
      breakouts.every((breakout, index) => alike(groupingOf(breakout.expr, source), own[index])),
    ).map((source) => source.id);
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

/** A result's rows holding a mark table's row's values of every column of the result it holds. */
function heldBy(
  result: ResultSet,
  table: ChartDrawing["marks"][string]["table"],
  position: number,
): number[] {
  // Each prepared position is at most one input row. Never turn an
  // ambiguous projection into a union of otherwise distinct identities.
  const shared = result.columns.filter((column) => table.has(column.name));
  const read = (name: string): unknown => {
    const value = table.value(name, position);
    if (isEmptyKey(value)) return null;
    return typeof value === "number" && Number.isNaN(value) ? null : value;
  };
  const rows: number[] = [];
  for (let row = 0; row < result.rowCount; row++) {
    const holds = shared.every((column) => {
      const index = result.columns.indexOf(column);
      const data = result.data[index];
      const own = data === undefined ? null : valueAt(data, row);
      const theirs = read(column.name);
      if (typeof own === "boolean") return String(own) === theirs;
      return alike(own, theirs);
    });
    if (holds) rows.push(row);
  }
  if (rows.length > 1) throw new Error("The projection does not identify a result row");
  return rows;
}

/**
 * The two rows each arrow between one number's rows goes between: those of
 * its name, one at each value of the grouping it compares. Its ends stand
 * in columns of the drawing's own, so its table's row is neither's alone.
 */
function comparedRows(
  result: ResultSet,
  table: ChartDrawing["marks"][string]["table"],
): number[][] {
  const [name, ...others] = result.columns.filter((column) => table.has(column.name));
  if (name === undefined || others.length > 0) throw new Error("An arrow has one name");
  return Array.from({ length: table.length }, (_, position) => {
    const key = table.value(name.name, position);
    const own = Array.from({ length: result.rowCount }, (_, row) => row).filter((row) =>
      alike(valueIn(result, name.name, row), isEmptyKey(key) ? null : key),
    );
    if (own.length !== 2) throw new Error("An arrow goes between two rows");
    return own;
  });
}

/** The rows a question's numbers count, by what it says of them (`Question.where`); every row of theirs without. */
type Counts = (sources: readonly number[]) => number[];
const everyRow: Counts = (sources) => [...sources];

/** Whether a mark's arrows go between two rows: neither of their ends is a column of the result. */
const comparesRows = (result: ResultSet, shape: Record<string, unknown> | undefined): boolean =>
  shape?.type === "segment" &&
  Array.isArray(shape.x) &&
  !shape.x.some((field) => result.columns.some((column) => column.name === field));

/** One click: what the page reads of it, and the source rows its item stands for. */
interface Clicked {
  what: string;
  values: ClickedValue[];
  want: number[];
  /**
   * Source rows the chart leaves out (a flow below zero, a row with no
   * value) holding every value the click names: a drill on the click may
   * show them, since nothing it names tells them apart.
   */
  apart: number[];
}

/** Each spoke and shape stands for the months it added, or the last retained month. */
function radarRows(result: ResultSet, rows: number[], shape: Record<string, unknown>): number[][] {
  const fields = [shape.category, shape.series].filter(
    (name): name is string => typeof name === "string",
  );
  const groups = new Map<string, number[]>();
  for (const row of rows) {
    // A row with no amount is a spoke with no vertex; one infinite is not drawn.
    const amount = valueIn(result, String(shape.value), row);
    if (amount !== null && !Number.isFinite(Number(amount))) continue;
    const key = JSON.stringify(fields.map((field) => valueIn(result, field, row)));
    const held = shape.reduce === "sum" ? (groups.get(key) ?? []) : [];
    held.push(row);
    groups.set(key, held);
  }
  return [...groups.values()].sort((a, b) => (a[0] ?? 0) - (b[0] ?? 0));
}

/**
 * The rows a network draws or names a thing of, in order: those with a
 * width above zero that name an end, and are not from a thing to itself.
 */
function linkRows(result: ResultSet, rows: number[], shape: Record<string, unknown>): number[] {
  return rows.filter((row) => {
    const [from, to] = [shape.source, shape.target].map((name) =>
      valueIn(result, String(name), row),
    );
    const width =
      typeof shape.value === "string" && result.columns.some(({ name }) => name === shape.value)
        ? valueIn(result, shape.value, row)
        : 1;
    return from !== to && width !== null && Number(width) > 0;
  });
}

/**
 * The rows a click on a network's thing stands for: those of the links
 * drawn that its size counts, or where it has none, those that name it
 * alone. Where links count rows, which no number of the result's is of,
 * none where no filter on the two ends says those and no others: links
 * from it and to it, or a link of its own that is not drawn.
 */
function thingRows(
  result: ResultSet,
  rows: number[],
  shape: Record<string, unknown>,
  name: unknown,
): number[] {
  const ends = (row: number) =>
    [shape.source, shape.target].map((end) => valueIn(result, String(end), row));
  const naming = rows.filter((row) => ends(row).some((end) => alike(end, name)));
  const linked = naming.filter((row) => !ends(row).includes(null));
  const own = linked.length > 0 ? linked : naming;
  if (result.columns.some((column) => column.name === shape.value)) return own;
  const every = Array.from({ length: result.rowCount }, (_, row) => row);
  const same = (some: number[]) => some.length === own.length && own.every((r) => some.includes(r));
  const [from, to] = ends(own[0] ?? -1);
  const said = [
    every.filter((row) => alike(ends(row)[0], name)),
    every.filter((row) => alike(ends(row)[1], name)),
    every.filter((row) => ends(row)[0] === from && ends(row)[1] === to),
  ];
  return said.some(same) ? own : [];
}

/**
 * The rows a calendar's day stands for, for each position of its table:
 * those on its day, where it shows their sum, or the last of them. The
 * questions here are answered in UTC.
 */
function calendarRows(
  result: ResultSet,
  rows: number[],
  shape: Record<string, unknown>,
  table: ChartDrawing["marks"][string]["table"],
): number[][] {
  const [date, color] = [String(shape.date), String(shape.color)];
  const dayOf = (time: unknown) => Math.floor(Number(time) / (24 * HOUR));
  const drawn = rows.filter(
    (row) => valueIn(result, date, row) !== null && valueIn(result, color, row) !== null,
  );
  return Array.from({ length: table.length }, (_, position) => {
    const day = dayOf(table.value(date, position));
    const own = drawn.filter((row) => dayOf(valueIn(result, date, row)) === day);
    const sum = own.reduce((total, row) => total + Number(valueIn(result, color, row)), 0);
    return alike(sum, table.value(color, position)) ? own : own.slice(-1);
  });
}

/** The items of a chart, each clicked: Herceg's list where it lists a mark's items, else a row each. */
function chartClicks(
  drawing: ChartDrawing,
  result: ResultSet,
  sources: (row: number) => number[],
  counts: Counts,
): Clicked[] {
  const out: Clicked[] = [];
  const size = { width: CONTEXT.width, height: CONTEXT.height };
  const { items, unlisted } = renderToSVG({ ...drawing.options, ...size }, { report: "items" });
  const marks = drawing.options.marks;
  const summary = result.columns.some((column) => column.kind === "aggregation");
  for (const [id, info] of Object.entries(drawing.marks)) {
    const index = marks.findIndex((mark) => (mark as { spec?: { id?: unknown } }).spec?.id === id);
    const listed = !unlisted.some((entry) => entry.markId === id);
    // Reconstruct positions from the result alone where a projection can
    // discard the very fields that distinguish points or retained spokes.
    const shape = spec(drawing, id);
    const original = Array.from({ length: result.rowCount }, (_, row) => row);
    const eligible =
      shape?.type === "geopoint"
        ? original.filter((row) => {
            const latitude = valueIn(result, String(shape.latitude), row);
            const longitude = valueIn(result, String(shape.longitude), row);
            const size = typeof shape.size === "string" ? valueIn(result, shape.size, row) : 1;
            return (
              typeof latitude === "number" &&
              Math.abs(latitude) <= 90 &&
              typeof longitude === "number" &&
              Math.abs(longitude) <= 180 &&
              typeof size === "number" &&
              size >= 0
            );
          })
        : shape?.type === "radar"
          ? radarRows(result, original, shape)
          : shape?.type === "graph"
            ? linkRows(result, original, shape)
            : typeof shape?.date === "string"
              ? calendarRows(result, original, shape, info.table)
              : comparesRows(result, shape)
                ? comparedRows(result, info.table)
                : undefined;
    // A group of a hierarchy, or a cell between edges: its table holds none
    // of the values that say its rows.
    const gathers = shape?.type === "point" || typeof shape?.x1 === "string";
    const clicks: { what: string; values: ClickedValue[]; rows: number[] }[] = [];
    const own = listed
      ? items.filter((item) => item.markId === id && item.rowTable === "data")
      : Array.from({ length: info.table.length }, (_, row) => ({
          key: null,
          seriesKey: undefined,
          row,
          rows: [row],
        }));
    for (const item of own) {
      const positions = [...item.rows];
      const groups: unknown[] = [];
      const reference =
        item.key === null ? undefined : (referenceOf("item", item.key, marks)?.item ?? []);
      const interval = reference?.find(
        (part): part is [number, number] => Array.isArray(part) && part.length === 2,
      );
      // A Sankey's node is of the flows in and out of it: Herceg says no groups of it, so it opens nothing.
      const node = shape?.type === "sankey" && "kind" in item && item.kind === "node";
      // Nor does it name any of a point, which is a row of its table (its
      // guide, "What a clicked item stands for").
      for (const field of node || shape?.type === "point" ? [] : info.dimensions) {
        if (interval !== undefined && spec(drawing, id)?.type === "histogram") {
          const last = Math.max(
            ...items
              .filter((one) => one.markId === id)
              .map((one) => {
                const own = referenceOf("item", one.key ?? "", marks)?.item?.find(Array.isArray);
                return Array.isArray(own) ? Number(own[1]) : Number.NEGATIVE_INFINITY;
              }),
          );
          groups.push({
            field,
            from: interval[0],
            to: interval[1],
            closed: interval[1] === last,
          } as never);
          continue;
        }
        const values = positions.map((position) => info.table.value(field, position));
        if (values.length > 0 && values.every((value) => alike(value, values[0]))) {
          groups.push({ field, value: values[0] } as never);
        }
      }
      const target = {
        kind: "item",
        mark: index,
        markId: id,
        item: item.key ?? undefined,
        series: item.seriesKey,
        row: item.row,
        panel: "",
        box: { x: 0, y: 0, width: 1, height: 1 },
        provenance: { groups, condition: null },
        rows: () => ({ table: info.table, positions: Uint32Array.from(positions) }),
      } as unknown as ItemTarget;
      const values = clickedValues({ target }, { drawing, result });
      // A dial shows the first row; a bin the rows in its range (closed at
      // the last bin's end); any other item the rows its table's rows hold.
      const bin = groups.find(
        (group): group is { field: string; from: number; to: number; closed: boolean } =>
          group !== null && typeof group === "object" && "from" in group,
      );
      const rows = node
        ? []
        : shape?.type === "gauge"
          ? result.rowCount > 0
            ? [0]
            : []
          : // No condition on two numbers says which rows lie nearest a hexagon's
            // center, and none is needed for the group that holds every other:
            // it stands for rows only by the groups of a summary's number.
            shape?.type === "hexbin" || (!summary && gathers && namesNoGroup(info, positions))
            ? []
            : bin !== undefined
              ? inRange(result, bin)
              : [
                  ...new Set(
                    positions.flatMap((position) =>
                      eligible !== undefined
                        ? (eligible[position] ?? [])
                        : ((gathers ? info.members?.[position] : undefined) ??
                          heldBy(result, info.table, position)),
                    ),
                  ),
                ];
      clicks.push({ what: `${id} ${item.key ?? `row ${item.row}`}`, values, rows });
    }
    if (shape?.type === "graph") {
      const { nodes } = marks[index] as unknown as { nodes: typeof info.table };
      for (const item of items) {
        if (item.markId !== id || item.rowTable !== "nodes") continue;
        const name = nodes.value(String(shape.node), item.rows[0] ?? -1);
        const target = {
          kind: "item",
          mark: index,
          markId: id,
          item: item.key ?? undefined,
          row: item.row,
          panel: "",
          box: { x: 0, y: 0, width: 1, height: 1 },
          provenance: { groups: [], condition: null },
          rows: () => ({ table: nodes, positions: Uint32Array.from(item.rows) }),
        } as unknown as ItemTarget;
        clicks.push({
          what: `the thing ${String(name)}`,
          values: clickedValues({ target }, { drawing, result }),
          rows: thingRows(result, linkRows(result, original, shape), shape, name),
        });
      }
    }
    // The result's rows the mark draws in none of its items.
    const drawn = new Set(clicks.flatMap((click) => click.rows));
    const left = Array.from({ length: result.rowCount }, (_, row) => row).filter(
      (row) => !drawn.has(row),
    );
    for (const click of clicks) {
      const apart = left.filter(
        (row) =>
          click.rows.length > 0 &&
          click.values.every((value) =>
            "value" in value
              ? alike(valueIn(result, value.column, row), value.value)
              : !("from" in value) ||
                inRange(result, { field: value.column, closed: false, ...value } as never).includes(
                  row,
                ),
          ),
      );
      out.push({
        what: click.what,
        values: click.values,
        want: counts([...new Set(click.rows.flatMap(sources))].sort((a, b) => a - b)),
        apart: apart.flatMap(sources),
      });
    }
  }
  return out;
}

/** Whether items hold no value of any grouping: a tree's whole. */
const namesNoGroup = (info: ChartDrawing["marks"][string], positions: number[]): boolean =>
  positions.every((position) =>
    info.dimensions.every((field) => info.table.value(field, position) == null),
  );

/** The result's rows whose value of a column lies in a bin. */
function inRange(
  result: ResultSet,
  bin: { field: string; from: number; to: number; closed: boolean },
): number[] {
  const data = result.data[result.columns.findIndex((column) => column.name === bin.field)];
  const rows: number[] = [];
  for (let row = 0; data !== undefined && row < result.rowCount; row++) {
    const value = valueAt(data, row);
    if (
      typeof value === "number" &&
      value >= bin.from &&
      (value < bin.to || (bin.closed && value === bin.to))
    ) {
      rows.push(row);
    }
  }
  return rows;
}

function spec(drawing: ChartDrawing, id: string): Record<string, unknown> | undefined {
  for (const mark of drawing.options.marks) {
    const own = (mark as { spec?: { id?: unknown; type?: unknown } }).spec;
    if (own?.id === id) return own;
  }
  return undefined;
}

/** A result's value of a column at a row. */
function valueIn(result: ResultSet, name: string, row: number): string | number | boolean | null {
  const data = result.data[result.columns.findIndex((column) => column.name === name)];
  return data === undefined ? null : valueAt(data, row);
}

/** The clicks of a pivot: each cell of a value, each total, and each row's name. */
function pivotClicks(
  drawing: Extract<Drawing, { kind: "pivot" }>,
  result: ResultSet,
  sources: (row: number) => number[],
  counts: Counts,
  query: StructuredQuery,
): Clicked[] {
  const out: Clicked[] = [];
  const all = Array.from({ length: result.rowCount }, (_, row) => row);
  const keys = (name: string) => [
    ...new Map(
      all.map((row) => [JSON.stringify(valueIn(result, name, row)), valueIn(result, name, row)]),
    ).values(),
  ];
  const holding = (name: string, value: unknown) =>
    all.filter((row) => alike(valueIn(result, name, row), value));
  const click = (what: string, own: Record<string, unknown>, want: readonly number[]) =>
    out.push({
      what,
      values: clickedValues({ kind: "pivot-cell", ...own } as never, { drawing, result }),
      want: [...new Set(want)].sort((a, b) => a - b),
      apart: [],
    });
  // A name is every row's that holds it: a number says which of them the question kept.
  const heading = query.stages[0]?.breakouts?.find(({ name }) => name === drawing.rows);
  const named = (value: unknown) =>
    ROWS.filter((source) => heading && alike(groupingOf(heading.expr, source), value)).map(
      (source) => source.id,
    );
  for (const down of keys(drawing.rows)) {
    const rows = holding(drawing.rows, down);
    click(`the row named ${String(down)}`, { rows: down }, named(down));
    for (const { column: measure } of drawing.measures) {
      click(`the total of ${String(down)}`, { rows: down, measure }, counts(rows.flatMap(sources)));
      for (const across of keys(drawing.pivot)) {
        const cell = rows.filter((row) => alike(valueIn(result, drawing.pivot, row), across));
        if (cell.length === 0) continue;
        click(
          `the cell ${String(down)}, ${String(across)}`,
          { rows: down, pivot: across, measure },
          counts(cell.flatMap(sources)),
        );
      }
    }
  }
  return out;
}

/** The clicks of a table of a summary: every cell stands for its row. */
function gridClicks(
  drawing: Extract<Drawing, { kind: "grid" }>,
  result: ResultSet,
  sources: (row: number) => number[],
  counts: Counts,
): Clicked[] {
  if (!result.columns.some((column) => column.kind === "aggregation")) return [];
  return result.columns.flatMap((column) =>
    Array.from({ length: result.rowCount }, (_, row) => ({
      what: `the cell of ${column.name} in row ${row}`,
      values: clickedValues({ kind: "cell", row, column: column.name }, { drawing, result }),
      want: column.role === "measure" ? counts(sources(row)) : sources(row),
      apart: [],
    })),
  );
}

/** The clicks of any drawing: a chart's items, a table's cells, a pivot's, a tile's value. */
function clicksOf(
  drawing: Drawing,
  result: ResultSet,
  { query, where }: Pick<Question, "query" | "where">,
): Clicked[] {
  const sources = sourcesOf(query, result);
  const counts: Counts =
    where === undefined
      ? everyRow
      : (ids) =>
          ids.filter((id) =>
            ROWS.some((row) => row.id === id && row[where.column] === where.value),
          );
  if (drawing.kind === "chart") return chartClicks(drawing, result, sources, counts);
  if (drawing.kind === "pivot") return pivotClicks(drawing, result, sources, counts, query);
  if (drawing.kind === "grid") return gridClicks(drawing, result, sources, counts);
  // A tile of a question of rows shows one cell, whose click filters by its
  // value, as a table's cell does: it stands for no rows of its own.
  if (drawing.kind === "tile" && result.columns.some((column) => column.kind === "aggregation")) {
    const values = clickedValues({ kind: "tile" }, { drawing, result });
    return [
      {
        what: "the tile",
        values,
        want: drawing.source ? counts(sources(drawing.source.row)) : [],
        apart: [],
      },
    ];
  }
  return [];
}

/**
 * The rows a click selects: those of the drill that shows them; none where
 * it offers none. In a question of rows, a click of one value (a box, a
 * node) whose number is of every row holding it is said by its first
 * filter, the rows holding the value.
 */
function follow(query: StructuredQuery, values: readonly ClickedValue[]): number[] | undefined {
  if (values.length === 0) return [];
  const offered = drills(query, values, metadata, { timeZone: "UTC" });
  const named = values.filter((value) => "value" in value || "from" in value);
  const these =
    offered.find((drill) => drill.kind === "underlying") ??
    (named.length === 1 && "value" in (named[0] ?? {})
      ? offered.find((drill) => drill.kind === "filter")
      : undefined);
  return these?.query === undefined ? undefined : selected(these.query);
}

/** Questions of the source, as people ask them: by one grouping, two, a place, a time, a bin. */
interface Question {
  name: string;
  query: StructuredQuery;
  settings?: Record<string, StoredSettings>;
  /** What a row holds to be counted by the question's number, where it does not count every one. */
  where?: { column: "name" | "region"; value: string };
}

/** The groups of the largest amounts, so many of them. */
const largest = (limit: number): Pick<StructuredQuery["stages"][number], "orderBy" | "limit"> => ({
  orderBy: [{ by: { type: "output", name: "amount" }, direction: "desc" }],
  limit,
});
const hour: NamedExpr = {
  name: "at",
  expr: call("time-bucket", [col("at")], { unit: "hour" }),
};
/** The sum of the amounts of rows holding a value. */
const sumWhere = ({ column, value }: NonNullable<Question["where"]>): NamedExpr => ({
  name: "amount",
  expr: call("sum-if", [col("amount"), call("=", [col(column), lit(value)])]),
});
const CORPORATE = { column: "region", value: "Corporate" } as const;
const LONDON = { column: "name", value: "London" } as const;

const QUESTIONS: Question[] = [
  {
    name: "amount by name",
    query: question({ breakouts: [by("name")], aggregations: [sum("amount")] }),
    // Two slices, the rest gathered as "Other", which stands for no row.
    settings: { pie: { maxSlices: 2 } },
  },
  {
    name: "amount and value by name",
    query: question({ breakouts: [by("name")], aggregations: [sum("amount"), sum("value")] }),
  },
  {
    name: "amount by name and region",
    query: question({ breakouts: [by("name"), by("region")], aggregations: [sum("amount")] }),
    settings: { bar: { stack: "stacked" }, area: { stack: "stacked" } },
  },
  {
    name: "amount by name and other",
    query: question({ breakouts: [by("name"), by("other")], aggregations: [sum("amount")] }),
  },
  {
    name: "amount by place",
    query: question({
      breakouts: [by("name"), by("latitude"), by("longitude"), by("region")],
      aggregations: [sum("amount")],
    }),
    settings: { map: { color: "region", name: "name" } },
  },
  {
    name: "amount by month",
    query: question({
      breakouts: [{ name: "at", expr: call("time-bucket", [col("at")], { unit: "month" }) }],
      aggregations: [sum("amount")],
    }),
  },
  {
    name: "prices by day",
    query: question({
      breakouts: [{ name: "at", expr: call("time-bucket", [col("at")], { unit: "day" }) }],
      aggregations: [
        { name: "open", expr: call("min", [col("amount")]) },
        { name: "high", expr: call("max", [col("value")]) },
        { name: "low", expr: call("min", [col("amount")]) },
        { name: "close", expr: call("max", [col("amount")]) },
      ],
    }),
  },
  {
    name: "count by bins of amount",
    query: question({
      breakouts: [{ name: "bin", expr: call("bin", [col("amount")], { width: 2, origin: 0 }) }],
      aggregations: [{ name: "count", expr: call("count", []) }],
    }),
  },
  { name: "the rows", query: question({}) },
  {
    // Rows of every amount are left out, so a filter before the limit would choose others.
    name: "the first five rows",
    query: question({ orderBy: [{ by: col("id"), direction: "asc" }], limit: 5 }),
    // Hexagons, which name nothing; squares are drawn of all the rows.
    settings: { density: { shape: "hexagons" } },
  },
  {
    // A later filter on the summary, written about months: February's second week falls under it.
    name: "amount by month, the months over 5",
    query: {
      ...question({ breakouts: [month("at")], aggregations: [sum("amount")] }),
      stages: [
        { breakouts: [month("at")], aggregations: [sum("amount")] },
        { filters: [call(">", [col("amount"), lit(5)])] },
      ],
    },
  },
  {
    // A sort and a limit in the grouping stage: the day of the largest amount, which has two hours.
    name: "the day of the largest amount",
    query: question({
      breakouts: [{ name: "at", expr: call("time-bucket", [col("at")], { unit: "day" }) }],
      aggregations: [sum("amount")],
      orderBy: [{ by: { type: "output", name: "amount" }, direction: "desc" }],
      limit: 1,
    }),
  },
  {
    // A later stage that adds a column of its own.
    name: "amount by month, and twice it",
    query: {
      ...question({}),
      stages: [
        { breakouts: [month("at")], aggregations: [sum("amount")] },
        { custom: [{ name: "twice", expr: call("*", [col("amount"), lit(2)]) }] },
      ],
    },
  },
  {
    // Two groupings: a zoom on the month keeps the region, narrowed to the clicked one.
    name: "amount by region and month",
    query: question({ breakouts: [by("region"), month("at")], aggregations: [sum("amount")] }),
  },
  {
    name: "count by bins of amount and of value",
    query: question({
      breakouts: [
        { name: "amounts", expr: call("bin", [col("amount")], { width: 2, origin: 0 }) },
        { name: "values", expr: call("bin", [col("value")], { width: 4, origin: 0 }) },
      ],
      aggregations: [{ name: "count", expr: call("count", []) }],
    }),
  },
  {
    // Two of the days have two hours: a calendar's day stands for both.
    name: "amount by hour",
    query: question({
      breakouts: [{ name: "at", expr: call("time-bucket", [col("at")], { unit: "hour" }) }],
      aggregations: [sum("amount")],
    }),
  },
  {
    // Dates of their own, which no unit cut: a calendar's day is its date, and a limit leaves some.
    name: "amount by date",
    query: question({ breakouts: [by("day")], aggregations: [sum("amount")] }),
  },
  {
    name: "the three dates of the largest amounts",
    query: question({ breakouts: [by("day")], aggregations: [sum("amount")], ...largest(3) }),
  },
  {
    // What a timeline draws of a summary: a bar from each name's first time to its last.
    name: "the first and last time by name",
    query: question({
      breakouts: [by("name")],
      aggregations: [
        { name: "first", expr: call("min", [col("at")]) },
        { name: "last", expr: call("max", [col("at")]) },
      ],
    }),
  },
  {
    // A number of some of its group's rows: London and Paris have others.
    name: "the Corporate amount by name and other",
    query: question({ breakouts: [by("name"), by("other")], aggregations: [sumWhere(CORPORATE)] }),
    where: CORPORATE,
  },
  {
    // Oslo's hours are among them, with nothing of London's to count.
    name: "London's amount by hour",
    query: question({ breakouts: [hour], aggregations: [sumWhere(LONDON)] }),
    where: LONDON,
  },
  {
    // A limit takes one of London's three groups: a mark of London is of the other two.
    name: "the six largest amounts by name, region and other",
    query: question({
      breakouts: [by("name"), by("region"), by("other")],
      aggregations: [sum("amount")],
      ...largest(6),
    }),
  },
  {
    // A limit leaves Paris one of its two regions, and Oslo both of its.
    name: "the five largest amounts by name and region",
    query: question({
      breakouts: [by("name"), by("region")],
      aggregations: [sum("amount")],
      ...largest(5),
    }),
    settings: { bar: { stack: "stacked" }, area: { stack: "stacked" } },
  },
  {
    // Of the first day's two hours one is left: a calendar's day is of that hour alone.
    name: "the six largest hours",
    query: question({ breakouts: [hour], aggregations: [sum("amount")], ...largest(6) }),
  },
  {
    // The same by a filter of a later stage.
    name: "amount by hour, the hours over 1",
    query: {
      ...question({}),
      stages: [
        { breakouts: [hour], aggregations: [sum("amount")] },
        { filters: [call(">", [col("amount"), lit(1)])] },
      ],
    },
  },
];

describe("a click on a chart, followed to the rows it selects", () => {
  for (const { name, query, settings, where } of QUESTIONS) {
    describe(name, () => {
      const { result } = run(query);
      for (const definition of builtinVisualizations()) {
        if (!definition.suitability(result.columns, resultStats(result)).fits) continue;
        it(`selects exactly the rows each item of ${definition.id} stands for`, async () => {
          const drawn = await drawVisualization(
            registry,
            result,
            { type: definition.id, settings: settings?.[definition.id] ?? {} },
            CONTEXT,
          );
          const wrong: string[] = [];
          for (const click of clicksOf(drawn.drawing, result, { query, where })) {
            const got = follow(query, click.values);
            if (got === undefined) {
              if (click.want.length > 0) wrong.push(`${click.what}: no drill shows its rows`);
              continue;
            }
            const missing = click.want.filter((id) => !got.includes(id));
            const extra = got.filter((id) => !click.want.includes(id) && !click.apart.includes(id));
            if (missing.length > 0 || extra.length > 0) {
              wrong.push(
                `${click.what} (${JSON.stringify(click.values)}): selects ${JSON.stringify(got)}, stands for ${JSON.stringify(click.want)}`,
              );
            }
          }
          expect(wrong).toEqual([]);
        });
      }
    });
  }
});

/**
 * The rows a question's groups hold, all together: a count of rows added to
 * the last stage that groups, summed over the result's rows (a later stage
 * of filters or columns passes it on).
 */
function rowsOfGroups(query: StructuredQuery, where?: Question["where"]): number {
  const counted = where
    ? call("count-if", [call("=", [col(where.column), lit(where.value)])])
    : call("count", []);
  const grouping = query.stages.findLastIndex((stage) => (stage.breakouts ?? []).length > 0);
  const counting: StructuredQuery = {
    ...query,
    stages: query.stages.map((stage, index) =>
      index === grouping
        ? {
            ...stage,
            aggregations: [...(stage.aggregations ?? []), { name: "held", expr: counted }],
          }
        : stage,
    ),
  };
  const { result } = run(counting);
  const data = result.data[result.columns.findIndex((column) => column.name === "held")];
  if (data === undefined) throw new Error("the count of rows did not reach the result");
  let total = 0;
  for (let row = 0; row < result.rowCount; row++) total += Number(valueAt(data, row));
  return total;
}

describe("a drill that changes the groups, followed to the rows it groups", () => {
  for (const { name, query, settings, where } of QUESTIONS) {
    it(`${name}: a zoom's and every split's groups hold the rows the clicked group stands for`, async () => {
      const { result } = run(query);
      // Each different click any visualization of the result gives, once.
      const clicks = new Map<string, Clicked>();
      for (const definition of builtinVisualizations()) {
        if (!definition.suitability(result.columns, resultStats(result)).fits) continue;
        const drawn = await drawVisualization(
          registry,
          result,
          { type: definition.id, settings: settings?.[definition.id] ?? {} },
          CONTEXT,
        );
        for (const click of clicksOf(drawn.drawing, result, { query, where })) {
          if (click.want.length > 0) clicks.set(JSON.stringify(click.values), click);
        }
      }
      const wrong: string[] = [];
      for (const click of clicks.values()) {
        const offered = drills(query, click.values, metadata, { timeZone: "UTC" });
        const regroupings = offered.flatMap((drill) =>
          drill.kind === "zoom" && drill.query
            ? [{ label: drill.label, query: drill.query }]
            : drill.kind === "breakout"
              ? (drill.options ?? []).map((option) => ({
                  label: `Split by ${option.label}`,
                  query: option.query,
                }))
              : [],
        );
        for (const regrouping of regroupings) {
          // A name clicked is of every row of its group; a number of those it counts.
          const numbers = result.columns.filter((column) => column.role === "measure");
          const ofNumber = click.values.some((value) =>
            numbers.some(({ name }) => name === value.column),
          );
          const held = rowsOfGroups(regrouping.query, ofNumber ? where : undefined);
          // Rows the chart leaves out that hold every value the click names may be among them.
          if (held < click.want.length || held > click.want.length + click.apart.length) {
            wrong.push(
              `${click.what} (${JSON.stringify(click.values)}), ${regrouping.label}: groups hold ${held} rows, the click stands for ${click.want.length}`,
            );
          }
        }
      }
      expect(wrong).toEqual([]);
    });
  }
});

/** A question drawn as a visualization, each of its clicks with the rows it selects. */
async function followed(
  query: StructuredQuery,
  type: string,
  settings: StoredSettings = {},
): Promise<(Clicked & { got: number[] | undefined })[]> {
  const { result } = run(query);
  const drawn = await drawVisualization(registry, result, { type, settings }, CONTEXT);
  return clicksOf(drawn.drawing, result, { query }).map((click) => ({
    ...click,
    got: follow(query, click.values),
  }));
}

const byName = QUESTIONS[0]?.query ?? question({});
const byNameAndRegion = QUESTIONS[2]?.query ?? question({});
const byBins = QUESTIONS[7]?.query ?? question({});
const rows = QUESTIONS[8]?.query ?? question({});
const firstFive = QUESTIONS[9]?.query ?? question({});

describe("a click on a grouped table's group, followed to the rows it selects", () => {
  /** Each group's row of a question's table grouped by some columns, clicked on its name and its totals. */
  async function groupClicks(
    { query, where }: Pick<Question, "query" | "where">,
    by: readonly string[],
  ): Promise<Clicked[]> {
    const { result } = run(query);
    const sources = sourcesOf(query, result);
    const { drawing } = await drawVisualization(
      registry,
      result,
      { type: "table", settings: { groupBy: [...by], totals: true } },
      CONTEXT,
    );
    if (drawing.kind !== "grid") throw new Error("not a table");
    const model = createGridModel(gridModelOptions(drawing, toHercegTable(result)));
    model.expandAll();
    const all = Array.from({ length: result.rowCount }, (_, row) => row);
    const breakouts = query.stages[0]?.breakouts ?? [];
    const out: Clicked[] = [];
    for (let rowIndex = 0; rowIndex < model.rowCount; rowIndex++) {
      const shown = model.row(rowIndex);
      if (shown.kind !== "group") continue;
      // The rows below a group say what it is of: the grid's own reading of it.
      const names = by.slice(0, shown.key.length);
      const own = all.filter((row) =>
        names.every((name, level) => alike(valueIn(result, name, row), shown.key[level] ?? null)),
      );
      expect(own).toHaveLength(shown.rows);
      const what = `the group ${names.map((name, level) => `${name} ${String(shown.key[level])}`).join(", ")}`;
      const values = (column: string) => {
        const click = gridGroupClick(model, { rowIndex, column }, result);
        if (click === undefined) throw new Error(`${what} takes no click`);
        return clickedValues(click, { drawing, result });
      };
      // A name is every row's that holds it: a number says which of them the question kept.
      const named = ROWS.filter((source) =>
        names.every((name) => {
          const breakout = breakouts.find((each) => each.name === name);
          return (
            breakout !== undefined &&
            alike(groupingOf(breakout.expr, source), valueIn(result, name, own[0] ?? -1))
          );
        }),
      );
      out.push({
        what,
        values: values(names.at(-1) ?? ""),
        want: named.map(({ id }) => id),
        apart: [],
      });
      const kept = own.flatMap(sources).sort((a, b) => a - b);
      const counted = kept.filter(
        (id) =>
          where === undefined ||
          ROWS.some((row) => row.id === id && row[where.column] === where.value),
      );
      for (const column of result.columns) {
        if (column.kind !== "aggregation") continue;
        out.push({
          what: `the total ${column.name} of ${what}`,
          values: values(column.name),
          want: counted,
          apart: [],
        });
      }
    }
    return out;
  }

  /** What the clicks that select other rows than they stand for select. */
  const astray = (query: StructuredQuery, clicks: readonly Clicked[]): string[] =>
    clicks.flatMap(({ what, values, want }) => {
      const these = drills(query, values, metadata, { timeZone: "UTC" }).find(
        (drill) => drill.kind === "underlying",
      );
      const got = these?.query && selected(these.query);
      return JSON.stringify(got) === JSON.stringify(want)
        ? []
        : [
            `${what}: selects ${JSON.stringify(got ?? "nothing")}, stands for ${JSON.stringify(want)}`,
          ];
    });

  for (const question of QUESTIONS) {
    const breakouts = (question.query.stages[0]?.breakouts ?? []).map(({ name }) => name);
    const { result } = run(question.query);
    // A table groups by the columns whose groups are their values.
    const groups = breakouts.filter((name) =>
      result.columns.some((column) => column.name === name && viewGroups(column)),
    );
    if (groups.length === 0) continue;
    it(`${question.name}: by each grouping, and by all of them`, async () => {
      const wrong: string[] = [];
      for (const by of [...groups.map((name) => [name]), ...(groups.length > 1 ? [groups] : [])]) {
        const clicks = await groupClicks(question, by);
        expect(clicks.length).toBeGreaterThan(0);
        wrong.push(...astray(question.query, clicks).map((each) => `by ${by.join(", ")}: ${each}`));
      }
      expect(wrong).toEqual([]);
    });
  }

  it("splits a total under a limit into the rows it counts, and no others", async () => {
    // Paris's Retail is left out: its total is of its Corporate row alone.
    const { query } = QUESTIONS.find(({ name }) => name.startsWith("the five largest")) ?? {};
    if (query === undefined) throw new Error("no such question");
    const clicks = await groupClicks({ query }, ["name"]);
    const total = clicks.find(({ what }) => what === "the total amount of the group name Paris");
    expect(total?.want).toEqual([5]);
    const splits = drills(query, total?.values ?? [], metadata, { timeZone: "UTC" }).flatMap(
      (drill) => (drill.kind === "breakout" ? (drill.options ?? []) : []),
    );
    expect(splits.length).toBeGreaterThan(0);
    for (const split of splits) expect(rowsOfGroups(split.query)).toBe(1);
  });
});

describe("the clicks at the edges", () => {
  it("a map point selects its own row with a grouping the map does not show", async () => {
    const query = question({
      breakouts: ["name", "latitude", "longitude", "region", "other"].map(by),
      aggregations: [sum("amount")],
    });
    const points = await followed(query, "map", { name: "name", color: "region", size: "amount" });
    for (const point of points) expect(point.got).toEqual(point.want);
  });

  it("a radar summing a city's months selects all and only those months", async () => {
    const query = question({
      breakouts: [by("name"), month("at")],
      aggregations: [sum("amount")],
    });
    const points = await followed(query, "radar", {});
    const paris = points.filter((point) =>
      point.values.some((value) => "value" in value && value.value === "Paris"),
    );
    expect(paris).toMatchObject([{ want: [4, 5], got: [4, 5] }]);
    for (const point of points) expect(point.got).toEqual(point.want);
  });

  it("a radar keeping the last month of a city selects that month alone", async () => {
    const query = question({
      breakouts: [by("name"), month("at")],
      aggregations: [{ name: "average", expr: call("avg", [col("amount")]) }],
    });
    const points = await followed(query, "radar", {});
    const paris = points.find((point) =>
      point.values.some((value) => "value" in value && value.value === "Paris"),
    );
    expect(paris).toMatchObject({ want: [5], got: [5] });
  });

  it("a pie's Other stands for no row, and names none", async () => {
    const clicks = await followed(byName, "pie", { maxSlices: 2 });
    const other = clicks.filter((click) => click.values.length === 0);
    expect(other).toHaveLength(1);
    expect(other[0]).toMatchObject({ want: [], got: [] });
  });

  it("a stacked segment of zero is no item, and its neighbors select their own rows", async () => {
    const clicks = await followed(byNameAndRegion, "bar", { stack: "stacked" });
    // London's Retail, row 1 alone, adds up to zero: Herceg lists no segment of it.
    expect(clicks.some((click) => click.want.length === 1 && click.want[0] === 1)).toBe(false);
    for (const click of clicks) expect(click.got).toEqual(click.want);
  });

  it("two series meeting at a place select their own rows each", async () => {
    const clicks = await followed(byNameAndRegion, "line");
    const oslo = clicks.filter((click) =>
      click.values.some((value) => "value" in value && value.value === "Oslo"),
    );
    expect(oslo.map((click) => click.got)).toEqual(expect.arrayContaining([[7], [8]]));
  });

  it("a calendar's day of two hours selects the rows of both, and of rows those of its day", async () => {
    const byHour = question({
      breakouts: [{ name: "at", expr: call("time-bucket", [col("at")], { unit: "hour" }) }],
      aggregations: [sum("amount")],
    });
    for (const query of [byHour, rows]) {
      const days = await followed(query, "calendar", { color: "amount" });
      const got = days.map((day) => day.got ?? []);
      got.sort((a, b) => (a[0] ?? 0) - (b[0] ?? 0));
      expect(got).toEqual([[1, 2], [3], [4], [5], [6], [7, 8]]);
      for (const day of days) expect(day.got).toEqual(day.want);
    }
  });

  // Retail's rows are of 0, -2, 4, and 7: no size draws -2, and a slice leaves out 0 too.
  const seven = { filters: [call("!=", [col("id"), lit(5)])] };
  const chosen = { ...seven, orderBy: [{ by: col("id"), direction: "asc" as const }], limit: 7 };
  const parts: [string, StoredSettings, number[]][] = [
    ["pie", { dimension: "region" }, [6, 8]],
    ["treemap", { path: ["region"] }, [1, 6, 8]],
    ["sunburst", { path: ["region"] }, [1, 6, 8]],
  ];
  for (const [type, settings, retail] of parts) {
    for (const [name, query] of Object.entries({
      "rows a limit chose": question(chosen),
      rows: question(seven),
    })) {
      it(`${type} of ${name}: a part opens the rows it adds, and none it leaves out`, async () => {
        const clicks = await followed(query, type, { ...settings, value: "amount" });
        expect(clicks.map(({ want }) => want).sort()).toEqual([retail, [2, 3, 7]].sort());
        for (const click of clicks) expect(click.got).toEqual(click.want);
      });
    }
  }

  it("a waterfall's added total stands for no row, and names none", async () => {
    const clicks = await followed(byName, "waterfall", { closing: "added" });
    const total = clicks.at(-1);
    expect(total).toMatchObject({ values: [], want: [], got: [] });
  });

  it("the ground of a map, where no place stands, names nothing", async () => {
    const query = QUESTIONS[4]?.query ?? question({});
    const { result } = run(query);
    const drawn = await drawVisualization(registry, result, { type: "map", settings: {} }, CONTEXT);
    if (drawn.drawing.kind !== "chart") throw new Error("not a chart");
    const target = { kind: "item", markId: "countries", row: 0, provenance: { groups: [] } };
    expect(clickedValues({ target } as never, { drawing: drawn.drawing, result })).toEqual([]);
  });

  it("a network's thing selects the links from it, or to it where none starts there", async () => {
    const byNameAndOther = QUESTIONS[3]?.query ?? question({});
    const clicks = await followed(byNameAndOther, "network");
    const of = (name: string) => clicks.find((click) => click.what === `the thing ${name}`);
    expect(of("London")).toMatchObject({ want: [1, 2, 3], got: [1, 2, 3] });
    expect(of("x")).toMatchObject({ want: [1, 2, 7], got: [1, 2, 7] });
    // Paris's link below zero is not drawn: a click on it opens the one that is.
    expect(of("Paris")).toMatchObject({ want: [5], got: [5] });
  });

  it("a tree's group selects every row it adds up, and so does the whole", async () => {
    const clicks = await followed(byNameAndRegion, "tree", { path: ["name", "region"] });
    // Paris's Retail, row 4, is below zero: neither Paris nor the whole adds it up.
    for (const own of [[1, 2, 3], [5], [1, 2, 3, 5, 6, 7, 8]]) {
      expect(clicks.map((click) => click.got)).toContainEqual(own);
    }
    for (const click of clicks) expect(click.got).toEqual(click.want);
  });

  it("a square of rows selects the rows between its edges, the last holding its end", async () => {
    const clicks = await followed(rows, "density", { x: "amount", y: "value" });
    expect(clicks.flatMap((click) => click.want).sort()).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
    for (const click of clicks) expect(click.got).toEqual(click.want);
  });

  it("a pivot's total stands for every row of its row's group", async () => {
    const clicks = await followed(byNameAndRegion, "pivot");
    const total = clicks.find((click) => click.what === "the total of London");
    expect(total).toMatchObject({ want: [1, 2, 3], got: [1, 2, 3] });
  });

  it("a histogram's first bin, of one value, and its last select the rows in them", async () => {
    const clicks = await followed(byBins, "histogram");
    expect(clicks[0]).toMatchObject({ want: [4], got: [4] });
    expect(clicks.at(-1)).toMatchObject({ want: [5, 7, 8], got: [5, 7, 8] });
  });

  it("a histogram of rows: each bin selects the rows in it, the last holding its end", async () => {
    // Eight bins end the last at the largest amount, 7, which three rows hold.
    const clicks = await followed(rows, "histogram", { x: "amount", bins: 8 });
    expect(clicks.at(-1)?.values).toEqual([{ column: "amount", from: 6, to: 7, closed: true }]);
    expect(clicks.at(-1)?.want).toEqual([5, 7, 8]);
    for (const click of clicks) expect(click.got).toEqual(click.want);
  });

  it("a histogram of the rows a limit chose: each bin selects its rows among them", async () => {
    const clicks = await followed(firstFive, "histogram", { x: "amount" });
    expect(clicks.flatMap((click) => click.want).sort()).toEqual([1, 2, 3, 4, 5]);
    // The last bin holds Paris's 7 of the five, and not Oslo's two 7s left out.
    expect(clicks.at(-1)?.want).toEqual([5]);
    for (const click of clicks) expect(click.got).toEqual(click.want);
  });
});
