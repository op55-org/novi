import { type ColumnData, isNoviError, type ResultSet, valueAt } from "@novi/core";
import type { ChartConfig } from "herceg";
import { columnNamed, type Drawing, type HercegTable, type MarkInfo } from "../src/index.ts";
import { DRAWN_OTHERWISE } from "../src/issues.ts";
import { MARK, TRUE_LABEL } from "../src/table.ts";
import { OTHER } from "../src/visualizations/pie/implementation.ts";
import { addsUp } from "./adds.ts";
import { dayOf } from "./days.ts";
import { handed } from "./handed.ts";

/**
 * Accounting for every row. A drawing shows each row of its result, or
 * says in its issues how many it does not and why. What a chart shows is
 * read from the marks it hands Herceg, by Herceg's documented rules of
 * what each mark places (its guides: "Marks", "Hierarchy and flow",
 * "Statistical charts", "Financial charts", "Maps"), not from the
 * visualization's own account of itself.
 */

/** The rows a drawing shows, and those its issues say it leaves out. */
export interface Account {
  rows: number;
  /**
   * By each mark that stands for rows (or the drawing, for grids and
   * tiles): the rows it shows, and those the issues about it count as left
   * out.
   */
  shown: { mark: string; rows: number; left: number }[];
}

/** A Herceg mark's spec, as its options give it. */
export type Spec = Record<string, unknown>;

/** A mark's spec. */
export const specOf = (mark: unknown): Spec | undefined => {
  if (mark === null || typeof mark !== "object" || !("spec" in mark)) return undefined;
  const spec = (mark as { spec: unknown }).spec;
  return spec !== null && typeof spec === "object" ? (spec as Spec) : undefined;
};

/** The field a spec's channel reads: a name, or `{ field }`. */
export const fieldOf = (spec: Spec, key: string): string | undefined => {
  const value = spec[key];
  if (typeof value === "string") return value;
  if (value !== null && typeof value === "object" && "field" in value) {
    const field = (value as { field: unknown }).field;
    return typeof field === "string" ? field : undefined;
  }
  return undefined;
};

/**
 * The fields a spec's channel is of: those it is drawn at, but for a
 * segment along x the two ends its tooltip names first, which an arrow too
 * short to be seen is drawn past (`segmentFaults` holds how far).
 */
export const fieldsOf = (spec: Spec, key: string): string[] => {
  const drawn = placesOf(spec, key);
  if (spec.type !== "segment" || key !== "x" || drawn.length !== 2) return drawn;
  const tooltip = spec.tooltip as { fields?: readonly unknown[] } | undefined;
  const said = (tooltip?.fields ?? []).slice(0, 2);
  return said.length === 2 && said.every((field) => typeof field === "string") ? said : drawn;
};

/** The fields a spec's channel is drawn at: one, or a list. */
export const placesOf = (spec: Spec, key: string): string[] => {
  const value = spec[key];
  if (Array.isArray(value))
    return value.filter((entry): entry is string => typeof entry === "string");
  const one = fieldOf(spec, key);
  return one === undefined ? [] : [one];
};

/** The field hexagons add up of their rows (`aggregate`), where they do not count them. */
export const aggregatedField = (spec: Spec): string | undefined => {
  const { aggregate } = spec;
  return aggregate !== null && typeof aggregate === "object"
    ? fieldOf(aggregate as Spec, "field")
    : undefined;
};

/**
 * Whether a mark is one of level spans: each row goes from one field along
 * x to another, on a line of y. Herceg's segments are one kind; the other a
 * chart draws itself (Herceg's `custom`), where a bar is drawn longer than
 * it is, to be seen, and its fields are still the times its rows hold.
 */
export const isSpans = (spec: Spec): boolean => spec.type === "segment" || isOwnSpans(spec);

/** Whether a mark's level spans are drawn by its chart itself. */
export const isOwnSpans = (spec: Spec): boolean =>
  spec.type === "custom" && fieldsOf(spec, "x").length === 2 && fieldOf(spec, "y") !== undefined;

