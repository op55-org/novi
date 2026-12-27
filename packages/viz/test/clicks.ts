import {
  binEnd,
  binRange,
  bucketEnd,
  type ClickedGrouping,
  type ClickedValue,
  type ResultColumn,
  type ResultSet,
  valueAt,
} from "@novi/core";
import { type DrawnItem, type ItemTarget, type ProvenanceGroup, referenceOf } from "herceg";
import { createGridModel } from "herceg/grid/model";
import {
  type ChartDrawing,
  clickedValues,
  type GridDrawing,
  gridGroupClick,
  gridModelOptions,
  type PivotDrawing,
  type TileDrawing,
  toHercegTable,
} from "../src/index.ts";
import { originalRow } from "../src/issues.ts";
import { FALSE_LABEL, TRUE_LABEL } from "../src/table.ts";
import {
  fieldOf,
  fieldsOf,
  loneRows,
  NO_NAME,
  type Spec,
  thingNames,
  typedName,
  unseen,
} from "./accounting.ts";
import { isBranching } from "./branches.ts";
import { dayOf } from "./days.ts";
import type { Rect } from "./drawn.ts";
import { isEdged } from "./edges.ts";
import { compareNumbers, rowDigits, sourceResult } from "./numbers.ts";
import type { ItemList } from "./omissions.ts";
import type { DataMark } from "./placed.ts";
import { seriesField, valueFields } from "./placed.ts";
import { channelFields, NONE, placesOf, resultKey, tableKey } from "./prepared.ts";

/**
 * Clicks, held to the rows they stand for. The suite clicks every item
 * each data mark draws: a bar of each place and series, each row of a
 * line, an area, points, candles, a radar and a dial, each slice and
 * stage, each cell of a heatmap, each node of a tree at every level, each
 * flow, each box, each bin the query made. A click is Herceg's target as
 * its guide documents it ("What a clicked item stands for": the groups
 * each kind of item carries, its row where it is one row's, and its
 * rows), built from the table the mark was handed, and read as the page
 * reads it (`clickedValues`).
 *
 * What a click must stand for is the suite's own: the result's rows the
 * item stands for (those holding its values of what places it), each
 * grouping the mark reads that is the same in all of them (a range for a
 * time bucket or a bin, none for the empty group), and the number it shows:
 * one row's value, or the groups it counts (`numberFault`). A row the chart filled in stands for its
 * groupings alone, and an item of rows the result does not hold (a pie's
 * "Other") for nothing. A click that stands for nothing where its rows
 * name values fails, as does one that names other values.
 *
 * A table's cells, a pivot's, and a tile are clicked too: a cell stands
 * for its value, after its row's groupings in a summary; a pivot's cell
 * for its row's and column's groupings, and its value where it is one
 * row's; a tile for the value it shows.
 *
 * Herceg names the field an item of a mark of several value fields shows
 * only by its series key, which its guide calls opaque: such an item's
 * measure may be named or not, and is held to the row where it is.
 */

/** An item a mark draws: what places it, its rows of the mark's table, and its target's parts. */
interface Item {
  /** The fields whose values make the item: its place, its series, its node's path. */
  fields: readonly string[];
  positions: number[];
  groups: ProvenanceGroup[];
  /** The value field it shows, where the mark has several. */
  shows?: string | undefined;
  series?: string | undefined;
  /** For a row's item: every field it reads places it. */
  row?: number | undefined;
  /** An item of every row sharing its `itemKey` value: no one row's, however many share it. */
  keyed?: boolean | undefined;
  /**
   * A Sankey node, the flows in and out of it; a hexagon, the rows near
   * its center; or a link of rows both ways that shows no number of the
   * result's: no grouping says which, so a click names nothing.
   */
  node?: boolean | undefined;
}

/** At most this many items of a mark are clicked, spread over its table. */
const ITEMS = 120;

/**
 * Faults of the clicks on a chart's data marks, and of Herceg's list of
 * the items it drew (`listed`, the suite's third account). Where Herceg
 * lists a mark's items, each is held to the suite's own working-out of
 * what the mark draws (`itemsOf`): its rows are one expected item's rows,
 * it is drawn inside the plot, and a click carrying its key, series, and
 * rows stands for them; an item the suite expects and Herceg does not list
 * fails unless the chart says it cut rows off. The suite clicks items of
 * its own making only for a mark Herceg names unlisted, so the marks it
 * reads its own way are exactly those, and none is skipped by a list of
 * the suite's. Where Herceg refuses a chart's list whole (past its budget
 * of items or rows), every mark is read the suite's own way.
 *
 * Of a mark Herceg does not list (bars too crowded to stand apart), what
 * the suite's model shares with the implementation:
 *
 * | Shared | The suite's own |
 * | --- | --- |
 * | The table handed Herceg and the mark's spec: which fields place, size, color, and name a series or an item (held to the result digit for digit by `prepared.ts`, and row for row by `account`) | Which rows make an item, as Herceg's guide says of each kind (`itemsOf`); the click Herceg would carry for it (`targetOf`); which of the result's rows a row of the table stands for, by the values the two share (`heldRows`); and what the click must name |
 *
 * What is not held: the click Herceg itself carries for such a mark,
 * which only a browser gives; the suite's is made from the guide.
 */
export function chartClickFaults(
  drawing: ChartDrawing,
  marks: readonly DataMark[],
  result: ResultSet,
  listed: ItemList | undefined,
  plot: Rect | undefined,
): string[] {
  const faults: string[] = [];
  const unlisted = new Set((listed?.unlisted ?? []).map((entry) => entry.markId));
  const cutOff = (drawing.issues ?? []).some((issue) => issue.reason === "cut-off");
  // The largest each value axis draws: a part on it too small for any
  // screen is measured against that, whichever mark draws the largest.
  const largestOn = new Map<string, number>();
  for (const { spec, table } of marks) {
    const side = axisOf(spec);
    for (const field of [...valueFields(spec), ...fieldsOf(spec, "value")]) {
      let numbers: ArrayLike<number>;
      try {
        if (table.kind(field) === "category") continue;
        numbers = table.numbers(field);
      } catch {
        continue;
      }
      let most = largestOn.get(side) ?? 0;
      for (let row = 0; row < numbers.length; row++) {
        const one = Math.abs(numbers[row] ?? Number.NaN);
        if (Number.isFinite(one) && one > most) most = one;
      }
      largestOn.set(side, most);
    }
  }
  for (const mark of marks) {
    const id = String(mark.spec.id);
    const index = drawing.options.marks.findIndex(
      (one) => (one as { spec?: { id?: unknown } }).spec?.id === id,
    );
    const items = itemsOf(mark, result.timeZone);
    if (listed !== undefined && !unlisted.has(id)) {
      const own = listed.items.filter((item) => item.markId === id && item.rowTable === "data");
      // Bins Herceg made: the rows each interval its keys name holds.
      const binned = items ?? binsOf(mark, own, drawing, faults);
      if (binned === undefined) {
        faults.push(`Herceg lists ${own.length} items of ${id}, which the suite cannot work out`);
        continue;
      }
      const axis = largestOn.get(axisOf(mark.spec)) ?? 0;
      faults.push(...listedFaults(drawing, mark, index, binned, own, result, plot, cutOff, axis));
      const nodes = listed.items.filter((item) => item.markId === id && item.rowTable === "nodes");
      if (mark.spec.type === "graph") {
        faults.push(...nodeFaults(drawing, mark, index, nodes, result));
      }
      continue;
    }
    if (items === undefined) continue;
    const rowsOf = heldRows(mark, items, result);
    let nothing = 0;
    let wrong = 0;
    let first: string | undefined;
    for (const item of spread(items)) {
      const target = targetOf(mark, index, item);
      const clicked = clickedValues({ target }, { result: sourceResult(result), drawing });
      const fault = clickFault(mark, item, clicked, result, rowsOf);
      if (fault === "nothing") nothing++;
      else if (fault !== undefined) {
        wrong++;
        first ??= `${written(clicked)}: ${fault}`;
      }
    }
    if (nothing > 0) faults.push(`${nothing} clicks on ${id} stand for nothing`);
    if (wrong > 0) {
      faults.push(
        `${wrong} clicks on ${id} stand for other rows than they are drawn from (${first})`,
      );
    }
  }
  return faults;
}