/**
 * Whether a part is too small for any screen: a billionth or less of its
 * mark's largest (a bar of 1e-12 beside one of 1e18), it is drawn true to
 * its size, short of a pixel at any size a chart is drawn, so there is
 * nothing to see or point at. The suite neither looks for such a part nor
 * refuses it where it is drawn.
 */
export function unseen(size: number, largest: number): boolean {
  return Math.abs(size) <= Math.abs(largest) * 1e-9;
}

/** The fields a mark reads, by its spec. */
function fieldsRead(spec: Spec): Set<string> {
  const keys = [
    "x",
    "x1",
    "y",
    "y1",
    "series",
    "category",
    "value",
    "path",
    "source",
    "target",
    "size",
    "latitude",
    "longitude",
    "open",
    "high",
    "low",
    "close",
    "color",
    "weight",
    "date",
  ];
  const read = new Set(keys.flatMap((key) => fieldsOf(spec, key)));
  const encode = spec.encode;
  if (encode !== null && typeof encode === "object" && "color" in encode) {
    const color = fieldOf(encode as Spec, "color");
    if (color !== undefined) read.add(color);
  }
  const added = aggregatedField(spec);
  if (added !== undefined) read.add(added);
  return read;
}

/** Whether a row has a place along a field: a category's value, or a finite number. */
function placed(table: HercegTable, field: string, row: number, log = false): boolean {
  if (table.kind(field) === "category") return (table.categories(field).codes[row] ?? -1) >= 0;
  const value = table.numbers(field)[row] ?? Number.NaN;
  return Number.isFinite(value) && (!log || value > 0);
}

/** A measure's value: none is a gap (shown), an infinite one is not drawn. */
function gapOrFinite(table: HercegTable, field: string, row: number): boolean {
  const value = table.numbers(field)[row] ?? Number.NaN;
  return Number.isNaN(value) || Number.isFinite(value);
}

function amount(table: HercegTable, field: string, row: number, positive = false): boolean {
  const value = table.numbers(field)[row] ?? Number.NaN;
  return Number.isFinite(value) && (positive ? value > 0 : value >= 0);
}

/** Rows a later row replaces at the same place (radar spokes, heatmap cells keep the last). */
function replaced(table: HercegTable, fields: readonly string[], shown: boolean[]): void {
  replacedAt(table, (row) => JSON.stringify(fields.map((field) => table.value(field, row))), shown);
}

/** Rows a later row replaces, by the key of each one's place. */
function replacedAt(
  table: HercegTable,
  placeOf: (row: number) => string | number,
  shown: boolean[],
): void {
  const last = new Map<string | number, number>();
  for (let row = 0; row < table.length; row++) {
    if (!shown[row]) continue;
    const key = placeOf(row);
    const before = last.get(key);
    if (before !== undefined) shown[before] = false;
    last.set(key, row);
  }
}

/** Flows Herceg leaves out of a Sankey diagram: those that would close a cycle, in row order. */
function cycles(endsOf: (row: number) => readonly [string, string], shown: boolean[]): void {
  const next = new Map<string, Set<string>>();
  const reaches = (from: string, to: string): boolean => {
    const queue = [from];
    const seen = new Set(queue);
    for (let node = queue.pop(); node !== undefined; node = queue.pop()) {
      if (node === to) return true;
      for (const after of next.get(node) ?? []) {
        if (!seen.has(after)) {
          seen.add(after);
          queue.push(after);
        }
      }
    }
    return false;
  };
  for (let row = 0; row < shown.length; row++) {
    if (!shown[row]) continue;
    const [a, b] = endsOf(row);
    if (a === b || reaches(b, a)) {
      shown[row] = false;
      continue;
    }
    const ends = next.get(a) ?? new Set<string>();
    ends.add(b);
    next.set(a, ends);
  }
}

/**
 * A result as a mark adds its rows up: of a Sankey, without the flows that
 * would close a cycle, which its nodes' totals leave out as its bands do;
 * of any other mark, all of it.
 */