/**
 * Faults of the things a network draws (`nodes`, as Herceg lists them) and
 * of the clicks on them: each thing the links drawn join is there once, and
 * no other but one a row of the result names; and a click on it selects,
 * of every row of the result, exactly those its number counts, the links
 * drawn from it and to it (or where it has none, the rows that name it
 * and nothing it is linked to): said as those of any number of several
 * rows (`countedFault`). Where links count rows there is no such number,
 * and it may select nothing only where neither end those rows share, nor
 * both, would select them alone.
 */
function nodeFaults(
  drawing: ChartDrawing,
  mark: DataMark,
  index: number,
  nodes: readonly DrawnItem[],
  result: ResultSet,
): string[] {
  const { spec, table } = mark;
  const id = String(spec.id);
  const [from, to] = mark.info.dimensions;
  if (from === undefined || to === undefined) return [`${id} says no ends of its links`];
  const built = drawing.options.marks[index] as unknown as { nodes?: DataMark["table"] };
  const named = built.nodes;
  if (named === undefined) return [`${id} hands Herceg no table of its things`];
  // The rows of the result by their ends: those drawn as links, and those that name a thing alone.
  const ends = Array.from({ length: result.rowCount }, (_, row) =>
    [from, to].map((field) => typedName(valueIn(result, field, row))),
  );
  const linked = new Map<string, number[]>();
  const alone = new Map<string, number[]>();
  const note = (rows: readonly number[], own: Map<string, number[]>) => {
    for (const row of rows) {
      for (const name of new Set(ends[row])) {
        if (name !== NO_NAME) own.set(name, [...(own.get(name) ?? []), row]);
      }
    }
  };
  note(
    Array.from({ length: table.length }, (_, row) => originalRow(table, row)),
    linked,
  );
  note(loneRows(spec, named, mark.info, result), alone);
  const things = thingNames(spec, named, [from, to], result);
  const drawn = nodes.map((node) => things[node.rows[0] ?? -1] ?? NO_NAME);
  const names = new Set(ends.flat());
  const missing = [...linked.keys(), ...alone.keys()].filter((name) => !drawn.includes(name));
  const strays = drawn.filter((name) => !names.has(name));
  const faults: string[] = [];
  if (missing.length > 0) faults.push(`${id} draws no thing for ${missing.slice(0, 3).join(", ")}`);
  if (strays.length > 0) {
    faults.push(`${id} draws ${strays.slice(0, 3).join(", ")}, in no row of the result`);
  }
  if (new Set(drawn).size !== drawn.length) faults.push(`${id} draws a thing twice`);
  let wrong = 0;
  let first: string | undefined;
  nodes.forEach((node, at) => {
    const name = drawn[at] ?? NO_NAME;
    const target = {
      kind: "item",
      mark: index,
      markId: id,
      item: node.key,
      row: node.row,
      panel: node.panel,
      box: node.box,
      provenance: { groups: [], condition: null, source: undefined },
      rows: () => ({ table: named, positions: Uint32Array.from(node.rows) }),
    } as unknown as ItemTarget;
    const values = clickedValues({ target }, { result: sourceResult(result), drawing });
    const counted = linked.get(name) ?? alone.get(name) ?? [];
    const picks = (keep: (row: number) => boolean) =>
      JSON.stringify(ends.flatMap((_, row) => (keep(row) ? [row] : [])));
    const want = JSON.stringify(counted);
    const numbered = mark.info.measures.length > 0 && counted.length > 0;
    const fault = numbered ? countedFault(mark, values, new Set(counted), result) : undefined;
    const ok = numbered
      ? fault === undefined
      : values.length > 0
        ? picks((row) => values.every((value) => selects(value, row, result))) === want
        : counted.length === 0 ||
          // Nothing is right where no end, nor both, would do.
          ([[0], [1], [0, 1]] as const).every((parts) => {
            const [one = 0] = counted;
            const shared =
              parts.length > 1 || counted.every((row) => ends[row]?.[parts[0]] === name);
            const same = (row: number) =>
              parts.every((part) => ends[row]?.[part] === ends[one]?.[part]);
            return !shared || picks(same) !== want;
          });
    if (!ok) {
      wrong++;
      const rows = counted.slice(0, 5).join(", ") || "none";
      first ??= `${name}, of rows ${rows}: ${written(values)}${fault ? `, ${fault}` : ""}`;
    }
  });
  if (wrong > 0) faults.push(`${wrong} clicks on things of ${id} select other rows (${first})`);
  return faults;
}

/** The value axis a mark draws along. */
const axisOf = (spec: Spec): string => (typeof spec.axis === "string" ? spec.axis : "left");

/**
 * The size an item draws: its value field's values over its rows, where
 * the mark draws one (the field it shows, a bar's value, a part's size);
 * undefined where it draws none (points, cells, bins Herceg counts).
 */
function sizeOf({ spec, table }: DataMark, item: Item): number | undefined {
  const field =
    item.shows ?? valueFields(spec)[0] ?? fieldOf(spec, "value") ?? fieldOf(spec, "weight");
  if (field === undefined) return undefined;
  try {
    if (table.kind(field) === "category") return undefined;
  } catch {
    return undefined;
  }
  const numbers = table.numbers(field);
  return item.positions.reduce((sum, row) => {
    const one = numbers[row] ?? Number.NaN;
    return Number.isFinite(one) ? sum + Math.abs(one) : sum;
  }, 0);
}

/** Faults of the items Herceg lists of a mark, against those the suite works out. */
function listedFaults(
  drawing: ChartDrawing,
  mark: DataMark,
  index: number,
  items: readonly Item[],
  own: readonly DrawnItem[],
  result: ResultSet,
  plot: Rect | undefined,
  cutOff: boolean,
  axis: number,
): string[] {
  const id = String(mark.spec.id);
  const faults: string[] = [];
  const byRows = new Map<string, Item[]>();
  for (const item of items) {
    const key = JSON.stringify(item.positions);
    byRows.set(key, [...(byRows.get(key) ?? []), item]);
  }
  const matched = new Set<Item>();
  const pairs: { drawn: DrawnItem; item: Item }[] = [];
  let stray = 0;
  let firstStray: string | undefined;
  let outside = 0;
  for (const drawn of own) {
    const value = drawn.kind === "value";
    // A dial of no value is listed too; one of no row stands for nothing.
    if (value && mark.spec.type === "gauge" && items.length === 0) {
      const target = valueTarget(mark, index, drawn);
      const clicked = clickedValues({ target }, { result: sourceResult(result), drawing });
      if (mark.table.length === 0 && clicked.length > 0) {
        faults.push(`a click on the empty ${id} stands for ${written(clicked)}`);
      }
      continue;
    }
    const candidates = value
      ? valuesNamed(drawn, items, drawing)
      : (byRows.get(JSON.stringify(drawn.rows)) ?? []);
    // Of a mark of several value fields, the field its series names.
    const series = drawn.series?.series;
    const item =
      candidates.find((one) => one.shows !== undefined && one.shows === series) ??
      candidates.find((one) => one.shows === undefined) ??
      candidates[0];
    if (item === undefined) {
      stray++;
      firstStray ??= value
        ? `a value of key ${drawn.key}`
        : `a ${drawn.kind} of rows ${drawn.rows.join(", ") || "none"}`;
      continue;
    }
    // Items alike in their rows are told apart by the field shown, where one is.
    const field =
      typeof series === "string"
        ? series
        : series !== null && typeof series === "object" && "field" in series
          ? series.field
          : undefined;
    for (const one of candidates) {
      if (field === undefined || one.shows === undefined || one.shows === field) matched.add(one);
    }
    if (plot !== undefined && !within(drawn.box, plot)) outside++;
    if (drawn.key !== null) pairs.push({ drawn, item });
  }
  if (stray > 0) {
    faults.push(`Herceg lists ${stray} items of ${id} the suite expects none of (${firstStray})`);
  }
  // A part too small for any screen beside the largest of its axis, or of
  // its mark, may be listed or not.
  const sizes = new Map(items.map((item) => [item, sizeOf(mark, item)]));
  const largest = Math.max(axis, ...[...sizes.values()].map((size) => Math.abs(size ?? 0)));
  const missing = items.filter((item) => {
    const size = sizes.get(item);
    return !matched.has(item) && (size === undefined || !unseen(size, largest));
  }).length;
  if (missing > 0 && !cutOff) {
    faults.push(`${missing} items of ${id} the suite expects Herceg does not list`);
  }
  if (outside > 0) faults.push(`Herceg lists ${outside} items of ${id} outside its plot`);
  // A click as the browser gives it: Herceg's key, series, row, and rows,
  // with the groups its guide says the item carries.
  const rowsOf = heldRows(mark, items, result);
  let nothing = 0;
  let wrong = 0;
  let first: string | undefined;
  for (const { drawn, item } of spread(pairs)) {
    const row = drawn.kind === "value" ? item.row : drawn.row;
    const own = {
      kind: "item",
      mark: index,
      markId: id,
      item: drawn.key,
      series: drawn.seriesKey,
      row: drawn.row,
      panel: drawn.panel,
      box: drawn.box,
      provenance: { groups: item.groups, condition: null, source: undefined },
      rows: () => ({ table: mark.table, positions: Uint32Array.from(drawn.rows) }),
    } as unknown as ItemTarget;
    const target = drawn.kind === "value" ? valueTarget(mark, index, drawn) : own;
    const clicked = clickedValues({ target }, { result: sourceResult(result), drawing });
    const fault = clickFault(mark, { ...item, row }, clicked, result, rowsOf);
    if (fault === "nothing") nothing++;
    else if (fault !== undefined) {
      wrong++;
      first ??= `${written(clicked)}: ${fault}`;
    }
  }
  if (nothing > 0) faults.push(`${nothing} clicks on ${id} stand for nothing`);
  if (wrong > 0) {
    faults.push(
      `${wrong} clicks on ${id} stand for other rows than they are drawn from (${first})`,
    );
  }
  return faults;
}

/** The click a browser gives on a radar's or a gauge's value: its key, with no row and no groups. */
const valueTarget = ({ spec, table }: DataMark, index: number, drawn: DrawnItem): ItemTarget =>
  ({
    kind: "item",
    mark: index,
    markId: String(spec.id),
    item: drawn.key,
    panel: drawn.panel,
    box: drawn.box,
    provenance: { groups: [], condition: null },
    rows: () => ({ table, positions: new Uint32Array() }),
  }) as unknown as ItemTarget;

/**
 * The items a listed value may be. Herceg lists a radar's and a gauge's
 * values without their rows, which its key tells apart: a radar's names its
 * series and then its spoke, and a dial has one value.
 */
function valuesNamed(
  drawn: DrawnItem,
  items: readonly Item[],
  drawing: ChartDrawing,
): readonly Item[] {
  const names =
    drawn.key === null
      ? undefined
      : referenceOf("item", drawn.key, drawing.options.marks)?.item.map(String).reverse();
  return items.filter(({ groups }) =>
    groups.every((group, level) => "value" in group && String(group.value) === names?.[level]),
  );
}

/**
 * The bins of a histogram Herceg binned itself, read from the intervals
 * its items' keys name (its guide: an item's key, read by `referenceOf`):
 * each holds the rows whose value is in it, the last closed at its end.
 * A row with a value in no bin listed is a fault.
 */
function binsOf(
  mark: DataMark,
  own: readonly DrawnItem[],
  drawing: ChartDrawing,
  faults: string[],
): Item[] | undefined {
  const x = fieldOf(mark.spec, "x");
  if (mark.spec.type === "hexbin") return hexagonsOf(mark, own, drawing, faults);
  if (mark.spec.type !== "histogram" || x === undefined || !has(mark.table, x)) return undefined;
  const intervals: [number, number][] = [];
  for (const drawn of own) {
    const part =
      drawn.key === null
        ? undefined
        : referenceOf("item", drawn.key, drawing.options.marks)?.item[0];
    if (!Array.isArray(part) || typeof part[0] !== "number" || typeof part[1] !== "number") {
      return undefined;
    }
    intervals.push([part[0], part[1]]);
  }
  const end = Math.max(...intervals.map(([, to]) => to));
  const numbers = mark.table.numbers(x);
  const covered = new Set<number>();
  const items = intervals.map(([from, to]) => {
    const closed = to === end;
    const positions: number[] = [];
    for (let row = 0; row < mark.table.length; row++) {
      const value = numbers[row] ?? Number.NaN;
      if (value >= from && (value < to || (closed && value === to))) {
        positions.push(row);
        covered.add(row);
      }
    }
    return {
      fields: [],
      positions,
      groups: [{ field: x, from, to, ...(closed ? { closed: true as const } : {}) }],
    };
  });
  let astray = 0;
  for (let row = 0; row < mark.table.length; row++) {
    if (Number.isFinite(numbers[row] ?? Number.NaN) && !covered.has(row)) astray++;
  }
  if (astray > 0)
    faults.push(`${astray} rows of ${String(mark.spec.id)} are in no bin Herceg lists`);
  return items;
}

/**
 * The hexagons Herceg counted rows into, read from what its items' keys
 * name (the grid's extent and size, and the hexagon's lattice, column, and
 * row): each holds the rows nearer its center than any other's, measured
 * in hexagons (Herceg's guide, "Hexagonal bins"), and stands for no value
 * of either number, so a click on one names nothing. A row nearer another
 * center than its own, or in no hexagon, is a fault.
 */
function hexagonsOf(
  mark: DataMark,
  own: readonly DrawnItem[],
  drawing: ChartDrawing,
  faults: string[],
): Item[] | undefined {
  const x = fieldOf(mark.spec, "x");
  const y = fieldOf(mark.spec, "y");
  if (x === undefined || y === undefined) return undefined;
  const xs = mark.table.numbers(x);
  const ys = mark.table.numbers(y);
  const hexagons: { column: number; row: number; positions: number[] }[] = [];
  let grid: { x: [number, number]; y: [number, number]; across: number; up: number } | undefined;
  for (const drawn of own) {
    const parts =
      drawn.key === null ? [] : (referenceOf("item", drawn.key, drawing.options.marks)?.item ?? []);
    const [along, upward, across, up, lattice, column, row] = parts as unknown[];
    if (
      !Array.isArray(along) ||
      !Array.isArray(upward) ||
      ![across, up, lattice, column, row].every((part) => typeof part === "number")
    ) {
      return undefined;
    }
    grid = {
      x: along as [number, number],
      y: upward as [number, number],
      across: Number(across),
      up: Number(up),
    };
    // The second lattice's centers stand half a column and half a row on.
    const half = Number(lattice) / 2;
    hexagons.push({
      column: Number(column) + half,
      row: Number(row) + half,
      positions: [...drawn.rows],
    });
  }
  if (grid === undefined) return [];
  const { x: alongEnds, y: upEnds, across, up } = grid;
  const at = (value: number, [low, high]: [number, number], count: number) =>
    high > low ? ((value - low) / (high - low)) * count : 0;
  // Two rows of a lattice stand √3 columns apart, so regular hexagons hold what is nearest.
  const distance = (row: number, centerX: number, centerY: number) => {
    const dx = at(xs[row] ?? 0, alongEnds, across) - centerX;
    const dy = at(ys[row] ?? 0, upEnds, up) - centerY;
    return dx * dx + 3 * dy * dy;
  };
  const covered = new Set<number>();
  let astray = 0;
  for (const hexagon of hexagons) {
    for (const row of hexagon.positions) {
      covered.add(row);
      const mine = distance(row, hexagon.column, hexagon.row);
      const cx = at(xs[row] ?? 0, alongEnds, across);
      const cy = at(ys[row] ?? 0, upEnds, up);
      const nearest = Math.min(
        distance(row, Math.round(cx), Math.round(cy)),
        distance(row, Math.floor(cx) + 0.5, Math.floor(cy) + 0.5),
      );
      if (mine > nearest + 1e-9) astray++;
    }
  }
  if (astray > 0) {
    faults.push(`${astray} rows of ${String(mark.spec.id)} are nearer another hexagon's center`);
  }
  const lost = Array.from({ length: mark.table.length }, (_, row) => row).filter(
    (row) => Number.isFinite(xs[row]) && Number.isFinite(ys[row]) && !covered.has(row),
  ).length;
  if (lost > 0) faults.push(`${lost} rows of ${String(mark.spec.id)} are in no hexagon`);
  return hexagons.map(({ positions }) => ({ fields: [], positions, groups: [], node: true }));
}