export function flowing(spec: Spec, result: ResultSet): ResultSet {
  if (spec.type !== "sankey") return result;
  const dataOf = (key: string) =>
    result.data[result.columns.findIndex(({ name }) => name === fieldOf(spec, key))];
  const [source, target, value] = [dataOf("source"), dataOf("target"), dataOf("value")];
  if (source === undefined || target === undefined || value === undefined) return result;
  const shown = Array.from(
    { length: result.rowCount },
    (_, row) => Number(valueAt(value, row)) > 0,
  );
  // An empty start and an empty end are two nodes.
  const end = (data: ColumnData, row: number) => JSON.stringify(valueAt(data, row));
  cycles((row) => [end(source, row), end(target, row).replace(/^null$/, "none")], shown);
  const rows = [...shown.keys()].filter((row) => shown[row]);
  return {
    ...result,
    data: result.data.map((data) => rows.map((row) => valueAt(data, row)) as ColumnData),
    rowCount: rows.length,
  };
}

/**
 * The rows of a mark's table Herceg draws, by the mark's type. Throws for
 * a mark these rules do not cover, so a visualization using a new one
 * teaches this test what it draws.
 */
export function rowsShown(spec: Spec, table: HercegTable, options: ChartConfig): number {
  return shownRows(spec, table, options).filter(Boolean).length;
}