/** Whether a listed item's box lies in a plot, within a pixel. */
function within(box: { x: number; y: number; width: number; height: number }, plot: Rect): boolean {
  return (
    box.x >= plot.x0 - 1 &&
    box.y >= plot.y0 - 1 &&
    box.x + box.width <= plot.x1 + 1 &&
    box.y + box.height <= plot.y1 + 1
  );
}

/** Faults of the clicks on a table's cells. */
export function gridClickFaults(drawing: GridDrawing, result: ResultSet): string[] {
  const summary = result.columns.some((column) => column.kind === "aggregation");
  let wrong = 0;
  let first: string | undefined;
  const shown = drawing.columns.filter((column) => !column.hidden);
  for (const row of spread([...Array(result.rowCount).keys()])) {
    for (const { column } of shown) {
      const own = columnOf(result, column);
      if (own === undefined) continue;
      const required = [
        ...(summary
          ? result.columns
              .filter((one) => one.kind === "breakout" && one.name !== column)
              .map((one) => clickedOf(one, valueIn(result, one.name, row), result.timeZone))
          : []),
        clickedOf(own, valueIn(result, column, row), result.timeZone),
      ];
      const clicked = clickedValues({ kind: "cell", row, column }, { result, drawing });
      if (!sameSet(clicked, required)) {
        wrong++;
        first ??= `${written(clicked)} for ${written(required)}`;
      }
    }
  }
  return [
    ...(wrong > 0
      ? [`${wrong} clicks on cells stand for what their cells are not (${first})`]
      : []),
    ...groupClickFaults(drawing, result),
  ];
}

/**
 * Faults of the clicks on a grouped table's group rows, every group open:
 * a group's click stands for its groupings' values, which each row below it
 * holds, and a click on one of its totals for a number of the groups of
 * those rows.
 */
function groupClickFaults(drawing: GridDrawing, result: ResultSet): string[] {
  const by = drawing.groupBy ?? [];
  if (by.length === 0) return [];
  const model = createGridModel(gridModelOptions(drawing, toHercegTable(result)));
  model.expandAll();
  const context = { result, drawing };
  // A row's values of the groupings down to `level`, as a click on its cells names them.
  const held = (row: number, level: number) =>
    by
      .slice(0, level)
      .flatMap((column) =>
        clickedValues({ kind: "cell", row, column }, context).filter(
          (value) => value.column === column,
        ),
      );
  let wrong = 0;
  let first: string | undefined;
  let group: { level: number; values: readonly ClickedValue[] } | undefined;
  /** Every group's row, with the rows of the result below it. */
  const groups: { rowIndex: number; level: number; own: number[] }[] = [];
  const open: { rowIndex: number; level: number; own: number[] }[] = [];
  for (let rowIndex = 0; rowIndex < model.rowCount; rowIndex++) {
    const shown = model.row(rowIndex);
    if (shown.kind === "group") {
      const { level } = shown;
      while ((open.at(-1)?.level ?? -1) >= level) open.pop();
      const each = { rowIndex, level, own: [] };
      open.push(each);
      groups.push(each);
      const click = gridGroupClick(model, { rowIndex, column: "" }, result);
      group = {
        level: shown.level,
        values: click === undefined ? [] : clickedValues(click, context),
      };
      continue;
    }
    if (shown.kind !== "row" || group === undefined) continue;
    const row = model.rowAt(rowIndex);
    for (const each of open) each.own.push(row);
    const own = held(row, group.level);
    if (!sameSet(group.values, own)) {
      wrong++;
      first ??= `${written(group.values)} for ${written(own)}`;
    }
  }
  const dimensions = result.columns.filter((column) => column.role === "dimension");
  for (const { rowIndex, level, own } of spread(groups)) {
    for (const measure of result.columns) {
      const [row = 0] = own;
      if (measure.kind !== "aggregation" || by.slice(0, level).includes(measure.name)) continue;
      const click = gridGroupClick(model, { rowIndex, column: measure.name }, result);
      const clicked = click === undefined ? [] : clickedValues(click, context);
      const named = held(row, level);
      const of = own.map((each) =>
        dimensions.map((column) =>
          clickedOf(column, valueIn(result, column.name, each), result.timeZone),
        ),
      );
      const value = clickedOf(measure, valueIn(result, measure.name, row), result.timeZone);
      // One row that the groupings name in full is its value; any other total, of its groups.
      const full = dimensions.every((column) => by.slice(0, level).includes(column.name));
      const required: ClickedValue =
        own.length === 1 && full
          ? value
          : {
              ...(own.length === 1 && "value" in value ? value : { column: measure.name }),
              of: [...new Map(of.map((one) => [JSON.stringify(one), one])).values()],
              ...(result.truncated ? {} : { whole: true as const }),
            };
      if (!sameSet(clicked, [...named, required])) {
        wrong++;
        first ??= `${written(clicked)} for ${written([...named, required])}`;
      }
    }
  }
  return wrong > 0
    ? [`${wrong} clicks on groups stand for what their rows are not (${first})`]
    : [];
}

/** Faults of the clicks on a pivot's cells. */
export function pivotClickFaults(drawing: PivotDrawing, result: ResultSet): string[] {
  const rows = columnOf(result, drawing.rows);
  const across = columnOf(result, drawing.pivot);
  if (rows === undefined || across === undefined) return [];
  // A cell is named as Herceg's pivot grid holds its keys: booleans by their labels.
  const key = (name: string, row: number) => {
    const value = valueIn(result, name, row);
    return typeof value === "boolean" ? (value ? TRUE_LABEL : FALSE_LABEL) : value;
  };
  const cells = new Map<string, number[]>();
  for (let row = 0; row < result.rowCount; row++) {
    const at = JSON.stringify([key(rows.name, row), key(across.name, row)]);
    cells.set(at, [...(cells.get(at) ?? []), row]);
  }
  let wrong = 0;
  let first: string | undefined;
  for (const own of spread([...cells.values()])) {
    const [row = 0] = own;
    const groupings = [
      clickedOf(rows, valueIn(result, rows.name, row), result.timeZone),
      clickedOf(across, valueIn(result, across.name, row), result.timeZone),
    ];
    for (const { column } of drawing.measures) {
      const measure = columnOf(result, column);
      if (measure === undefined) continue;
      const click = {
        kind: "pivot-cell" as const,
        rows: key(rows.name, row),
        pivot: key(across.name, row),
        measure: column,
      };
      const clicked = clickedValues(click, { result, drawing });
      // A cell of one row stands for that row's value too; one of several says their groups.
      // Two rows of one group are that group, once.
      const groups = own.map((each) =>
        result.columns
          .filter((one) => one.role === "dimension")
          .map((one) => clickedOf(one, valueIn(result, one.name, each), result.timeZone)),
      );
      const of = [...new Map(groups.map((group) => [JSON.stringify(group), group])).values()];
      const grouped = result.columns.some((one) => one.kind !== "raw");
      const required: ClickedValue[] =
        own.length === 1
          ? [...groupings, clickedOf(measure, valueIn(result, column, row), result.timeZone)]
          : grouped || result.truncated
            ? [
                ...groupings,
                {
                  column,
                  of: grouped ? of : [],
                  ...(result.truncated ? {} : { whole: true as const }),
                },
              ]
            : groupings;
      if (!sameSet(clicked, required)) {
        wrong++;
        first ??= `${written(clicked)} for ${written(required)}`;
      }
    }
  }
  return wrong > 0
    ? [`${wrong} clicks on a pivot's cells stand for what their cells are not (${first})`]
    : [];
}

/** Faults of a click on a tile: it stands for the value the tile shows. */
export function tileClickFaults(drawing: TileDrawing, result: ResultSet): string[] {
  const { value } = drawing.tile;
  if (value === null) return [];
  const clicked = clickedValues({ kind: "tile" }, { result, drawing });
  if (clicked.length === 0) return ["a click on the tile stands for nothing"];
  // A bucket's or a bin's start stands for its range; an endless value is carried as none.
  const shows = (one: ClickedValue) =>
    "value" in one
      ? one.value === value || (one.value === null && !Number.isFinite(value))
      : "from" in one &&
        Number(one.from) <= value &&
        (value < Number(one.to) || Number(one.from) === value);
  return clicked.some(shows)
    ? []
    : [`a click on the tile stands for ${written(clicked)}, not the ${value} it shows`];
}

/**
 * The items a mark draws, as Herceg's guide says each kind of item is
 * made: undefined for a mark whose items the suite cannot make (a
 * histogram of bins Herceg chooses).
 */
function itemsOf({ spec, table, info }: DataMark, timeZone: string): Item[] | undefined {
  const own = (field: string | undefined): field is string =>
    field !== undefined && has(table, field);
  const series = seriesField(spec);
  const by = (fields: readonly (string | undefined)[], extra?: Partial<Item>) =>
    groupedItems(table, fields.filter(own), extra);
  // A number or a time places an item where it is finite; a name, always.
  const placed = (field: string | undefined) => (row: number) =>
    !own(field) || table.kind(field) === "category" || finite(table, field, row);
  // A part is drawn where its size, the sum of its rows' values, is above
  // zero; it stands for all its rows.
  const value = fieldOf(spec, "value");
  const sized = (items: Item[]) =>
    !own(value)
      ? items
      : items.filter(
          (item) =>
            item.positions.reduce((sum, row) => {
              const one = table.numbers(value)[row] ?? Number.NaN;
              return Number.isFinite(one) ? sum + one : sum;
            }, 0) > 0,
        );
  // A bar or a bin of no length is drawn as nothing to point at.
  const long = (field: string, row: number) =>
    finite(table, field, row) && table.numbers(field)[row] !== 0;
  switch (String(spec.type)) {
    case "bar": {
      const place = fieldOf(spec, spec.orient === "y" ? "y" : "x");
      const at = placed(place);
      const values = valueFields(spec);
      const [value] = values;
      if (values.length <= 1) {
        return groupedItems(
          table,
          [place, series].filter(own),
          {},
          (row) => at(row) && (value === undefined || long(value, row)),
        );
      }
      // A bar of each value field at each place and series: the field and
      // the series' value are its series.
      return values.flatMap((field) =>
        groupedItems(
          table,
          [place, series].filter(own),
          { shows: field },
          (row) => at(row) && long(field, row),
        ),
      );
    }
    case "histogram": {
      const bins = spec.bins;
      const step =
        bins !== null && typeof bins === "object" ? (bins as { step?: unknown }).step : undefined;
      const start =
        bins !== null && typeof bins === "object" ? (bins as { start?: unknown }).start : undefined;
      const x = fieldOf(spec, "x");
      if (typeof step !== "number" || !own(x)) return undefined;
      // Bins the query made: each row stands in its own.
      const from = typeof start === "number" ? start : 0;
      const numbers = table.numbers(x);
      const weight = fieldOf(spec, "weight");
      const out = new Map<number, number[]>();
      for (let row = 0; row < table.length; row++) {
        const value = numbers[row] ?? Number.NaN;
        if (!Number.isFinite(value)) continue;
        // A weight below zero is left out, and a bin of none is not drawn.
        if (own(weight) && !(finite(table, weight, row) && (table.numbers(weight)[row] ?? 0) > 0)) {
          continue;
        }
        const bin = Math.floor((value - from) / step + 1e-9);
        out.set(bin, [...(out.get(bin) ?? []), row]);
      }
      return [...out].map(([bin, positions]) => ({
        fields: [],
        positions,
        groups: [{ field: x, from: from + bin * step, to: from + (bin + 1) * step }],
      }));
    }
    case "hexbin":
      // Which hexagon holds a row, its items' keys say (`hexagonsOf`).
      return undefined;
    case "pie":
    case "funnel":
      return sized(by([fieldOf(spec, "category")]));
    case "heatmap": {
      const color = fieldOf(spec, "color");
      // A cell between edges is a row of the table, whose edges are its places.
      if (isEdged(spec)) {
        return Array.from({ length: table.length }, (_, row) => ({
          fields: [],
          positions: [row],
          groups: [],
          row,
        }));
      }
      const drawn = (row: number) => !own(color) || finite(table, color, row);
      const date = fieldOf(spec, "date");
      if (own(date)) {
        // A calendar's cell is a day of the chart's zone, which carries no
        // groups (the guide, "Interaction"), only its rows.
        const times = table.numbers(date);
        const days = new Map<number, number[]>();
        for (let row = 0; row < table.length; row++) {
          if (!drawn(row) || !finite(table, date, row)) continue;
          const day = dayOf(times[row] ?? Number.NaN, timeZone);
          days.set(day, [...(days.get(day) ?? []), row]);
        }
        return [...days.values()].map((positions) => ({
          fields: [date],
          positions,
          groups: [],
          row: positions.length === 1 ? positions[0] : undefined,
        }));
      }
      return groupedItems(table, [fieldOf(spec, "x"), fieldOf(spec, "y")].filter(own), {}, drawn);
    }
    case "geoshape":
      // A region for each row, one with no number among them, drawn as the ground is.
      return Array.from({ length: table.length }, (_, row) => ({
        fields: [fieldOf(spec, "labelField")].filter(own),
        positions: [row],
        groups: [],
        row,
      }));
    case "boxplot":
    case "violin": {
      // A box, or a violin, counts the rows with a value of what it measures.
      const measured = fieldOf(spec, "y");
      return groupedItems(
        table,
        [fieldOf(spec, "x"), series].filter(own),
        {},
        (row) => !own(measured) || finite(table, measured, row),
      );
    }
    case "sankey": {
      // Each flow, and each node: the flows in and out of it.
      const from = fieldOf(spec, "source");
      const to = fieldOf(spec, "target");
      const flows = by([from, to]);
      if (!own(from) || !own(to)) return flows;
      const nodes = new Map<string, number[]>();
      for (let row = 0; row < table.length; row++) {
        for (const name of new Set([tableKey(table, from, row), tableKey(table, to, row)])) {
          nodes.set(name, [...(nodes.get(name) ?? []), row]);
        }
      }
      return [
        ...flows,
        ...[...nodes.values()].map((positions) => ({
          fields: [],
          positions,
          groups: [],
          node: true,
        })),
      ];
    }
    case "graph": {
      // A link: the rows from one thing to another, or without arrows, the
      // rows either way. The things are clicked apart (`nodeFaults`).
      const from = fieldOf(spec, "source");
      const to = fieldOf(spec, "target");
      if (!own(from) || !own(to)) return [];
      const links = new Map<string, { positions: number[]; ways: Set<string> }>();
      for (let row = 0; row < table.length; row++) {
        const ends = [tableKey(table, from, row), tableKey(table, to, row)];
        if (ends.includes(NONE)) continue;
        if (own(value) && !((table.numbers(value)[row] ?? Number.NaN) > 0)) continue;
        const way = JSON.stringify(ends);
        const key = spec.directed === true ? way : JSON.stringify([...ends].sort());
        const link = links.get(key) ?? { positions: [], ways: new Set() };
        link.positions.push(row);
        link.ways.add(way);
        links.set(key, link);
      }
      // Of rows both ways no grouping says which, but the groups of a number.
      return [...links.values()].map(({ positions, ways }) => ({
        fields: [from, to],
        positions,
        groups: [],
        node: ways.size > 1 && info.measures.length === 0,
      }));
    }
    case "waterfall": {
      // A step's body for each row the mark is handed, a total's too,
      // whose amount Herceg ignores (its guide, "Marks", Waterfalls: a
      // click selects the step's row).
      const x = fieldOf(spec, "x");
      return groupedItems(table, [x].filter(own), {}).map((item) => ({
        ...item,
        row: item.positions[0],
      }));
    }
    case "radar": {
      // A retained spoke is one row, a sum names their common place.
      const value = fieldOf(spec, "value");
      return groupedItems(table, [fieldOf(spec, "category"), series].filter(own), {}, (row) =>
        value === undefined ? true : finite(table, value, row),
      );
    }
    case "treemap":
    case "sunburst": {
      // A node at each level: each level's field at its name, from the top.
      const path = fieldsOf(spec, "path").filter(own);
      return path.flatMap((_, depth) => sized(groupedItems(table, path.slice(0, depth + 1))));
    }
    default: {
      // A row of a mark with `itemKey`: every row sharing its value, named
      // by it. Any other item is a row: no groups, its row. A row is drawn
      // where each number or time it is placed or sized by is finite.
      const fields = readFields(spec).filter(own);
      const drawn = (row: number) =>
        fields.every((field) => table.kind(field) === "category" || finite(table, field, row));
      const key = typeof spec.itemKey === "string" && own(spec.itemKey) ? spec.itemKey : undefined;
      if (key !== undefined) return groupedItems(table, [key], { keyed: true }, drawn);
      // A line's or area's observation of each value field it draws: a row
      // missing one draws the others.
      const values = valueFields(spec).filter(own);
      if ((spec.type === "line" || spec.type === "area") && values.length > 1) {
        const others = fields.filter((field) => !values.includes(field));
        const at = (row: number) =>
          others.every((field) => table.kind(field) === "category" || finite(table, field, row));
        return values.flatMap((field) => {
          const items: Item[] = [];
          for (let row = 0; row < table.length; row++) {
            if (!at(row) || !finite(table, field, row)) continue;
            items.push({ fields: others, positions: [row], groups: [], row, shows: field });
          }
          return items;
        });
      }
      const items: Item[] = [];
      for (let row = 0; row < table.length; row++) {
        if (!drawn(row)) continue;
        items.push({
          fields,
          positions: [row],
          groups: [],
          row,
          series: own(series) ? String(table.value(series, row)) : undefined,
        });
      }
      return items;
    }
  }
}