/** Which rows of a mark's table Herceg draws (see `rowsShown`). */
export function shownRows(spec: Spec, table: HercegTable, options: ChartConfig): boolean[] {
  const type = spec.type;
  const shown = Array.from({ length: table.length }, () => true);
  const each = (test: (row: number) => boolean) => {
    for (let row = 0; row < table.length; row++) if (shown[row] && !test(row)) shown[row] = false;
  };
  const logX = options.x !== undefined && "type" in options.x && options.x.type === "log";
  const logY = options.y !== undefined && "type" in options.y && options.y.type === "log";
  switch (type) {
    case "line":
    case "area":
    case "bar": {
      // Positions along one axis, values (a gap where missing) along the other.
      const alongY = spec.orient === "y";
      const position = fieldOf(spec, alongY ? "y" : "x");
      const values = fieldsOf(spec, alongY ? "x" : "y");
      const series = fieldOf(spec, "series");
      each((row) => position === undefined || placed(table, position, row));
      if (series !== undefined) each((row) => placed(table, series, row));
      for (const value of values) {
        each((row) => gapOrFinite(table, value, row));
        if (alongY ? logX : logY) {
          each((row) => {
            const number = table.numbers(value)[row] ?? Number.NaN;
            return Number.isNaN(number) || number > 0;
          });
        }
      }
      break;
    }
    case "point": {
      // Points missing an encoded value are not drawn.
      for (const [key, log] of [
        ["x", logX],
        ["y", logY],
      ] as const) {
        const field = fieldOf(spec, key);
        if (field !== undefined) each((row) => placed(table, field, row, log));
      }
      const size = fieldOf(spec, "size");
      if (size !== undefined) each((row) => amount(table, size, row));
      const series = fieldOf(spec, "series");
      if (series !== undefined) each((row) => placed(table, series, row));
      break;
    }
    case "geoshape": {
      // A region needs its shape; one with no value is drawn as the ground is.
      const shape = fieldOf(spec, "geometry");
      const color = fieldOf(spec, "color");
      if (shape !== undefined) {
        const { codes } = table.geometries(shape);
        each((row) => (codes[row] ?? -1) >= 0);
      }
      if (color !== undefined) each((row) => gapOrFinite(table, color, row));
      break;
    }
    case "geopoint": {
      for (const key of ["latitude", "longitude"]) {
        const field = fieldOf(spec, key);
        if (field !== undefined) each((row) => placed(table, field, row));
      }
      const size = fieldOf(spec, "size");
      if (size !== undefined) each((row) => amount(table, size, row));
      const series = fieldOf(spec, "series");
      if (series !== undefined) each((row) => placed(table, series, row));
      break;
    }
    case "pie":
    case "funnel": {
      // Negative and missing amounts count as nothing.
      const category = fieldOf(spec, "category");
      const value = fieldOf(spec, "value");
      if (category !== undefined) each((row) => placed(table, category, row));
      if (value !== undefined) each((row) => amount(table, value, row));
      break;
    }
    case "treemap":
    case "sunburst": {
      // A row ends at its first missing level and counts at the node there;
      // a missing amount is no leaf.
      const value = fieldOf(spec, "value");
      if (value !== undefined) each((row) => amount(table, value, row));
      break;
    }
    case "sankey": {
      const source = fieldOf(spec, "source");
      const target = fieldOf(spec, "target");
      const value = fieldOf(spec, "value");
      if (source === undefined || target === undefined) break;
      each((row) => placed(table, source, row) && placed(table, target, row));
      if (value !== undefined) each((row) => amount(table, value, row, true));
      cycles((row) => [String(table.value(source, row)), String(table.value(target, row))], shown);
      break;
    }
    case "graph": {
      const source = fieldOf(spec, "source");
      const target = fieldOf(spec, "target");
      const value = fieldOf(spec, "value");
      if (source === undefined || target === undefined) break;
      // A row joins the two things it names; those that name a single one
      // are drawn as that thing alone (`loneRows`).
      each((row) => placed(table, source, row) && placed(table, target, row));
      each((row) => String(table.value(source, row)) !== String(table.value(target, row)));
      if (value !== undefined) each((row) => amount(table, value, row, true));
      break;
    }
    case "histogram": {
      const x = fieldOf(spec, "x");
      const weight = fieldOf(spec, "weight");
      if (x !== undefined) each((row) => placed(table, x, row));
      if (weight !== undefined) each((row) => amount(table, weight, row));
      break;
    }
    case "hexbin": {
      const x = fieldOf(spec, "x");
      const y = fieldOf(spec, "y");
      // A hexagon counts its rows, or adds up a field of them.
      const added = aggregatedField(spec);
      if (x !== undefined) each((row) => placed(table, x, row));
      if (y !== undefined) each((row) => placed(table, y, row));
      if (added !== undefined) each((row) => placed(table, added, row));
      break;
    }
    case "boxplot":
    case "violin": {
      const x = fieldOf(spec, "x");
      const y = fieldOf(spec, "y");
      if (x !== undefined) each((row) => placed(table, x, row));
      if (y !== undefined) each((row) => placed(table, y, row));
      break;
    }
    case "heatmap": {
      const x = fieldOf(spec, "x");
      const y = fieldOf(spec, "y");
      const color = fieldOf(spec, "color");
      // Cells between edges, each a row of the table: placed by all four, with an amount.
      const edges = ["x1", "x2", "y1", "y2"].flatMap((key) => fieldsOf(spec, key));
      if (edges.length === 4 && color !== undefined) {
        each((row) => [...edges, color].every((field) => placed(table, field, row)));
        break;
      }
      const date = fieldOf(spec, "date");
      if (date !== undefined) {
        // A calendar: a cell for each day of the chart's zone.
        each((row) => placed(table, date, row));
        if (color !== undefined) each((row) => gapOrFinite(table, color, row));
        if (spec.reduce === undefined || spec.reduce === "last") {
          const times = table.numbers(date);
          const zone = options.timeZone ?? "UTC";
          replacedAt(table, (row) => dayOf(times[row] ?? Number.NaN, zone), shown);
        }
        break;
      }
      if (x === undefined || y === undefined) break;
      each((row) => placed(table, x, row) && placed(table, y, row));
      if (color !== undefined) each((row) => gapOrFinite(table, color, row));
      // Rows in one cell combine by the last.
      if (spec.reduce === undefined || spec.reduce === "last") replaced(table, [x, y], shown);
      break;
    }
    case "radar": {
      const category = fieldOf(spec, "category");
      const value = fieldOf(spec, "value");
      const series = fieldOf(spec, "series");
      if (category === undefined) break;
      each((row) => placed(table, category, row));
      if (series !== undefined) each((row) => placed(table, series, row));
      if (value !== undefined) each((row) => gapOrFinite(table, value, row));
      // A later row replaces an earlier one for the same series and spoke,
      // unless they combine (`reduce`).
      if (spec.reduce === undefined || spec.reduce === "last") {
        replaced(table, series === undefined ? [category] : [category, series], shown);
      }
      break;
    }
    case "custom":
    case "segment": {
      if (!isSpans(spec))
        throw new Error("The suite reads no mark a chart draws itself but spans.");
      // A span needs both its ends along each axis, and its series.
      for (const field of [...fieldsOf(spec, "x"), ...fieldsOf(spec, "y")]) {
        each((row) => placed(table, field, row));
      }
      const series = fieldOf(spec, "series");
      if (series !== undefined) each((row) => placed(table, series, row));
      break;
    }
    case "candlestick": {
      for (const key of ["x", "open", "high", "low", "close"]) {
        const field = fieldOf(spec, key);
        if (field !== undefined) each((row) => placed(table, field, row));
      }
      break;
    }
    case "waterfall": {
      // A step needs its place, a role of the three, and (but for a total,
      // which draws the total so far) a finite amount. Steps run along x
      // unless they stand on y (a category y, or `orient: "y"`).
      const y = fieldOf(spec, "y");
      const alongY = spec.orient === "y" || (y !== undefined && table.kind(y) === "category");
      const position = fieldOf(spec, alongY ? "y" : "x");
      const amountField = fieldOf(spec, alongY ? "x" : "y");
      const measure = fieldOf(spec, "measure");
      const role = (row: number) =>
        measure === undefined ? "relative" : String(table.value(measure, row) ?? "");
      if (position !== undefined) each((row) => placed(table, position, row));
      if (measure !== undefined) each((row) => placed(table, measure, row));
      if (amountField !== undefined) {
        each((row) => role(row) === "total" || placed(table, amountField, row));
      }
      break;
    }
    case "gauge":
      // A dial shows its one value, or that it has none.
      return shown.map((_, row) => row === 0);
    default:
      throw new Error(`The accounting test does not know what a "${String(type)}" mark draws.`);
  }
  return shown;
}