/** Items of a table's rows grouped by fields, each carrying its fields' values as groups. */
function groupedItems(
  table: DataMark["table"],
  fields: readonly string[],
  extra: Partial<Item> = {},
  drawn: (row: number) => boolean = () => true,
): Item[] {
  const out = new Map<string, number[]>();
  for (let row = 0; row < table.length; row++) {
    if (!drawn(row)) continue;
    const key = JSON.stringify(fields.map((field) => tableKey(table, field, row)));
    out.set(key, [...(out.get(key) ?? []), row]);
  }
  return [...out.values()].map((positions) => {
    const [row = 0] = positions;
    return {
      fields,
      positions,
      groups: fields.map((field) => groupOf(table, field, row)),
      row: positions.length === 1 ? row : undefined,
      ...extra,
    };
  });
}

/** A field's value at a row as an item's group: a time marked as one. */
function groupOf(table: DataMark["table"], field: string, row: number): ProvenanceGroup {
  const value = table.value(field, row);
  const own = typeof value === "number" && Number.isNaN(value) ? null : value;
  return table.kind(field) === "time" ? { field, value: own, time: true } : { field, value: own };
}

/** The target Herceg's click gives for an item, as its guide describes one. */
function targetOf(mark: DataMark, index: number, item: Item): ItemTarget {
  const { table } = mark;
  const target = {
    kind: "item",
    mark: index,
    markId: String(mark.spec.id),
    item: JSON.stringify([item.fields, item.positions[0], item.shows]),
    series: item.series,
    row: item.row,
    panel: "",
    box: { x: 0, y: 0, width: 0, height: 0 },
    provenance: { groups: item.groups, condition: null, source: undefined },
    rows: () => ({ table, positions: Uint32Array.from(item.positions) }),
  };
  return target as unknown as ItemTarget;
}

/**
 * The rows of the result a mark draws: each of its table's rows holds the
 * result's rows alike in every field the mark reads (none for a row the
 * chart filled in, or one the result does not hold, such as a pie's
 * "Other"); `rows` maps each table row to them, and `drawn` holds those
 * of every item drawn.
 */
function heldRows(
  { spec, table, info }: DataMark,
  items: readonly Item[],
  result: ResultSet,
): {
  rows: (table: number) => number[];
  drawn: ReadonlyMap<string | undefined, ReadonlySet<number>>;
  read: string[];
} {
  const read = readFields(spec).filter(
    (field) => has(table, field) && columnOf(result, field) !== undefined,
  );
  // A position of the table is the result's rows holding its values of
  // every column the two share: its own row where the table carries
  // what tells rows apart (a point is its row, whatever else is there).
  const shared = [
    ...new Set([
      ...read,
      ...result.columns.map((column) => column.name).filter((field) => has(table, field)),
    ]),
  ].filter(
    (field) =>
      !info.members || result.columns.find((column) => column.name === field)?.role === "dimension",
  );
  // A calendar's sum of a day's rows holds the day, not any row's time, and a
  // region's the country, not any row's name for it.
  const placeOf = info.members ? placesOf(spec, result.timeZone) : (_: string, key: string) => key;
  const index = new Map<string, number[]>();
  for (let row = 0; row < result.rowCount; row++) {
    const key = JSON.stringify(
      shared.map((field) => placeOf(field, resultKey(valueIn(result, field, row)))),
    );
    index.set(key, [...(index.get(key) ?? []), row]);
  }
  const rows = (position: number) =>
    info.filled?.[position] === 1
      ? []
      : isEdged(spec) || isBranching(spec, info)
        ? // The rows a cell's edges or a group hold, which `preparedFaults` holds these to.
          [...(info.members?.[position] ?? [])]
        : (index.get(
            JSON.stringify(shared.map((field) => placeOf(field, tableKey(table, field, position)))),
          ) ?? []);
  // The rows drawn of each value field a mark draws apart, or of all.
  const drawn = new Map<string | undefined, Set<number>>();
  const x = fieldOf(spec, "x");
  if (spec.type === "histogram" && x !== undefined) {
    // Bins the query made: every row with a value stands in one.
    const own = new Set<number>();
    drawn.set(undefined, own);
    for (let row = 0; row < result.rowCount; row++) {
      const value = valueIn(result, x, row);
      if (typeof value === "number" && Number.isFinite(value)) own.add(row);
    }
  } else {
    for (const item of items) {
      const own = drawn.get(item.shows) ?? new Set<number>();
      drawn.set(item.shows, own);
      for (const position of item.positions) for (const row of rows(position)) own.add(row);
    }
  }
  return { rows, drawn, read };
}

/**
 * What is wrong with a click on an item, worked out from the result:
 * undefined where the click stands for the item's rows. Among the rows
 * the mark draws, those its values select (a value, or a range holding
 * a time bucket's or a bin's start) are the item's rows: each grouping it
 * names holds for all of them, and together they leave out no other. A
 * measure it names is its one row's value, and an item of one row of a
 * mark that shows one measure names it. An item of a row the chart filled
 * in names the groupings that row holds; one of rows the result does not
 * hold names nothing.
 */
function clickFault(
  mark: DataMark,
  item: Item,
  clicked: readonly ClickedValue[],
  result: ResultSet,
  held: ReturnType<typeof heldRows>,
): string | "nothing" | undefined {
  const { spec, table, info } = mark;
  // What the click names, and the number it says the groups of.
  const named = clicked.filter((value) => "value" in value || "from" in value);
  if (item.node === true) {
    return clicked.length === 0
      ? undefined
      : `it names ${written(clicked)}, which no grouping of its rows says`;
  }
  const filled = item.positions.filter((position) => info.filled?.[position] === 1);
  // A bin the query made: the item's rows are the result's in its range.
  const interval = item.groups.find(
    (group): group is Extract<ProvenanceGroup, { from: number }> => "from" in group,
  );
  const rows = new Set<number>();
  const drawn = held.drawn.get(item.shows) ?? new Set<number>();
  if (interval !== undefined) {
    for (const row of drawn) {
      const value = valueIn(result, interval.field, row);
      const closed = "closed" in interval && interval.closed === true;
      if (
        typeof value === "number" &&
        value >= interval.from &&
        (value < interval.to || (closed && value === interval.to))
      ) {
        rows.add(row);
      }
    }
  } else {
    for (const position of item.positions) for (const row of held.rows(position)) rows.add(row);
  }
  // A country its rows write two ways is no one value of its column: a click
  // names none, and says the rows of both.
  const region = spec.type === "geoshape" ? fieldOf(spec, "labelField") : undefined;
  if (region !== undefined) {
    const written = new Set([...rows].map((row) => resultKey(valueIn(result, region, row))));
    if (written.size > 1) {
      return named.length === 0
        ? numberFault(mark, clicked, rows, result)
        : "a country written two ways names one of them";
    }
  }
  const unheld = item.positions.length - filled.length > 0 && rows.size === 0;
  if (unheld) return clicked.length === 0 ? undefined : `its rows are none of the result's`;
  // Rows both ways between two things, and a cell of several rows of a
  // summary, are of groups no axis or end may tell from others: those of
  // the number are said, and of a cell that counts rows, which has none,
  // the bins they share, or nothing where it is of several.
  const summary = result.columns.some((column) => column.kind === "aggregation");
  if (rows.size > 1 && (spec.type === "graph" || (isEdged(spec) && summary))) {
    if (info.measures.length > 0) return countedFault(mark, clicked, rows, result);
    if (clicked.length === 0 && info.dimensions.some((name) => !isShared(name, rows, result))) {
      return undefined;
    }
  }
  // A range is where the rows' values lie, a grouping of them whatever its
  // column, as is the one number a cell stands at along an axis.
  const measured = (value: ClickedValue) =>
    !("from" in value) &&
    columnOf(result, value.column)?.role === "measure" &&
    !(isEdged(spec) && info.dimensions.includes(value.column));
  const groupings = named.filter((value) => !measured(value));
  if (filled.length > 0 && rows.size === 0) {
    // A row filled in: the groupings it holds, as the result holds them (a
    // period with no rows names its place); a name no row of the result
    // holds (a total the chart added) is no grouping of the result's.
    const want = held.read.flatMap((field) => {
      const column = columnOf(result, field);
      if (column === undefined || column.role !== "dimension") return [];
      const [position = 0] = filled;
      const key = tableKey(table, field, position);
      const named =
        table.kind(field) !== "category" ||
        Array.from({ length: result.rowCount }, (_, row) => row).some(
          (row) => resultKey(valueIn(result, field, row)) === key,
        );
      if (!named) return [];
      return [
        clickedOf(
          column,
          asResult(column, result, tableKey(table, field, position)),
          result.timeZone,
        ),
      ];
    });
    if (clicked.length === 0 && want.length > 0) return "nothing";
    const strays = named.filter((value) => !want.some((one) => same(one, value)));
    if (strays.length > 0 || want.some((one) => !named.some((value) => same(one, value)))) {
      return `a row filled in holds ${written(want)}`;
    }
    // Its number is of no group of the result's.
    return clicked.every((value) => !("of" in value) || value.of?.length === 0)
      ? undefined
      : "a row filled in says the groups of its number";
  }
  if (
    interval === undefined &&
    item.positions.length === 1 &&
    rows.size === 1 &&
    !item.keyed &&
    !filled.length &&
    (spec.type === "geopoint" || spec.type === "radar")
  ) {
    for (const column of result.columns.filter((column) => column.role === "dimension")) {
      if (!clicked.some((value) => value.column === column.name))
        return `a single row lost its ${column.name} grouping`;
    }
  }
  // Each grouping named holds for every row of the item.
  for (const value of groupings) {
    if (![...rows].every((row) => selects(value, row, result))) {
      return `not every row it is drawn from holds ${written([value])}`;
    }
  }
  // Together they select no row the mark draws besides the item's, but
  // rows no grouping tells apart from one of its own (a group on two rows).
  const groupingColumns = result.columns.filter((column) => column.role === "dimension");
  const alike = (row: number) =>
    [...rows].some((own) =>
      groupingColumns.every(
        (column) =>
          resultKey(valueIn(result, column.name, row)) ===
          resultKey(valueIn(result, column.name, own)),
      ),
    );
  const others = [...drawn].filter(
    (row) =>
      !rows.has(row) && groupings.every((value) => selects(value, row, result)) && !alike(row),
  );
  if (others.length > 0)
    return groupings.length === 0 ? "nothing" : `it selects ${others.length} rows more`;
  // A measure named is its one row's value; one shown alone is named.
  // Rows alike in every field it reads hold one value of each.
  const single = item.positions.length === 1 && (info.members ? rows.size === 1 : rows.size > 0);
  for (const value of named.filter(measured)) {
    if (!single || ![...rows].every((row) => selects(value, row, result))) {
      return `${written([value])} is no one row's value of it`;
    }
  }
  if (single && item.shows === undefined && item.keyed !== true) {
    // A cell between edges shows its row's amount where that is one of a summary.
    const values = isEdged(spec) && summary ? fieldsOf(spec, "color") : valueFieldsOf(spec);
    const shown = values.filter((field) => columnOf(result, field)?.role === "measure");
    const [only] = shown;
    if (
      shown.length === 1 &&
      only !== undefined &&
      !clicked.some((value) => value.column === only)
    ) {
      return `it does not name the ${only} it shows`;
    }
  }
  return numberFault(mark, clicked, rows, result);
}

/** Whether a field holds one value in all of some rows. */
const isShared = (field: string, rows: ReadonlySet<number>, result: ResultSet): boolean =>
  new Set([...rows].map((row) => resultKey(valueIn(result, field, row)))).size <= 1;

/**
 * What is wrong with a click on a number of rows whatever its mark places
 * them by may not tell from others: it names each of the mark's groupings
 * they share and nothing they do not all hold, and says the groups the
 * number counts (`numberFault`).
 */
function countedFault(
  mark: DataMark,
  clicked: readonly ClickedValue[],
  rows: ReadonlySet<number>,
  result: ResultSet,
): string | undefined {
  const named = clicked.filter((value) => "value" in value || "from" in value);
  for (const value of named) {
    if (![...rows].every((row) => selects(value, row, result))) {
      return `not every row it is drawn from holds ${written([value])}`;
    }
    if (rows.size > 1 && mark.info.measures.includes(value.column)) {
      return `${written([value])} is no one row's value of it`;
    }
  }
  const lost = mark.info.dimensions.find(
    (name) => isShared(name, rows, result) && !named.some((value) => value.column === name),
  );
  if (lost !== undefined) return `it does not name the ${lost} its rows share`;
  return numberFault(mark, clicked, rows, result);
}