/**
 * How many rows are in cells (their values of `groupings`) whose rows
 * hold different values of `measure`; a row holding none adds nothing.
 */
function rowsHoldingSeveral(
  result: ResultSet,
  groupings: readonly string[],
  measure: string,
): number {
  const at = (name: string) =>
    result.data[result.columns.findIndex((column) => column.name === name)];
  const data = groupings.map(at);
  const values = at(measure);
  const cells = new Map<string, { rows: number; held: Set<unknown> }>();
  for (let row = 0; row < result.rowCount; row++) {
    const key = JSON.stringify(data.map((column) => (column ? valueAt(column, row) : null)));
    const cell = cells.get(key) ?? { rows: 0, held: new Set() };
    cell.rows++;
    const value = values ? valueAt(values, row) : null;
    if (value !== null && !(typeof value === "number" && !Number.isFinite(value))) {
      cell.held.add(value);
    }
    cells.set(key, cell);
  }
  let shared = 0;
  for (const cell of cells.values()) if (cell.held.size > 1) shared += cell.rows;
  return shared;
}

/** A name with its type, so the text "true" and a yes are two; `NO_NAME` for a missing one. */
export const typedName = (value: unknown): string =>
  value === null || value === undefined ? NO_NAME : `${typeof value}:${String(value)}`;
export const NO_NAME = "none";

/** What each row of a network's table of things names, as `typedName` writes the result's values. */
export function thingNames(
  spec: Spec,
  things: HercegTable,
  [from, to]: readonly string[],
  result: ResultSet,
): string[] {
  const [one, other] = [from, to].map(
    (field) => field !== undefined && columnNamed(result.columns, field)?.baseType === "boolean",
  );
  return Array.from({ length: things.length }, (_, row) => {
    const key = String(things.value(String(spec.node), row));
    // Of a text and a yes or no that read alike, the second is under a key of Novi's own.
    const own = one !== other && key.startsWith(MARK) && !key.startsWith(MARK + MARK);
    if (own || (one && other)) return typedName(key.replace(MARK, "") === TRUE_LABEL);
    return typedName(heldText(key) ?? key);
  });
}

/**
 * The rows of a result a network draws as a thing with no link: those that
 * name one thing drawn and nothing it is linked to, with a width where links
 * have one. Herceg is handed the thing, and none of these as links.
 */
export function loneRows(
  spec: Spec,
  things: HercegTable,
  { dimensions, measures }: Pick<MarkInfo, "dimensions" | "measures">,
  result: ResultSet,
): number[] {
  const drawn = new Set(thingNames(spec, things, dimensions, result));
  const held = (name: string) =>
    result.data[result.columns.findIndex((column) => column.name === name)] ?? [];
  const ends = dimensions.map(held);
  const widths = measures.map(held);
  return Array.from({ length: result.rowCount }, (_, row) => row).filter((row) => {
    const names = ends.map((data) => typedName(valueAt(data, row))).filter((n) => n !== NO_NAME);
    const wide = widths.map((data) => Number(valueAt(data, row) ?? 0));
    return (
      names.length === 1 &&
      drawn.has(names[0] ?? NO_NAME) &&
      wide.every((width) => Number.isFinite(width) && width > 0)
    );
  });
}

/** What a drawing shows of its result's rows, and what its issues say it leaves out. */
export function account(drawing: Drawing, result: ResultSet): Account {
  // Rows cut off at an end a person set, or gathered into one part, are drawn.
  const issues = (drawing.issues ?? []).filter((issue) => !DRAWN_OTHERWISE.has(issue.reason));
  const left = issues.reduce((sum, issue) => sum + issue.rows, 0);
  const rows = result.rowCount;
  switch (drawing.kind) {
    case "grid":
      // Every row is a row of the grid.
      return { rows, shown: [{ mark: "grid", rows, left }] };
    case "pivot": {
      // Every row is in a cell (a missing key is a row or column of its
      // own). A cell shows the sum of its rows' values of a measure that
      // adds up; of one that does not, the one value its rows hold, and
      // the rows of a cell holding several different values are not shown.
      return {
        rows,
        shown: drawing.measures.map(({ column }) => {
          const found = columnNamed(result.columns, column);
          const own = issues
            .filter(
              (issue) =>
                issue.column === column || !drawing.measures.some((m) => m.column === issue.column),
            )
            .reduce((sum, issue) => sum + issue.rows, 0);
          const adds = found !== undefined && addsUp(found);
          const shared = adds
            ? 0
            : rowsHoldingSeveral(result, [drawing.rows, drawing.pivot], column);
          return { mark: `pivot of ${column}`, rows: rows - shared, left: own };
        }),
      };
    }
    case "element":
      // A self-drawn visualization counts for itself.
      return { rows, shown: [{ mark: "element", rows: rows - left, left }] };
    case "tile": {
      const { tile } = drawing;
      if (tile.type === "trend" && tile.sparkline !== null) {
        const line = tile.sparkline.marks.find((mark) => specOf(mark)?.type === "line");
        const spec = specOf(line);
        const table = handed(line)?.table ?? null;
        if (spec && table) {
          const shown = rowsShown(spec, table, tile.sparkline);
          return { rows, shown: [{ mark: "sparkline", rows: shown, left }] };
        }
      }
      // A trend shows its period and, where there is one, the period it is compared with.
      const compared = tile.type === "trend" && tile.previousPeriod !== null ? 1 : 0;
      const shown = drawing.source === null ? 0 : 1 + compared;
      return { rows, shown: [{ mark: "tile", rows: shown, left }] };
    }
    case "chart": {
      const shown: Account["shown"] = [];
      // Each mark's own table, as Herceg was handed it, not as the drawing declares it.
      const marks = drawing.options.marks.flatMap((mark) => {
        const spec = specOf(mark);
        const id = typeof spec?.id === "string" ? spec.id : undefined;
        const info = id === undefined ? undefined : drawing.marks[id];
        const table = handed(mark)?.table;
        return spec && id && info && table
          ? [{ mark, spec, id, info, table, reads: fieldsRead(spec) }]
          : [];
      });
      for (const { mark, spec, id, info, table, reads } of marks) {
        // An issue is about the marks reading its column (a combo's measure
        // is one mark's), or about every mark where none reads it.
        const own = issues
          .filter(
            (issue) =>
              reads.has(issue.column) || !marks.some((other) => other.reads.has(issue.column)),
          )
          .reduce((sum, issue) => sum + issue.rows, 0);
        const gathered = gatheredAmounts(spec, table, result);
        if (gathered !== undefined) {
          // A slice gathering several stands for their rows: what it and
          // the other slices draw must add up to the amounts of the rows
          // not left out.
          shown.push({
            mark: id,
            rows: gathered.drawn === gathered.rows ? rows - own : -1,
            left: own,
          });
          continue;
        }
        // Rows the chart filled in are no rows of the result: never shown.
        // A row of a mark of several rows apiece is each of them, counted
        // once however many of its marks hold it (a tree's nested groups).
        const held = new Set<number>();
        const alone = shownRows(spec, table, drawing.options).reduce((count, shownRow, row) => {
          if (!shownRow || info.filled?.[row]) return count;
          const members = info.members?.[row];
          for (const member of members ?? []) held.add(member);
          return members === undefined ? count + 1 : count;
        }, 0);
        const things = (mark as { nodes?: HercegTable }).nodes;
        const lone = things === undefined ? 0 : loneRows(spec, things, info, result).length;
        const drawn = alone + held.size + lone;
        shown.push({ mark: id, rows: drawn, left: own });
      }
      return { rows, shown };
    }
  }
}