/**
 * What is wrong with what a click says of the groups its number counts: a
 * number of a summary's rows is of theirs, no more and no fewer, said by the
 * values of all their groupings, unless the click names those of its one
 * row already; and it is of every group the click's other values name
 * (`whole`) exactly where no other row with a number holds them, of a result
 * that was not cut. Of rows that are no groups, a number says only that
 * others hold the same.
 */
function numberFault(
  { info }: DataMark,
  clicked: readonly ClickedValue[],
  rows: ReadonlySet<number>,
  result: ResultSet,
): string | undefined {
  const [only, ...others] = info.measures;
  if (only === undefined || rows.size === 0) return undefined;
  const numbers = clicked.filter((value) => "of" in value && value.of !== undefined);
  const [number] = numbers;
  const said = number !== undefined && "of" in number ? number : undefined;
  if (numbers.length > 1 || (said !== undefined && !info.measures.includes(said.column))) {
    return `it says the groups of ${written(numbers)}`;
  }
  // Which of several measures an item shows may not be known (`Item.shows`).
  if (said === undefined && others.length > 0) return undefined;
  const measure = said?.column ?? only;
  const named = clicked.filter((value) => "value" in value || "from" in value);
  const grouped = result.columns.some((column) => column.kind !== "raw");
  const groupOf = (row: number) =>
    result.columns
      .filter((column) => column.role === "dimension")
      .map((column) => clickedOf(column, valueIn(result, column.name, row), result.timeZone));
  const whole =
    !result.truncated &&
    !Array.from({ length: result.rowCount }, (_, row) => row).some(
      (row) =>
        !rows.has(row) &&
        valueIn(result, measure, row) !== null &&
        named.every((value) => selects(value, row, result)),
    );
  if (!grouped) {
    return whole === (said === undefined) || rows.size === 1
      ? undefined
      : "it does not say whether its rows are all that hold its values";
  }
  const key = (group: readonly unknown[]) =>
    JSON.stringify(group.map((one) => JSON.stringify(one)).sort());
  const own = new Set([...rows].map((row) => key(groupOf(row))));
  if (said === undefined) {
    const [row = 0] = rows;
    const says = named.map((value) => JSON.stringify(value));
    return own.size === 1 && groupOf(row).every((one) => says.includes(JSON.stringify(one)))
      ? undefined
      : `it does not say which groups its ${measure} counts`;
  }
  const given = new Set((said.of ?? []).map(key));
  if (given.size !== own.size || [...own].some((group) => !given.has(group))) {
    return `it says ${given.size} groups of the ${own.size} its ${measure} counts`;
  }
  return whole === (said.whole === true) ? undefined : "it says others hold its values wrongly";
}

/**
 * Whether a row holds what a clicked value names: the value, or a start
 * within its range, compared as the result holds them. A number the result
 * carries as its digits is named by those, never by the double a drawing
 * places it at, which can stand for another. A click carries an endless
 * number as none, as JSON has no other way to.
 */
function selects(value: ClickedValue, row: number, result: ResultSet): boolean {
  const held = valueIn(result, value.column, row);
  const own = typeof held === "number" && !Number.isFinite(held) ? null : held;
  const digits = rowDigits(result, value.column, row);
  if ("value" in value) {
    if (digits !== undefined) return digits === value.value;
    return resultKey(own) === resultKey(value.value);
  }
  if (typeof own !== "number" || !("from" in value)) return false;
  const [start, end] = [value.from, value.to].map((edge) => compareNumbers(digits ?? own, edge));
  if (start === undefined || end === undefined || !(start >= 0)) return false;
  return end < 0 || (value.closed === true && end === 0);
}

/** The fields a mark reads: those its channels place, size, or color by, and its rows' `itemKey`. */
function readFields(spec: Spec): string[] {
  const key = typeof spec.itemKey === "string" ? [spec.itemKey] : [];
  return [...new Set([...channelFields(spec), ...key])];
}

/** The fields a mark's items show as values, where it shows one; a row's item, every measure it reads. */
function valueFieldsOf(spec: Spec): string[] {
  switch (String(spec.type)) {
    case "bar":
    case "line":
    case "area":
      return valueFields(spec);
    case "heatmap":
      // A cell between edges shows what its rows add up to, as a bin does.
      return isEdged(spec) ? [] : fieldsOf(spec, "color");
    case "boxplot":
    case "violin":
    case "histogram":
    case "hexbin":
      // A box's statistics, a violin's density, and a bin's count are no row's value.
      return [];
    case "pie":
    case "funnel":
    case "treemap":
    case "sunburst":
    case "sankey":
    case "graph":
    case "radar":
    case "gauge":
      return fieldsOf(spec, "value");
    case "segment":
      return fieldsOf(spec, "x");
    default:
      return channelFields(spec);
  }
}

/**
 * A value of a column as a click names it: a range for a time bucket or a
 * bin. A bucket's and a bin's extent are core's (`bucketEnd`, `binRange`),
 * which the suite takes as their definition rather than restate: the
 * query library's filters and the compiler read the same, core's own tests
 * hold them against the engines, and the server's click oracle
 * (`apps/server/test/chart-clicks.test.ts`) follows each click to the rows
 * its SQL selects by an arithmetic of its own. Here the suite holds the
 * click to the bucket or bin its row is in.
 */
function clickedOf(
  column: ResultColumn,
  value: string | number | boolean | null,
  timeZone: string,
): ClickedGrouping {
  if (typeof value === "number" && column.unit !== undefined) {
    return { column: column.name, from: value, to: bucketEnd(value, column.unit, timeZone) };
  }
  if (typeof value === "number" && column.binning !== undefined) {
    const range = binRange(value, column.binning, column.baseType);
    return {
      column: column.name,
      from: range?.from ?? value,
      to: range?.to ?? binEnd(value, column.binning),
    };
  }
  return { column: column.name, value };
}

/** A key of a table's value, as the result holds it: the result's own value of that key. */
function asResult(
  column: ResultColumn,
  result: ResultSet,
  key: string,
): string | number | boolean | null {
  if (key === NONE) return null;
  for (let row = 0; row < result.rowCount; row++) {
    const value = valueIn(result, column.name, row);
    if (resultKey(value) === key) return value;
  }
  const number = Number(key);
  return column.baseType === "string" || !Number.isFinite(number) ? key : number;
}

function columnOf(result: ResultSet, name: string): ResultColumn | undefined {
  return result.columns.find((column) => column.name === name);
}

function valueIn(result: ResultSet, name: string, row: number): string | number | boolean | null {
  const data = result.data[result.columns.findIndex((column) => column.name === name)];
  if (data === undefined) return null;
  const value = valueAt(data, row);
  return typeof value === "number" && Number.isNaN(value) ? null : value;
}

function has(table: DataMark["table"], field: string): boolean {
  try {
    table.kind(field);
    return true;
  } catch {
    return false;
  }
}

function finite(table: DataMark["table"], field: string, row: number): boolean {
  try {
    return Number.isFinite(table.numbers(field)[row] ?? Number.NaN);
  } catch {
    return false;
  }
}

/** At most `ITEMS` of a list, spread over it: the first, the last, and evenly between. */
function spread<T>(items: readonly T[]): T[] {
  if (items.length <= ITEMS) return [...items];
  const step = (items.length - 1) / (ITEMS - 1);
  return [...Array(ITEMS).keys()].flatMap((index) => {
    const item = items[Math.round(index * step)];
    return item === undefined ? [] : [item];
  });
}

function same(a: ClickedValue, b: ClickedValue): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

function sameSet(a: readonly ClickedValue[], b: readonly ClickedValue[]): boolean {
  return a.length === b.length && a.every((one) => b.some((other) => same(one, other)));
}

/** Clicked values as a fault writes them. */
function written(values: readonly ClickedValue[]): string {
  return values.length === 0
    ? "nothing"
    : values
        .map((one) =>
          "value" in one
            ? `${one.column} ${String(one.value)}`
            : "from" in one
              ? `${one.column} ${one.from}–${one.to}`
              : `${one.column} of ${one.of.length} groups`,
        )
        .join(", ");
}