/**
 * For a pie with an "Other" slice: the sum it draws, and the sum of the
 * result's amounts it can draw (finite, zero or more), to the cent.
 */
function gatheredAmounts(
  spec: Spec,
  table: HercegTable,
  result: ResultSet,
): { drawn: number; rows: number } | undefined {
  const category = fieldOf(spec, "category");
  const value = fieldOf(spec, "value");
  if (spec.type !== "pie" || category === undefined || value === undefined) return undefined;
  if (!table.categories(category).dictionary.includes(OTHER)) return undefined;
  let drawn = 0;
  for (let row = 0; row < table.length; row++) {
    if (amount(table, value, row)) drawn += table.numbers(value)[row] ?? 0;
  }
  const index = result.columns.findIndex((column) => column.name === value);
  const data = result.data[index];
  let rows = 0;
  for (let row = 0; data && row < result.rowCount; row++) {
    const own = valueAt(data, row);
    if (typeof own === "number" && Number.isFinite(own) && own >= 0) rows += own;
  }
  return { drawn: Math.round(drawn * 100), rows: Math.round(rows * 100) };
}

/** The text a person reads in what a drawing renders: an SVG's texts, or the rendering as it is. */
export function readText(rendered: string): string {
  if (!rendered.startsWith("<svg")) return rendered;
  return [...rendered.matchAll(/<(text|desc|title|tspan)[^>]*>([^<]*)</g)]
    .map((match) => match[2] ?? "")
    .join("\n");
}

/** The character that begins the keys of the empty group and the "Other" slice: never text a person reads. */
export const PRIVATE_KEY = /\uE000/;

/**
 * The suite's account of how a chart's table holds a text: the keys of
 * Novi's own (the empty group's, "Other", a flow's empty end) begin with
 * the private character once, and a text that begins with it is held with
 * one more, so no text reads as one of them.
 */
export const heldAs = (text: string): string =>
  text.startsWith("\uE000") ? `\uE000${text}` : text;

/** The text a chart's key holds (`heldAs` undone), or undefined for a key of Novi's own. */
export function heldText(key: string): string | undefined {
  if (key.startsWith("\uE000\uE000")) return key.slice(1);
  return key.startsWith("\uE000") ? undefined : key;
}

/** Whether a chart's key is the empty group's, or a key made from it (a flow's empty end). */
export const emptyHeld = (key: string): boolean => key.startsWith("\uE000(empty)");

/**
 * Whether a drawing's text writes a key of Novi's own: the private
 * character of one, outside the texts the result itself holds, which are
 * written as they are (a database may hold that character too).
 */
export function writesKey(shown: string, result: ResultSet): boolean {
  const own = new Set<string>();
  result.data.forEach((data) => {
    const each = Array.isArray(data) ? data : (data?.dictionary ?? []);
    for (const value of each)
      if (typeof value === "string" && PRIVATE_KEY.test(value)) own.add(value);
  });
  let rest = shown;
  for (const text of [...own].sort((a, b) => b.length - a.length)) rest = rest.split(text).join("");
  // A text cut short to fit ("\uE000(e…") is still the text.
  rest = rest.replace(/\uE000[^\n…]*…/g, (cut) =>
    [...own].some((text) => text.startsWith(cut.slice(0, -1))) ? "" : cut,
  );
  return PRIVATE_KEY.test(rest);
}

// Results with missing, negative, and zero values: what the accounting runs over.

function copyData(data: ColumnData): ColumnData {
  return Array.isArray(data)
    ? (data.slice() as ColumnData)
    : { codes: [...data.codes], dictionary: [...data.dictionary] };
}

function withData(result: ResultSet, change: (data: ColumnData[]) => ColumnData[]): ResultSet {
  return {
    ...result,
    runId: `${result.runId}-${Math.random().toString(36).slice(2)}`,
    data: change(result.data.map(copyData)),
  };
}

function setMissing(data: ColumnData, row: number): void {
  if (Array.isArray(data)) (data as unknown[])[row] = null;
  else (data.codes as number[])[row] = -1;
}

/** A result's rows cut to the first `count`. */
export function firstRows(result: ResultSet, count: number): ResultSet {
  const rows = Math.min(count, result.rowCount);
  return {
    ...withData(result, (data) =>
      data.map((column) =>
        Array.isArray(column)
          ? (column.slice(0, rows) as ColumnData)
          : { codes: column.codes.slice(0, rows), dictionary: column.dictionary },
      ),
    ),
    rowCount: rows,
  };
}

/**
 * Results made from one a visualization fits: missing values in each
 * column in turn, every value of each column missing, a single row, and
 * infinite, negative, and zero values in each number column.
 */
export function variants(result: ResultSet): { name: string; result: ResultSet }[] {
  const out: { name: string; result: ResultSet }[] = [{ name: "as it is", result }];
  const rows = result.rowCount;
  const some = [...new Set([0, Math.floor(rows / 2)])].filter((row) => row < rows);
  result.columns.forEach((column, index) => {
    out.push({
      name: `${column.name} missing in some rows`,
      result: withData(result, (data) => {
        const own = data[index];
        if (own) for (const row of some) setMissing(own, row);
        return data;
      }),
    });
    out.push({
      name: `${column.name} missing in every row`,
      result: withData(result, (data) => {
        const own = data[index];
        if (own) for (let row = 0; row < rows; row++) setMissing(own, row);
        return data;
      }),
    });
    if (column.encoding === "f64" && rows >= 1) {
      out.push({
        name: `${column.name} infinite`,
        result: withData(result, (data) => {
          const own = data[index];
          if (Array.isArray(own)) (own as (number | null)[])[rows - 1] = Number.POSITIVE_INFINITY;
          return data;
        }),
      });
      out.push({
        name: `${column.name} negative and zero`,
        result: withData(result, (data) => {
          const own = data[index];
          if (Array.isArray(own)) {
            const values = own as (number | null)[];
            // Bins a query made start on their grid: below the origin, and at it.
            const { binning } = column;
            values[0] = binning ? binning.origin - binning.width : -Math.abs(values[0] ?? 1) || -1;
            if (rows > 1) values[rows - 1] = binning ? binning.origin : 0;
          }
          return data;
        }),
      });
    }
  });
  out.push({ name: "a single row", result: firstRows(result, 1) });
  return out;
}

/** Draws as `draw` does, and gives undefined where the visualization says it cannot draw this way. */
export async function drawnOrUnsupported<T>(draw: () => Promise<T>): Promise<T | undefined> {
  try {
    return await draw();
  } catch (error) {
    if (isNoviError(error) && error.code === "unsupported") return undefined;
    throw error;
  }
}
