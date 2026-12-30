import type { ResultSet } from "@novi/core";
import { type ChartConfig, renderToSVG } from "herceg";
import { type ChartDrawing, columnNamed, EMPTY, type StoredSettings } from "../src/index.ts";
import type { HercegTable } from "../src/table.ts";
import { OTHER } from "../src/visualizations/pie/implementation.ts";
import {
  aggregatedField,
  fieldOf,
  fieldsOf,
  flowing,
  isOwnSpans,
  isSpans,
  type Spec,
} from "./accounting.ts";
import { addsUp } from "./adds.ts";
import { branchRows, isBranching } from "./branches.ts";
import { comparedOf } from "./compared.ts";
import { dayOf } from "./days.ts";
import { type DrawingRead, decoded, type Writing } from "./drawn.ts";
import { edgedRows, isEdged } from "./edges.ts";
import { amountIn, apart, rowSum, sumTexts } from "./numbers.ts";
import {
  columnOf,
  type DataMark,
  keyOf,
  type Naming,
  pairedBy,
  rowValue,
  seriesField,
  valueFields,
  waterfallRoles,
} from "./placed.ts";
import { channelFields } from "./prepared.ts";
import { tooltipFields } from "./roles.ts";
import { asSegments } from "./spans.ts";
import { writeInstant } from "./written.ts";

/**
 * The words a chart writes of its values and categories, read from what
 * Herceg draws and held to the result through each column's display:
 * every name a category axis writes is a place's, in the order the
 * settings ask for (the result's, rising, falling); every number written
 * on the marks (a bar's value, a slice's total, a stage's amount and
 * share, a dial's reading) is a row's value, to the digits written; every
 * name written on them is a part's; and each tooltip Herceg writes for a
 * bar, a line's point, or a point names its row and says its value. A
 * text that matches no row is a fault, never a reason to read the drawing
 * another way.
 */

/** A number as a drawing writes it ("1.5M", "−3", "45%", "1,200"), and half its last digit. */
export function writtenNumber(text: string): { value: number; half: number } | undefined {
  const plain = text
    .trim()
    .replaceAll("−", "-")
    .replace(/^[-+]?[$€£¥]/, (sign) => sign.slice(0, -1));
  // A change is written with its sign ("+1,260"), as a waterfall writes a step.
  const match = /^([-+]?)(\d{1,3}(?:,\d{3})+|\d+)(?:\.(\d+))?\s?([KMBT%]?)$/.exec(plain);
  if (!match) return undefined;
  const scale = { "": 1, K: 1e3, M: 1e6, B: 1e9, T: 1e12, "%": 0.01 }[match[4] ?? ""] ?? 1;
  const decimals = match[3]?.length ?? 0;
  const digits = Number(`${match[2]?.replaceAll(",", "")}.${match[3] ?? "0"}`);
  return {
    value: (match[1] === "-" ? -1 : 1) * digits * scale,
    half: 0.5 * 10 ** -decimals * scale,
  };
}

/**
 * The totals a waterfall carries, by Herceg's rule (its guide, "Marks",
 * Waterfalls) along the steps in the result's order, of the roles the
 * suite reads (`waterfallRoles`): from zero, a relative step adding its
 * amount, an absolute one setting the total to it, a total leaving it;
 * each step's total after it, and a total the mark adds the total so far.
 */
function balances(spec: Spec, result: ResultSet, stored: StoredSettings): number[] {
  const y = fieldOf(spec, "y");
  if (y === undefined || columnNamed(result.columns, y) === undefined) return [];
  const { roles, added } = waterfallRoles(spec, result, stored);
  const out: number[] = [];
  let total = 0;
  for (let row = 0; row < result.rowCount; row++) {
    const amount = rowValue(result, y, row);
    const role = roles[row];
    if (role === "total") {
      out.push(total);
      continue;
    }
    if (typeof amount !== "number" || !Number.isFinite(amount) || role === undefined) continue;
    if (role === "absolute") total = amount;
    else if (role === "relative") total += amount;
    out.push(total);
  }
  if (added) out.push(total);
  return out;
}

/**
 * Whether a number written stands for a value: within half its last digit,
 * and a hair. A format may round, but never to zero for a value that is
 * not, nor to the other side of zero: those are faults at any tolerance.
 */
export function says(written: { value: number; half: number }, value: number): boolean {
  if (value !== 0 && written.value === 0) return false;
  if (Math.sign(written.value) * Math.sign(value) < 0) return false;
  return Math.abs(written.value - value) <= written.half * (1 + 1e-9) + Math.abs(value) * 1e-12;
}

/** Whether what is written is `name`: in full, or cut with "…", at its end or in its middle. */
export function names(text: string, name: string): boolean {
  if (text === name) return true;
  // A name may hold a "…" of its own: any of them can be the cut.
  return [...text.matchAll(/…/g)].some(({ index }) => {
    const [start, end] = [text.slice(0, index), text.slice(index + 1)];
    return name.length >= start.length + end.length && name.startsWith(start) && name.endsWith(end);
  });
}

/** The result's column a field of a mark's own holds the keys of, row for row: the names an axis writes shorter. */
function standsFor(table: HercegTable, field: string, result: ResultSet): string | undefined {
  if (columnNamed(result.columns, field) !== undefined) return field;
  return table
    .fields()
    .filter((name) => columnNamed(result.columns, name) !== undefined)
    .find((name) =>
      Array.from({ length: table.length }, (_, row) => row).every(
        (row) => String(table.value(name, row)) === String(table.value(field, row)),
      ),
    );
}

/** The category axes a mark stands on: each field, and whether its axis runs down the side. */
function categoryAxes(mark: DataMark, result: ResultSet): { field: string; side: boolean }[] {
  const { spec, table } = mark;
  const categorical = (field: string | undefined) => {
    if (field === undefined) return false;
    try {
      return table.kind(field) === "category";
    } catch {
      return false;
    }
  };
  const out: { field: string; side: boolean }[] = [];
  const type = String(spec.type);
  if (["bar", "line", "area", "point"].includes(type)) {
    const side = spec.orient === "y";
    const field = fieldOf(spec, side ? "y" : "x");
    if (field !== undefined && categorical(field)) out.push({ field, side });
  } else if (isSpans(spec)) {
    const field = fieldOf(spec, "y");
    if (field !== undefined && categorical(field)) {
      out.push({ field: standsFor(table, field, result) ?? field, side: true });
    }
  } else if (type === "heatmap" || type === "boxplot" || type === "violin") {
    const x = fieldOf(spec, "x");
    const y = fieldOf(spec, "y");
    if (x !== undefined && categorical(x)) out.push({ field: x, side: false });
    if (type === "heatmap" && y !== undefined && categorical(y)) out.push({ field: y, side: true });
  }
  return out;
}

/**
 * The ticks an axis writes: below the plot, flat or turned, or down its
 * left side, where only the axis' title is turned; one broken at a blank
 * into lines as the name it is.
 */
export function ticksOf(read: DrawingRead, side: boolean): Writing[] {
  const plot = read.plots[0];
  if (plot === undefined) return [];
  // Ticks stand clear of the plot, beside the stretch of it they name.
  return read.writings
    .filter(
      (writing) =>
        writing.axis &&
        !writing.own &&
        (side
          ? !writing.turned &&
            writing.x < plot.x0 - 1 &&
            writing.y >= plot.y0 - 1 &&
            writing.y <= plot.y1 + 1
          : writing.y > plot.y1 + 1 && writing.x >= plot.x0 - 1 && writing.x <= plot.x1 + 1),
    )
    .map((writing) => ({ ...writing, text: writing.text.replaceAll("\n", " ") }));
}

/** A category's keys in the result's order: as rows first hold them, the empty group last. */
export function keysInOrder(result: ResultSet, field: string): string[] {
  const keys = new Set<string>();
  for (let row = 0; row < result.rowCount; row++) keys.add(keyOf(rowValue(result, field, row)));
  if (keys.delete(EMPTY)) keys.add(EMPTY);
  return [...keys];
}

const asNumber = (text: string | undefined): number | undefined =>
  text === undefined ? undefined : Number(text);

/** How far one number goes from the first of two rows to the second. */
const changeBetween = (
  result: ResultSet,
  [first = -1, second = -1]: readonly number[],
  measure: string,
): string | undefined => apart(result, [measure, first], [measure, second]);

/** What a category axis is sorted by: a row's value, and whether a category's rows add up. */
interface SortedBy {
  value: (row: number) => number | undefined;
  adds: boolean;
}

/**
 * What sorts a mark's category axis: the first value it draws; for a
 * segment, how far it goes from its first end to its second.
 */
function sortedBy({ spec, table, info }: DataMark, result: ResultSet): SortedBy | undefined {
  const at = (field: string) => (row: number) => {
    const value = rowValue(result, field, row);
    return typeof value === "number" && !Number.isNaN(value) ? value : undefined;
  };
  if (spec.type === "segment") {
    const [from, to] = fieldsOf(spec, "x");
    if (from === undefined || to === undefined) return undefined;
    const compared = comparedOf(spec, table, info.members, result);
    if (compared !== undefined) {
      const changes = new Map(
        (info.members ?? []).flatMap((rows) => {
          const change = changeBetween(result, rows, compared.measure);
          return rows.map((row) => [row, asNumber(change)] as const);
        }),
      );
      return { value: (row) => changes.get(row), adds: false };
    }
    return { value: (row) => asNumber(apart(result, [from, row], [to, row])), adds: false };
  }
  const measure = valueFields(spec)[0];
  if (measure === undefined) return undefined;
  const column = columnNamed(result.columns, measure);
  return { value: at(measure), adds: column !== undefined && addsUp(column) };
}

/**
 * A category's keys sorted by a value: by each one's total where it adds
 * up, else its largest value; those with no value last, ties in the
 * result's order.
 */
function keysByValue(
  result: ResultSet,
  field: string,
  { value: valueAt, adds }: SortedBy,
  falling: boolean,
): string[] {
  const totals = new Map<string, number>();
  for (const key of keysInOrder(result, field)) totals.set(key, Number.NEGATIVE_INFINITY);
  for (let row = 0; row < result.rowCount; row++) {
    const key = keyOf(rowValue(result, field, row));
    const value = valueAt(row);
    if (value === undefined) continue;
    const before = totals.get(key) ?? Number.NEGATIVE_INFINITY;
    totals.set(
      key,
      before === Number.NEGATIVE_INFINITY ? value : adds ? before + value : Math.max(before, value),
    );
  }
  return [...totals]
    .sort((a, b) => {
      if (a[1] === b[1]) return 0;
      if (a[1] === Number.NEGATIVE_INFINITY) return 1;
      if (b[1] === Number.NEGATIVE_INFINITY) return -1;
      return falling ? b[1] - a[1] : a[1] - b[1];
    })
    .map(([key]) => key);
}

/** The orders a setting may ask a category axis for, by its value. */
type Order = "data" | "descending" | "ascending";

/**
 * Faults of a chart's category axes: every name a tick writes is a place's
 * of the mark's rows, and the places run in the order asked for (`order`,
 * the settings' value; any of the three where it is not known).
 */
export function categoryFaults(
  read: DrawingRead,
  marks: readonly DataMark[],
  result: ResultSet,
  naming: Naming,
  order: Order | undefined,
): string[] {
  const faults: string[] = [];
  const seen = new Set<string>();
  for (const mark of marks) {
    for (const { field, side } of categoryAxes(mark, result)) {
      if (seen.has(`${field}${side}`) || columnNamed(result.columns, field) === undefined) continue;
      seen.add(`${field}${side}`);
      const keys = keysInOrder(result, field);
      const byName = new Map<string, string[]>();
      for (const key of keys) {
        const name = naming.value(field, key);
        byName.set(name, [...(byName.get(name) ?? []), key]);
      }
      const column = columnNamed(result.columns, field)?.displayName ?? field;
      const ticks = ticksOf(read, side)
        .map((tick) => ({
          tick,
          keys: [...byName].flatMap(([name, own]) => (names(tick.text, name) ? own : [])),
        }))
        .sort((a, b) => (side ? a.tick.y - b.tick.y : a.tick.x - b.tick.x));
      for (const { tick, keys: own } of ticks) {
        if (own.length === 0) {
          faults.push(`its axis writes “${tick.text}”, which names no ${column} of its rows`);
        }
      }
      // The places named once, in the order the axis writes them.
      const drawn = ticks.flatMap(({ keys: own }) => (own.length === 1 ? own : []));
      if (new Set(drawn).size !== drawn.length || drawn.length < 2) continue;
      const by = sortedBy(mark, result);
      const orders: Order[] = order !== undefined ? [order] : ["data", "descending", "ascending"];
      const expected = orders.map((one) =>
        (one === "data" || by === undefined
          ? keys
          : keysByValue(result, field, by, one === "descending")
        ).filter((key) => drawn.includes(key)),
      );
      if (!expected.some((list) => list.join("\u0000") === drawn.join("\u0000"))) {
        const written = (list: readonly string[]) =>
          list.map((key) => naming.value(field, key)).join(", ");
        faults.push(
          `its axis runs ${written(drawn)}; ${order === undefined || order === "data" ? "the results run" : `${order === "descending" ? "largest" : "smallest"} first is`} ${written(expected[0] ?? [])}`,
        );
      }
    }
  }
  return faults;
}

/**
 * The words a chart writes on its marks: inside a plot or with a halo over
 * them, and not an axis' or the legend's.
 */
function onMarks(read: DrawingRead): Writing[] {
  const legend = new Set(read.legend.map((entry) => `${entry.x},${entry.y}`));
  // Values inside a stack's segments are written over them, in a color
  // that stands out from the segment, with no group of the plot's.
  const inPlot = (writing: Writing) =>
    read.plots.some(
      (plot) =>
        writing.x > plot.x0 && writing.x < plot.x1 && writing.y > plot.y0 && writing.y < plot.y1,
    );
  return read.writings.filter(
    (writing) =>
      !writing.axis &&
      !writing.muted &&
      writing.text.trim() !== "" &&
      (writing.plot !== undefined || writing.halo || inPlot(writing)) &&
      !legend.has(`${writing.x},${writing.y}`),
  );
}

/** The finite values of fields over the result's rows, each row's once per field. */
function valuesOf(result: ResultSet, fields: readonly string[]): number[] {
  const out: number[] = [];
  for (const field of fields) {
    for (let row = 0; row < result.rowCount; row++) {
      const value = rowValue(result, field, row);
      if (typeof value === "number" && Number.isFinite(value)) out.push(value);
    }
  }
  return out;
}

/**
 * Faults of what a chart writes on its marks, against its result: each
 * number is a value of a row of a field its marks draw (a share of its
 * place's whole where it stacks to 100%; a whole of a part of a whole),
 * each match taken once; each name is a part's, a measure's, or the
 * settings' own words.
 */
export function markTextFaults(
  read: DrawingRead,
  marks: readonly DataMark[],
  result: ResultSet,
  naming: Naming,
  stored: StoredSettings,
): string[] {
  const faults: string[] = [];
  const amounts: number[] = [];
  const shares: number[] = [];
  // A value missing is written as its display's missing text.
  const allowedNames = new Set<string>(["Other", "Goal", "–"]);
  for (const value of Object.values(stored)) if (typeof value === "string") allowedNames.add(value);
  // A title saved for a series, under whatever key the chart gives it (a
  // Sankey's empty target is keyed apart from its empty source).
  const series = stored.seriesSettings;
  if (series !== null && typeof series === "object" && !Array.isArray(series)) {
    for (const own of Object.values(series)) {
      const title =
        own !== null && typeof own === "object" && !Array.isArray(own) ? own.title : undefined;
      if (typeof title === "string" && title.trim() !== "") allowedNames.add(title);
    }
  }
  // The wholes of parts of a whole: the positive amounts each draws.
  const wholes: number[] = [];
  // Each amount as the suite writes it in its field's format: a format a
  // person chose may write a value short of its last digit as 0.
  const ownWords = new Set<string>();
  const write = (field: string, values: readonly number[]) => {
    for (const value of values) ownWords.add(naming.written(field, value));
  };
  for (const { spec, table, info } of marks) {
    const type = String(spec.type);
    if (isBranching(spec)) allowedNames.add("Total");
    // The numbers it draws: along the value axis of marks along an axis, else its value channels.
    const fields = [
      ...(["bar", "line", "area", "point"].includes(type) ? valueFields(spec) : []),
      ...(type === "waterfall" ? fieldsOf(spec, "y") : []),
      ...["value", "size", "open", "high", "low", "close", "weight", "color"].flatMap((key) =>
        fieldsOf(spec, key),
      ),
    ].filter((field) => {
      const column = columnNamed(result.columns, field);
      return column !== undefined && column.encoding === "f64";
    });
    amounts.push(...valuesOf(result, fields));
    for (const field of fields) {
      allowedNames.add(naming.measure(field));
      allowedNames.add(naming.written(field, Number.NaN));
      write(field, valuesOf(result, [field]));
    }
    if (spec.stack === "fill") shares.push(...stackShares(spec, result));
    if (["pie", "funnel", "treemap", "sunburst"].includes(type)) {
      wholes.push(
        valuesOf(result, fields)
          .filter((value) => value > 0)
          .reduce((sum, value) => sum + value, 0),
      );
    }
    for (const own of namedFields(spec)) {
      const field = columnOf(table, own, info);
      if (columnNamed(result.columns, field) === undefined) continue;
      for (const key of keysInOrder(result, field)) {
        allowedNames.add(naming.value(field, key));
        allowedNames.add(naming.value(field, key, true));
      }
      // A part's whole: the amounts of its rows added (a node's flows, a group's leaves).
      for (const measure of fields) {
        const totals = partTotals(flowing(spec, result), field, measure);
        amounts.push(...totals);
        write(measure, totals);
      }
    }
    // A name a mark's own tooltip gives its items may be written on them.
    for (const field of tooltipFields(spec)) {
      const column = columnNamed(result.columns, field);
      if (column === undefined || column.role !== "dimension") continue;
      for (const key of keysInOrder(result, field)) allowedNames.add(naming.value(field, key));
    }
    if (type === "gauge") {
      for (const end of [spec.min, spec.max]) if (typeof end === "number") amounts.push(end);
    }
    if (type === "waterfall") {
      amounts.push(...balances(spec, result, stored));
      for (const field of fieldsOf(spec, "y")) write(field, balances(spec, result, stored));
    }
  }
  const positive = amounts.filter((value) => value > 0);
  const whole = wholes.length > 0;
  const left = [...amounts];
  for (const writing of onMarks(read)) {
    // A text of parts ("9,412 · 100%"), each a name, a number, or a name and its number.
    if (allowedNames.has(writing.text)) continue;
    const parts = writing.text
      .replace(/(^| )≈(?=\d)/g, "$1")
      .split(" · ")
      .flatMap((part) => {
        const named = /^(.*\S)\s+(\S+)$/.exec(part);
        return writtenNumber(part) === undefined &&
          named !== null &&
          writtenNumber(named[2] ?? "") !== undefined &&
          ![...allowedNames].some((name) => names(part, name))
          ? [named[1] ?? "", named[2] ?? ""]
          : [part];
      });
    for (const part of parts) {
      // A name that looks like a number (a year's node) is a name.
      if ([...allowedNames].some((name) => part === name)) continue;
      // A share too near none or the whole for its digits, written as a bound.
      const bound = shareBound(part);
      if (bound !== undefined) {
        const candidates = [
          ...shares,
          ...positive.flatMap((value) => wholes.filter((of) => of > 0).map((of) => value / of)),
          ...positive.flatMap((value) => positive.filter((of) => of > 0).map((of) => value / of)),
        ];
        if (!candidates.some(bound)) {
          faults.push(`it writes ${part} on its marks, which is no share of its rows`);
        }
        continue;
      }
      const number = writtenNumber(part);
      if (number === undefined) {
        if (![...allowedNames].some((name) => names(part, name))) {
          faults.push(`it writes “${part}” on its marks, which names nothing of its rows`);
        }
        continue;
      }
      const at = left.findIndex((value) => says(number, value));
      if (at >= 0) {
        left.splice(at, 1);
        continue;
      }
      // A share: of a place's whole in a stack to 100%, of the whole, or of the first stage.
      const share =
        part.endsWith("%") &&
        (shares.some((value) => says(number, value)) ||
          (whole &&
            (positive.some((value) => wholes.some((of) => of > 0 && says(number, value / of))) ||
              positive.some((value) =>
                positive.some((of) => of > 0 && says(number, value / of)),
              ))));
      const sum = wholes.some((of) => says(number, of));
      // A step's rise is written with its sign.
      const own = ownWords.has(part) || ownWords.has(part.replace(/^\+/, ""));
      if (!share && !sum && !own && !amounts.some((value) => says(number, value))) {
        faults.push(`it writes ${part} on its marks, which is no value of its rows`);
      }
    }
  }
  return faults;
}

/** The positive amounts of a measure added up by each value of a field. */
function partTotals(result: ResultSet, field: string, measure: string): number[] {
  const totals = new Map<string, number>();
  for (let row = 0; row < result.rowCount; row++) {
    const value = rowValue(result, measure, row);
    if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) continue;
    const key = keyOf(rowValue(result, field, row));
    totals.set(key, (totals.get(key) ?? 0) + value);
  }
  return [...totals.values()];
}

/** The fields whose values a mark names: its places, series, slices, steps, levels, and nodes. */
function namedFields(spec: Spec): string[] {
  return [
    ...["x", "y", "category", "source", "target", "path"].flatMap((key) => fieldsOf(spec, key)),
    ...(seriesField(spec) === undefined ? [] : [seriesField(spec) ?? ""]),
  ];
}

/** Each row's share of its place's positive whole, for a stack to 100%. */
function stackShares(spec: Spec, result: ResultSet): number[] {
  const position = fieldOf(spec, spec.orient === "y" ? "y" : "x");
  const fields = valueFields(spec);
  const wholes = new Map<string, number>();
  const each: { at: string; value: number }[] = [];
  for (let row = 0; row < result.rowCount; row++) {
    const at = position === undefined ? "" : keyOf(rowValue(result, position, row));
    for (const field of fields) {
      const value = rowValue(result, field, row);
      if (typeof value !== "number" || !Number.isFinite(value)) continue;
      each.push({ at, value });
      if (value > 0) wholes.set(at, (wholes.get(at) ?? 0) + value);
    }
  }
  return each.map(({ at, value }) => value / (wholes.get(at) || 1));
}

/**
 * The marks whose tooltips the suite reads from the titles Herceg writes
 * into an SVG (`renderToSVG`'s `tooltip: "title"`): bars, lines, points,
 * areas, heatmap cells, pie and donut sectors, funnel stages, and
 * waterfall steps.
 */
const TITLED = new Set([
  "bar",
  "line",
  "point",
  "area",
  "heatmap",
  "pie",
  "funnel",
  "tree",
  "waterfall",
]);

/** Herceg's most titles in one SVG: past it, it writes none, and they cannot be read. */
const MOST_TITLES = /at most \d+ items/;

/**
 * Faults of a chart's tooltips: each that Herceg writes for a titled mark
 * says what the suite works out its item shows, as the fields' displays
 * write it; each matched once. A bar, a line's or an area's point, or a
 * point: a value of a row, under its series' name and the name of its
 * place where the place is a category. A heatmap's cell: its value (the
 * sum of its rows where they are summed, else its last), under its row's
 * name, headed by its column's. A sector or a stage: the sum of its rows,
 * under its name, headed by the measure's ("Other" for the rows a pie
 * gathers), a sector's share after it. A calendar's cell says its measure,
 * headed by its day. A segment says what its own words name of its row
 * (`segmentTitleFaults`). Marks of other kinds take Herceg's
 * own tooltips, of their table's fields as the field rules write them: one
 * given words of its own fails, since they cannot be read. A chart of more
 * items than Herceg titles in one SVG has none read. `tooltips` are what
 * Herceg wrote (`tooltipsOf`).
 */
export function tooltipFaults(
  marks: readonly DataMark[],
  result: ResultSet,
  naming: Naming,
  tooltips: Tooltips,
  stored: StoredSettings = {},
): string[] {
  const faults: string[] = [];
  const steps = marks.filter(({ spec }) => spec.type === "waterfall");
  const titled = marks.filter(
    ({ spec }) => TITLED.has(String(spec.type)) && spec.type !== "waterfall",
  );
  const segments = marks.filter(({ spec }) => isSpans(spec));
  if (segments.length > 0 && segments.length === marks.length) {
    if ("fault" in tooltips) return [tooltips.fault];
    return tooltips.titles === undefined
      ? []
      : segmentTitleFaults(segments, result, naming, tooltips.titles);
  }
  // Marks whose words the suite has no model of, in a chart of only such:
  // their titles are read for the numbers they write.
  // A map's regions are read with their titles (`regionFaults`).
  if (marks.some(({ spec }) => spec.type === "geoshape")) return faults;
  const others = marks.filter(({ spec }) => !TITLED.has(String(spec.type)));
  if (others.length === marks.length && others.length > 0) {
    if ("fault" in tooltips) return [tooltips.fault];
    const titles = tooltips.titles;
    return titles === undefined ? [] : titleNumberFaults(others, result, naming, titles, stored);
  }
  for (const { spec } of marks) {
    if (TITLED.has(String(spec.type))) continue;
    const tooltip = spec.tooltip;
    if (
      tooltip !== null &&
      typeof tooltip === "object" &&
      ("content" in tooltip || "heading" in tooltip)
    ) {
      faults.push(`${String(spec.id)} gives its tooltips words the suite cannot read`);
    }
  }
  if (titled.length === 0 && steps.length === 0) return faults;
  if ("fault" in tooltips) return [...faults, tooltips.fault];
  const titles = tooltips.titles;
  if (titles === undefined) return faults;
  if (steps.length > 0) {
    faults.push(...stepTitleFaults(steps, result, naming, stored, titles));
    if (titled.length === 0) return faults;
  }
  // What each row of each mark says: its series' name and its value
  // written, and its place's name.
  const rows: { label: string; value: string; place: string | undefined }[] = [];
  for (const { spec, table, info } of titled) {
    const type = String(spec.type);
    if (isBranching(spec)) {
      rows.push(...branchRows({ spec, table, info }, result, naming));
      continue;
    }
    if (isEdged(spec)) {
      rows.push(...edgedRows({ spec, table, info }, result, naming));
      continue;
    }
    if (type === "heatmap" || type === "pie" || type === "funnel") {
      rows.push(...partRows(spec, table, result, naming));
      continue;
    }
    const position = fieldOf(spec, spec.orient === "y" ? "y" : "x");
    let categorical = false;
    try {
      categorical = position !== undefined && table.kind(position) === "category";
    } catch {
      categorical = false;
    }
    // Series split by a column are named by its values; bars only colored
    // by a column are one series, named by their measure, and that
    // measure's own title holds only where no other column colors them.
    const series = fieldOf(spec, "series");
    const split = series !== undefined && columnNamed(result.columns, series) !== undefined;
    // Several measures split by a grouping are pairs, each named by both.
    const paired = split && pairedBy(spec) !== undefined;
    const colors = seriesField(spec);
    const measures = colors === undefined || colors === position;
    const labelOf = (field: string, key: string) =>
      paired && series !== undefined
        ? naming.pair(field, series, key)
        : split && series !== undefined
          ? naming.value(series, key, true)
          : naming.measure(field, measures);
    for (const field of valueFields(spec)) {
      if (columnNamed(result.columns, field) === undefined) continue;
      for (let row = 0; row < result.rowCount; row++) {
        const value = rowValue(result, field, row);
        if (typeof value !== "number" || !Number.isFinite(value)) continue;
        rows.push({
          label: labelOf(field, series === undefined ? "" : keyOf(rowValue(result, series, row))),
          value: naming.written(field, value),
          place:
            categorical && position !== undefined
              ? naming.value(position, keyOf(rowValue(result, position, row)))
              : undefined,
        });
      }
    }
    // A row filled in is no row of the result: it says zero, under its series.
    for (let row = 0; info.filled !== undefined && row < info.filled.length; row++) {
      if (!info.filled[row]) continue;
      for (const field of valueFields(spec)) {
        const key = (at: string) => {
          const value = table.value(at, row);
          return typeof value === "string" ? value : keyOf(value);
        };
        rows.push({
          label: labelOf(field, series === undefined ? "" : key(series)),
          value: naming.written(field, 0),
          place:
            categorical && position !== undefined
              ? naming.value(position, key(position))
              : undefined,
        });
      }
    }
  }
  // Rows by their label and value written, each list in the rows' order.
  const byWords = new Map<string, number[]>();
  rows.forEach((row, at) => {
    const key = `${row.label}\u0000${row.value}`;
    const list = byWords.get(key);
    if (list === undefined) byWords.set(key, [at]);
    else list.push(at);
  });
  const taken = new Set<number>();
  let strays = 0;
  let first: string | undefined;
  for (const title of titles) {
    // A heading (the place) first, then a line per series: its name, then
    // its value (alone, before the fields a mark adds, or in brackets
    // after a share). The first row so said, at the place the title
    // names, is the title's.
    const all = title.split("\n");
    const lines = all.length > 1 ? all.slice(1) : all;
    let at: number | undefined;
    for (const line of lines) {
      for (const [label, rest] of splits(line, ": ")) {
        const values = new Set([
          rest,
          ...splits(rest, ", ").map(([value]) => value),
          // A value before a share: "9,412 (76.5%)".
          ...splits(rest, " (").map(([value]) => value),
        ]);
        for (const [, after] of splits(rest, "(")) {
          for (const [value] of splits(after, " ")) values.add(value);
        }
        for (const value of values) {
          for (const candidate of byWords.get(`${label}\u0000${value}`) ?? []) {
            if (taken.has(candidate) || (at !== undefined && candidate > at)) continue;
            const place = rows[candidate]?.place;
            if (place === undefined || all.some((text) => names(text, place))) {
              at = candidate;
              break;
            }
          }
        }
      }
    }
    if (at !== undefined) taken.add(at);
    else {
      strays++;
      first ??= title.replaceAll("\n", " / ");
    }
  }
  if (strays > 0) {
    faults.push(`${strays} tooltips say what no row is (“${first}”)`);
  }
  return faults;
}

/** How far Herceg writes an instant given no format: as far as the time axis resolves it. */
const PRECISIONS = ["day", "minute", "second", "millisecond"] as const;
type Precision = (typeof PRECISIONS)[number];

/** An instant to a precision, on a zone's clock: "Jan 5, 2026", "Jan 5, 2026, 09:00", and on. */
function instantTo(precision: Precision, epochMs: number, timeZone: string): string {
  const day = writeInstant(epochMs, { time: "%b %-d, %Y" }, timeZone);
  if (precision === "day") return day;
  const minute = `${day}, ${writeInstant(epochMs, { time: "%H:%M" }, timeZone)}`;
  if (precision === "minute") return minute;
  const whole = Math.floor(epochMs / 1000);
  const two = (value: number, digits = 2) => String(value).padStart(digits, "0");
  const second = `${minute}:${two(((whole % 60) + 60) % 60)}`;
  return precision === "second" ? second : `${second}.${two(epochMs - whole * 1000, 3)}`;
}

/**
 * Faults of the titles of segments, whose tooltips name fields of their
 * rows: a line of one field's value, then each other field under its name
 * ("Checkout, Starts on: Mar 9, 2026, Ends on: –"), as their columns write
 * them; a field of the mark's own between two numbers is the change from
 * one to the other, a rise with a plus sign ("Change: +1,200"). Each title
 * is one row's.
 */
function segmentTitleFaults(
  marks: readonly DataMark[],
  result: ResultSet,
  naming: Naming,
  titles: readonly string[],
): string[] {
  // Each row by its words, once for each way its times may be written.
  const expected = new Map<string, number[]>();
  for (const { spec, table, info } of marks) {
    const [head, ...fields] = tooltipFields(spec);
    if (head === undefined) return [`${String(spec.id)} names none of its rows in its tooltips`];
    const compared = comparedOf(spec, table, info.members, result);
    if (compared !== undefined) {
      // Of two rows: the number at each, under the value that tells them apart, and the change.
      for (const [item, rows] of (info.members ?? []).entries()) {
        const { measure, by, name } = compared;
        const change = changeBetween(result, rows, measure) ?? "0";
        const words = [
          naming.value(name, keyOf(rowValue(result, name, rows[0] ?? -1))),
          ...rows.map(
            (row, end) =>
              `${naming.value(by, compared.ends[end] ?? "")}: ${naming.written(measure, Number(rowValue(result, measure, row)))}`,
          ),
          `Change: ${Number(change) > 0 ? "+" : ""}${naming.amount(measure, change)}`,
        ].join(", ");
        expected.set(words, [...(expected.get(words) ?? []), item]);
      }
      continue;
    }
    const [from, to] = fieldsOf(spec, "x");
    const text = (field: string, row: number, precision: Precision) => {
      if (columnNamed(result.columns, field) === undefined) {
        const own =
          from === undefined || to === undefined
            ? undefined
            : apart(result, [from, row], [to, row]);
        if (own === undefined || to === undefined) return "";
        return `${Number(own) > 0 ? "+" : ""}${naming.amount(to, own)}`;
      }
      const value = rowValue(result, field, row);
      const none = value === null || (typeof value === "number" && !Number.isFinite(value));
      const column = columnNamed(result.columns, field);
      const written =
        !none && column?.encoding === "f64"
          ? naming.written(field, Number(value))
          : naming.value(field, keyOf(value), field === seriesField(spec));
      if (column?.encoding !== "epoch-ms") return written;
      // A time with none is written as a cell with none is, unless its column says how.
      if (none) return written === "(empty)" ? "–" : written;
      return written === writeInstant(Number(value), undefined, result.timeZone)
        ? instantTo(precision, Number(value), result.timeZone)
        : written;
    };
    for (let row = 0; row < result.rowCount; row++) {
      for (const precision of PRECISIONS) {
        const words = [
          text(head, row, precision),
          ...fields.map(
            (field) =>
              `${columnNamed(result.columns, field) === undefined ? "Change" : naming.measure(field, false)}: ${text(field, row, precision)}`,
          ),
        ].join(", ");
        const own = expected.get(words) ?? [];
        if (!own.includes(row)) expected.set(words, [...own, row]);
      }
    }
  }
  const taken = new Set<number>();
  let strays = 0;
  let first: string | undefined;
  for (const title of titles) {
    const words = title.replaceAll("\n", ", ");
    const row = expected.get(words)?.find((one) => !taken.has(one));
    if (row !== undefined) taken.add(row);
    else {
      strays++;
      first ??= words;
    }
  }
  return strays > 0 ? [`${strays} tooltips say what no row is (“${first}”)`] : [];
}

/**
 * Faults of the titles of marks whose words the suite has no model of
 * (treemaps, sunbursts, Sankey diagrams, gauges, radars, candles, box
 * plots, violins, histograms): below its heading, each line names its item in
 * names the rows and the settings give (a field's, a value's, a series'
 * title) and places it (a bin's range), and writes numbers the rows say: a
 * value of a field the mark reads, a total of the rows of a group, a path,
 * or a flow, or a share of a whole. A scale's ends ("of 0 to 14", "from 0
 * to 1.2") are a gauge's dial's own, or hold every value of the rows; and
 * what Herceg reckons of rows itself (a box's median, quartiles, and
 * whiskers, a bin's count, a hexagon's center) lies within the rows'
 * extent, or counts no more rows than there are; what hexagons add up,
 * and a network's things of their links, within all the rows' total.
 */
function titleNumberFaults(
  marks: readonly DataMark[],
  result: ResultSet,
  naming: Naming,
  titles: readonly string[],
  stored: StoredSettings,
): string[] {
  const values: number[] = [];
  const rowValues: number[] = [];
  // The wholes parts are shares of: each field's positive values added up.
  const wholes: number[] = [];
  const ends: number[] = [];
  const drawn: number[] = [];
  // Each value as the suite writes it in its field's format: a format a
  // person chose may write a value short of its last digit as 0.
  const writings = new Set<string>();
  const names = new Set<string>();
  for (const column of result.columns) {
    names.add(naming.measure(column.name));
    names.add(column.displayName ?? column.name);
  }
  const series = stored.seriesSettings;
  if (series !== null && typeof series === "object" && !Array.isArray(series)) {
    for (const own of Object.values(series)) {
      const title =
        own !== null && typeof own === "object" && !Array.isArray(own) ? own.title : undefined;
      if (typeof title === "string" && title.trim() !== "") names.add(title);
    }
  }
  const reckoned = marks.some(({ spec }) =>
    ["boxplot", "violin", "histogram", "hexbin", "graph"].includes(String(spec.type)),
  );
  for (const { spec } of marks) {
    for (const end of [spec.min, spec.max]) if (typeof end === "number") ends.push(end);
    const fields = [...channelFields(spec), ...fieldsOf(spec, "weight")].filter((field) => {
      const column = columnNamed(result.columns, field);
      return column !== undefined && column.encoding === "f64";
    });
    rowValues.push(...valuesOf(result, fields));
    for (const field of fields) {
      wholes.push(
        valuesOf(result, [field])
          .filter((value) => value > 0)
          .reduce((sum, value) => sum + value, 0),
      );
    }
    const named = namedFields(spec).filter(
      (field) => columnNamed(result.columns, field) !== undefined,
    );
    for (const field of named) {
      for (const key of keysInOrder(result, field)) {
        names.add(naming.value(field, key));
        names.add(naming.value(field, key, true));
      }
    }
    // The totals of each group a mark draws: by each field, and by each
    // run of its fields from the first (a path's levels, a flow's ends).
    const groups = [
      ...named.map((field) => [field]),
      ...named.map((_, at) => named.slice(0, at + 1)).filter((run) => run.length > 1),
    ];
    for (const measure of fields) {
      for (const group of groups) {
        const totals = [
          ...groupTotals(flowing(spec, result), group, measure, true),
          ...groupTotals(flowing(spec, result), group, measure, false),
        ];
        values.push(...totals);
        for (const total of totals) writings.add(naming.written(measure, total));
      }
      // What the mark draws: its values summed by all its groups at once,
      // where they add up; else each group's last row's.
      const column = columnNamed(result.columns, measure);
      const summed = column !== undefined && addsUp(column);
      drawn.push(
        ...(named.length === 0
          ? valuesOf(result, [measure])
          : summed
            ? groupTotals(result, named, measure, false)
            : groupLast(result, named, measure)),
      );
      for (const value of valuesOf(result, [measure])) writings.add(naming.written(measure, value));
    }
  }
  values.push(...rowValues);
  // What Herceg reckons of rows may be a measure of the result's own (a
  // bin's height that the query counted).
  if (reckoned) {
    for (const column of result.columns) {
      if (column.encoding === "f64") values.push(...valuesOf(result, [column.name]));
    }
  }
  const positive = values.filter((value) => value > 0);
  const lowest = Math.min(0, ...rowValues);
  const highest = Math.max(
    0,
    ...rowValues,
    ...marks.flatMap(({ spec }) => {
      const added =
        spec.type === "graph" ? knownField(result, fieldOf(spec, "value")) : aggregatedField(spec);
      return added === undefined ? [] : [Number(amountIn(result, added, everyRow(result)))];
    }),
  );
  // A scale's ends hold what the mark draws; one from zero (a radar's)
  // the values at or above it.
  const drawnLow = Math.min(0, ...drawn);
  const drawnHigh = Math.max(0, ...drawn);
  const said = (number: { value: number; half: number; text: string }) =>
    writings.has(number.text) ||
    values.some((value) => says(number, value)) ||
    (number.text.endsWith("%") &&
      (positive.some((value) => wholes.some((whole) => whole > 0 && says(number, value / whole))) ||
        positive.some((value) => positive.some((of) => says(number, value / of))))) ||
    (reckoned &&
      ((number.value >= lowest - number.half && number.value <= highest + number.half) ||
        (Number.isInteger(number.value) && number.value <= result.rowCount)));
  const namesIn = finder(names);
  let strays = 0;
  let first: string | undefined;
  for (const title of titles) {
    const lines = title.split("\n");
    let wrong = false;
    for (const line of lines.length > 1 ? lines.slice(1) : lines) {
      // A range of numbers whole, whose one end may be a value's name; then names wherever they stand.
      let rest = line.replace(/[\d.,]+\s*–\s*[-+−]?[$€£¥]?[\d.,]+/g, " ");
      for (const name of namesIn(line)) rest = rest.replace(name, " ");
      // A bin's range places its item.
      rest = rest.replace(/\S+\s*–\s*\S+/g, " ");
      // A scale's ends: the dial's own, or holding every value.
      const number = String.raw`[-+−]?[$€£¥]?\d(?:[\d,]*\d)?(?:\.\d+)?(?:\s?[KMBT%])?`;
      // A violin's "values from 6 to 592" are its rows' own, read below.
      const range = new RegExp(
        String.raw`(?:of|(?<!\bvalues )from) (${number}) to (${number})`,
        "g",
      );
      rest = rest.replace(range, (_, from: string, to: string) => {
        const low = writtenNumber(from);
        const high = writtenNumber(to);
        // Each end is the dial's own, or holds what is drawn.
        const lowHolds =
          low !== undefined &&
          (ends.some((end) => says(low, end)) ||
            low.value <= drawnLow + low.half ||
            low.value === 0);
        const highHolds =
          high !== undefined &&
          (ends.some((end) => says(high, end)) || high.value >= drawnHigh - high.half);
        if (!lowHolds || !highHolds) wrong = true;
        return " ";
      });
      for (const number of numbersIn(rest)) if (!said(number)) wrong = true;
    }
    if (wrong) {
      strays++;
      first ??= title.replaceAll("\n", " / ");
    }
  }
  return strays > 0 ? [`${strays} tooltips write what no row says (“${first}”)`] : [];
}

/**
 * The totals of a measure over the rows of each group of `fields`' values:
 * of its positive values (`positive`, a part of a whole), or of all.
 */
function groupTotals(
  result: ResultSet,
  fields: readonly string[],
  measure: string,
  positive: boolean,
): number[] {
  const totals = new Map<string, number>();
  for (let row = 0; row < result.rowCount; row++) {
    const value = rowValue(result, measure, row);
    if (typeof value !== "number" || !Number.isFinite(value) || (positive && value <= 0)) continue;
    const key = JSON.stringify(fields.map((field) => keyOf(rowValue(result, field, row))));
    totals.set(key, (totals.get(key) ?? 0) + value);
  }
  return [...totals.values()];
}

/** A field that is a column of the result. */
const knownField = (result: ResultSet, field: string | undefined) =>
  columnNamed(result.columns, field)?.name;

/** Every row of a result. */
const everyRow = (result: ResultSet) => Array.from({ length: result.rowCount }, (_, row) => row);

/** The last finite value of a measure in each group of `fields`' values. */
function groupLast(result: ResultSet, fields: readonly string[], measure: string): number[] {
  const last = new Map<string, number>();
  for (let row = 0; row < result.rowCount; row++) {
    const value = rowValue(result, measure, row);
    if (typeof value !== "number" || !Number.isFinite(value)) continue;
    last.set(JSON.stringify(fields.map((field) => keyOf(rowValue(result, field, row)))), value);
  }
  return [...last.values()];
}

/**
 * What finds the names a line holds, longest first, each as a pattern of
 * whole words: a name that looks like a number ("10") is not found within
 * another number. A line is looked up by its own pieces, not tried against
 * every name: a chart of 5,000 items has 5,000 lines and as many names.
 */
function finder(names: ReadonlySet<string>): (line: string) => RegExp[] {
  const lengths = [...new Set([...names].map((name) => name.length))]
    .filter((length) => length > 0)
    .sort((a, b) => b - a);
  return (line) => {
    const found = new Set<string>();
    for (const length of lengths) {
      for (let at = 0; at + length <= line.length; at++) {
        const piece = line.slice(at, at + length);
        if (names.has(piece)) found.add(piece);
      }
    }
    return [...found].map(
      (name) => new RegExp(String.raw`(?<![\w.,])${escaped(name)}(?![\w.,])`, "g"),
    );
  };
}

/** A text as a regular expression matches it, letter for letter. */
const escaped = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * Faults of a waterfall's titles: each step's, under the step's name, its
 * amount (a rise with its plus sign) and the total after it, a balance's
 * or a total's the total alone ("+480 · total 480", "total 70"), each
 * written as its column writes it, by the suite's own walk of the steps
 * (`balances`); the total the chart adds is named "Total". Each title is
 * one step's, and each step has its title.
 */
function stepTitleFaults(
  marks: readonly DataMark[],
  result: ResultSet,
  naming: Naming,
  stored: StoredSettings,
  titles: readonly string[],
): string[] {
  const expected: string[] = [];
  for (const { spec } of marks) {
    const x = fieldOf(spec, "x");
    const y = fieldOf(spec, "y");
    if (x === undefined || y === undefined || columnNamed(result.columns, y) === undefined) {
      continue;
    }
    const { roles, added } = waterfallRoles(spec, result, stored);
    const totals = balances(spec, result, stored);
    const decimalAmount = new Intl.NumberFormat("en-US", {
      useGrouping: false,
      maximumSignificantDigits: 21,
    });
    let contributors: number[] = [];
    let amounts: string[] = [];
    const writtenTotal = (at: number) =>
      naming.amount(
        y,
        rowSum(result, y, contributors) ??
          (amounts.length ? Number(sumTexts(amounts)) : (totals[at] ?? 0)),
      );
    let at = 0;
    for (let row = 0; row < result.rowCount; row++) {
      const role = roles[row];
      const value = rowValue(result, y, row);
      const amount = typeof value === "number" && Number.isFinite(value) ? value : undefined;
      if (role === undefined || (role !== "total" && amount === undefined)) continue;
      if (role === "absolute") contributors = [row];
      if (role === "relative") contributors.push(row);
      if (role === "absolute") amounts = [];
      if (role !== "total" && amount !== undefined) amounts.push(decimalAmount.format(amount));
      const total = writtenTotal(at);
      at++;
      const name = naming.value(x, keyOf(rowValue(result, x, row)));
      if (role === "relative" && amount !== undefined) {
        const step = amount > 0 ? `+${naming.written(y, amount)}` : naming.written(y, amount);
        expected.push(`${name}\n${step} · total ${total}`);
      } else expected.push(`${name}\ntotal ${total}`);
    }
    // A total is added after the steps, where there are any.
    if (added && at > 0) expected.push(`Total\ntotal ${writtenTotal(at)}`);
  }
  const left = [...expected];
  let strays = 0;
  let first: string | undefined;
  for (const title of titles) {
    const at = left.indexOf(title);
    if (at >= 0) left.splice(at, 1);
    else {
      strays++;
      first ??= title.replaceAll("\n", " / ");
    }
  }
  return [
    ...(strays > 0 ? [`${strays} tooltips say what no step is (“${first}”)`] : []),
    ...(left.length > 0
      ? [`${left.length} steps have no tooltip (“${left[0]?.replaceAll("\n", " / ")}”)`]
      : []),
  ];
}

/**
 * The tooltips Herceg writes for a chart's titled marks (`TITLED`): those
 * of a drawing of the whole chart where Herceg wrote them (`written`),
 * else of its titled marks drawn alone, with its rules. `titles` is
 * undefined for a chart with none, or with more than Herceg titles in
 * one SVG; `fault` where Herceg could not write them.
 */
export type Tooltips = { titles: readonly string[] | undefined } | { fault: string };

export function tooltipsOf(
  drawing: ChartDrawing,
  marks: readonly DataMark[],
  size: { width: number; height: number },
  written?: readonly string[],
): Tooltips {
  if (written !== undefined) return { titles: written };
  const titled = marks.filter(({ spec }) => TITLED.has(String(spec.type)) || isOwnSpans(spec));
  if (titled.length === 0) return { titles: undefined };
  // Only bars, lines, and points take titles: in a chart of others too,
  // they are drawn apart.
  const ids = new Set(titled.map(({ spec }) => spec.id));
  const marksDrawn = drawing.options.marks
    .filter((mark) => {
      const own = (mark as { spec?: { id?: unknown; type?: unknown } }).spec;
      return own !== undefined && (ids.has(own.id) || own.type === "rule");
    })
    .map(asSegments);
  try {
    const svg = renderToSVG(
      { ...drawing.options, marks: marksDrawn, width: size.width, height: size.height },
      { tooltip: "title" },
    );
    return {
      titles: [...svg.matchAll(/<title>([^<]*)<\/title>/g)].map((match) => decoded(match[1] ?? "")),
    };
  } catch (error) {
    if (MOST_TITLES.test(String(error))) return { titles: undefined };
    return { fault: `its tooltips cannot be written: ${String(error)}` };
  }
}

/**
 * The share a bound written in its place says (Herceg's guide, "Fields":
 * a share is written to a tenth of a percent, up to three decimals to
 * tell it from none or the whole): "<0.001%" a share above none and below
 * a thousandth of a percent, ">-0.001%" one below none as near, and
 * ">99.999%" one short of the whole by as little. Undefined for any other
 * text.
 */
export function shareBound(text: string): ((share: number) => boolean) | undefined {
  switch (text.trim().replaceAll("−", "-")) {
    case "<0.001%":
      return (share) => share > 0 && share < 0.00001;
    case ">-0.001%":
      return (share) => share < 0 && share > -0.00001;
    case ">99.999%":
      return (share) => share > 0.99999 && share < 1;
    default:
      return undefined;
  }
}

/** A number written in a text ("€1,234.50", "-30", "33.6%", "1.2K"), anywhere in it. */
const NUMBER_IN_TEXT = /[-+−]?[$€£¥]?\d[\d,]*(?:\.\d+)?(?:\s?[KMBT%])?/g;

/** The numbers a text writes, each as written and as read. */
function numbersIn(text: string): { text: string; value: number; half: number }[] {
  return [...text.matchAll(NUMBER_IN_TEXT)].flatMap((match) => {
    const own = match[0].replace(/,$/, "");
    const read = writtenNumber(own);
    return read === undefined ? [] : [{ text: own, ...read }];
  });
}

/**
 * Faults of a value written on a mark against its tooltip: where a
 * tooltip writes the same value (to the coarser of the two texts' last
 * digits), the mark writes it in the same words ("33.6%", never "0.336").
 * The tooltips are Herceg's for titled marks (`tooltipsOf`); a mark of
 * another kind writes its tooltip's values as its value field's display
 * writes them (Herceg's guide, "Fields": tooltips and labels read the
 * field's display), so its values are held to that writing of every
 * value it draws. A number on a mark no tooltip writes (a first stage's
 * 100%), or an annotation's (a donut's total, `annotated`), has nothing to
 * read the same as, and other checks hold it to the rows.
 */
export function labelTooltipFaults(
  read: DrawingRead,
  marks: readonly DataMark[],
  result: ResultSet,
  naming: Naming,
  stored: StoredSettings,
  tooltips: Tooltips,
  annotated: ReadonlySet<string> = new Set(),
  approximate = false,
): string[] {
  const said: { text: string; value: number; half: number }[] = [];
  if ("titles" in tooltips && tooltips.titles !== undefined) {
    // A title's heading names its place (a step, a bin); its values follow.
    for (const title of tooltips.titles) {
      const lines = title.split("\n");
      said.push(...numbersIn((lines.length > 1 ? lines.slice(1) : lines).join("\n")));
    }
  }
  for (const { spec } of marks) {
    if (TITLED.has(String(spec.type))) continue;
    const type = String(spec.type);
    const fields = [
      ...(type === "waterfall" ? fieldsOf(spec, "y") : []),
      ...["value", "size", "weight"].flatMap((key) => fieldsOf(spec, key)),
    ].filter((field) => columnNamed(result.columns, field) !== undefined);
    for (const field of fields) {
      const values = [...valuesOf(result, [field])];
      for (const named of namedFields(spec)) {
        if (columnNamed(result.columns, named) !== undefined) {
          values.push(...partTotals(flowing(spec, result), named, field));
        }
      }
      if (type === "waterfall") values.push(...balances(spec, result, stored));
      for (const value of values) said.push(...numbersIn(naming.written(field, value)));
    }
  }
  if (said.length === 0) return [];
  const faults: string[] = [];
  for (const writing of onMarks(read)) {
    // An annotation's words (a donut's total) are its own.
    if (annotated.has(writing.text.trim())) continue;
    for (const part of writing.text.split(" · ")) {
      const own = writtenNumber(part);
      if (own === undefined) continue;
      const text = part.trim().replaceAll("−", "-");
      // A share written on a mark ("100%") is no reading of a value its
      // tooltip writes plain ("1"); a plain number on a mark is held to a
      // share its tooltip writes ("0.336" for "33.6%").
      const share = text.endsWith("%");
      const same = said.filter(
        (one) =>
          (!share || one.text.endsWith("%")) &&
          Math.abs(one.value - own.value) <= Math.max(one.half, own.half) * (1 + 1e-9),
      );
      // A layout's value label is native, even when the tooltip reads
      // the exact sum. The chart must name that approximation.
      if (approximate && !share && marks.some((mark) => mark.spec.type === "funnel")) continue;
      // A step's rise is written with its sign, whether its tooltip writes it or not.
      const bare = text.startsWith("+") ? text.slice(1) : text;
      const spelled = (one: { text: string }) => one.text.replaceAll("−", "-").replace(/^\+/, "");
      if (same.length === 0 || same.some((one) => spelled(one) === bare)) continue;
      faults.push(
        `it writes ${part.trim()} on its marks where its tooltip writes ${same[0]?.text ?? ""}`,
      );
    }
  }
  return faults;
}

/**
 * What a heatmap's cells, a pie's sectors, or a funnel's stages say in
 * their tooltips, worked out from the result's rows: each part's value
 * written, under its name, headed by its place (a heatmap's column) or
 * by the measure.
 */
function partRows(
  spec: Spec,
  table: HercegTable,
  result: ResultSet,
  naming: Naming,
): { label: string; value: string; place: string | undefined }[] {
  const heatmap = spec.type === "heatmap";
  const date = heatmap ? fieldOf(spec, "date") : undefined;
  if (date !== undefined) return dayRows(spec, date, result, naming);
  const value = heatmap ? fieldOf(spec, "color") : fieldOf(spec, "value");
  const name = heatmap ? fieldOf(spec, "y") : fieldOf(spec, "category");
  const head = heatmap ? fieldOf(spec, "x") : undefined;
  if (value === undefined || name === undefined) return [];
  // The parts a pie draws by name; its other rows are gathered as "Other".
  let drawn: Set<string> | undefined;
  if (spec.type === "pie") {
    try {
      const { dictionary } = table.categories(name);
      drawn = new Set(dictionary);
    } catch {
      drawn = undefined;
    }
  }
  const parts = new Map<
    string,
    { name: string; head: string | undefined; values: number[]; rows: number[] }
  >();
  for (let row = 0; row < result.rowCount; row++) {
    const amount = rowValue(result, value, row);
    if (typeof amount !== "number" || !Number.isFinite(amount)) continue;
    if (!heatmap && amount < 0) continue;
    let key = keyOf(rowValue(result, name, row));
    if (drawn !== undefined && !drawn.has(key) && drawn.has(OTHER)) key = OTHER;
    const at = head === undefined ? "" : keyOf(rowValue(result, head, row));
    const part = parts.get(`${at}\u0000${key}`) ?? {
      name: naming.value(name, key, !heatmap),
      head: head === undefined ? undefined : naming.value(head, at),
      values: [],
      rows: [],
    };
    part.rows.push(row);
    part.values.push(amount);
    parts.set(`${at}\u0000${key}`, part);
  }
  const summed = !heatmap || spec.reduce === "sum";
  return [...parts.values()].map((part) => ({
    label: part.name,
    value: summed
      ? naming.amount(
          value,
          rowSum(result, value, part.rows) ?? part.values.reduce((sum, one) => sum + one, 0),
        )
      : naming.written(value, part.values.at(-1) ?? 0),
    place: part.head ?? naming.measure(value, false),
  }));
}

/**
 * What a calendar's cells say: each day that holds a value, headed by the
 * day as its column writes it, or as a day where the column holds finer
 * times, and its measure's name and value (the sum of the day's rows where
 * it adds up, else the last).
 */
function dayRows(
  spec: Spec,
  date: string,
  result: ResultSet,
  naming: Naming,
): { label: string; value: string; place: string | undefined }[] {
  const measure = fieldOf(spec, "color");
  const time = columnNamed(result.columns, date);
  const column = measure === undefined ? undefined : columnNamed(result.columns, measure);
  if (measure === undefined || time === undefined || column === undefined) return [];
  const whole = time.unit === "day" || (time.unit === undefined && time.baseType === "date");
  const days = new Map<number, { place: string; rows: number[]; values: number[] }>();
  for (let row = 0; row < result.rowCount; row++) {
    const at = rowValue(result, date, row);
    const value = rowValue(result, measure, row);
    if (typeof at !== "number" || !Number.isFinite(at)) continue;
    if (typeof value !== "number" || !Number.isFinite(value)) continue;
    const day = dayOf(at, result.timeZone);
    const own = days.get(day) ?? {
      place: whole
        ? naming.value(date, keyOf(at))
        : writeInstant(at, { time: "%b %-d, %Y" }, result.timeZone),
      rows: [],
      values: [],
    };
    own.rows.push(row);
    own.values.push(value);
    days.set(day, own);
  }
  const summed = addsUp(column);
  return [...days.values()].map(({ place, rows, values }) => ({
    label: naming.measure(measure, false),
    value:
      summed && rows.length > 1
        ? naming.amount(
            measure,
            rowSum(result, measure, rows) ?? values.reduce((sum, one) => sum + one, 0),
          )
        : naming.written(measure, values.at(-1) ?? 0),
    place,
  }));
}

/** Each way of cutting a text in two at a separator: what is before it, and what is after. */
function splits(text: string, separator: string): [string, string][] {
  const cuts: [string, string][] = [];
  for (let at = text.indexOf(separator); at >= 0; at = text.indexOf(separator, at + 1)) {
    cuts.push([text.slice(0, at), text.slice(at + separator.length)]);
  }
  return cuts;
}

/** Read the written units back into the column's unit, to half its last written place. */
function durationReading(text: string, format: unknown) {
  if (!format || typeof format !== "object" || !("duration" in format)) return undefined;
  const lengths = new Map<string, number>([
    ["day", 86400],
    ["hour", 3600],
    ["minute", 60],
    ["second", 1],
    ["millisecond", 1e-3],
    ["microsecond", 1e-6],
    ["nanosecond", 1e-9],
  ] as const);
  const unit = lengths.get(String(format.duration));
  if (!unit) return undefined;
  const sizes: Record<string, number> = {
    d: 86400,
    h: 3600,
    m: 60,
    s: 1,
    ms: 1e-3,
    µs: 1e-6,
    ns: 1e-9,
  };
  let value = 0;
  let half = 0;
  for (const word of text.replace(/^[−-]/, "").split(" ")) {
    const part = /^([0-9,.]+)([a-zµ]+)$/.exec(word);
    const amount = writtenNumber(part?.[1] ?? "");
    const size = sizes[part?.[2] ?? ""];
    if (!size || !amount) return undefined;
    value += (amount.value * size) / unit;
    half = (amount.half * size) / unit;
  }
  return { value: /^[−-]/.test(text) ? -value : value, half };
}

/** Faults of a tile's words: the number it writes is the value it shows, to the digits written. */
export function tileTextFaults(
  text: string,
  value: number | null,
  what: string,
  format?: unknown,
): string[] {
  if (value === null) return [];
  // An endless value is written as one.
  if (!Number.isFinite(value)) {
    return text === (value > 0 ? "∞" : "-∞") || text === (value > 0 ? "∞" : "−∞")
      ? []
      : [`${what} writes “${text}” for ${value}`];
  }
  // A share too near none or the whole for its digits is written as a bound.
  const bound = shareBound(text);
  if (bound !== undefined) return bound(value) ? [] : [`${what} writes “${text}” for ${value}`];
  const number = durationReading(text, format) ?? writtenNumber(text);
  if (number === undefined) return [`${what} writes “${text}” for ${value}`];
  return says(number, value) ? [] : [`${what} writes “${text}” for ${value}`];
}

/**
 * Faults of a chart's text alternative against the columns' own writing:
 * where it describes a bar's, a line's, an area's, or a point's values, it
 * writes them as their columns do ("12,345.68"), however the axis shortens
 * its ticks ("12K"): of each such mark, at least one value of a measure it
 * draws is said in it so written. (Herceg says each series' least, greatest,
 * and last value, of the series it lists.)
 */
export function descriptionFaults(
  read: DrawingRead,
  marks: readonly DataMark[],
  result: ResultSet,
  naming: Naming,
): string[] {
  const faults: string[] = [];
  const said = read.description;
  for (const { spec } of marks) {
    if (!["bar", "line", "area", "point"].includes(String(spec.type))) continue;
    // Values of rows placed along the other axis (a point: along both, and sized).
    const across = (
      spec.type === "point"
        ? [...fieldsOf(spec, "x"), ...fieldsOf(spec, "y"), ...fieldsOf(spec, "size")]
        : fieldsOf(spec, spec.orient === "y" ? "y" : "x")
    ).filter((field) => columnNamed(result.columns, field) !== undefined);
    const placed = (row: number) =>
      across.every((field) => {
        const value = rowValue(result, field, row);
        return value !== null && (typeof value !== "number" || Number.isFinite(value));
      });
    const written = valueFields(spec)
      .filter((field) => columnNamed(result.columns, field) !== undefined)
      .flatMap((field) =>
        Array.from({ length: result.rowCount }, (_, row) => row).flatMap((row) => {
          const value = rowValue(result, field, row);
          return typeof value === "number" && Number.isFinite(value) && placed(row)
            ? [naming.written(field, value)]
            : [];
        }),
      );
    if (written.length === 0 || written.some((text) => said.includes(text))) continue;
    faults.push(
      `its text alternative writes no value of its ${String(spec.type)}s as its column does (${written[0]})`,
    );
  }
  return faults;
}

/** A number written short, as a compact format writes it: "48.2K", "1.5M". */
const SHORT = /(?<![\w.,])-?\d+(?:\.\d+)?[KMBT](?![\w])/;

/**
 * Faults of what names one value where a value axis writes its ticks
 * short ("48.2K"): Herceg writes a tooltip and the text alternative by
 * each value's field, not by the axis, so neither writes a value short
 * where no measure's column does. Every chart with a value axis is held,
 * whatever its marks.
 */
export function shortenedFaults(
  options: ChartConfig,
  marks: readonly unknown[],
  result: ResultSet,
  naming: Naming,
  description: string,
  titles: readonly string[] | undefined,
  size: { width: number; height: number },
): string[] {
  const compact = [options.x, options.y, options.yRight, ...(options.yAxes ?? [])].some((axis) => {
    const format =
      axis !== null && typeof axis === "object" && "format" in axis ? axis.format : undefined;
    return (
      format !== null &&
      typeof format === "object" &&
      "notation" in format &&
      format.notation === "compact"
    );
  });
  if (!compact) return [];
  // Where a column's own format writes large values short, they may be so.
  const ownShort = result.columns.some(
    (column) =>
      ["integer", "float", "decimal"].includes(column.baseType) &&
      SHORT.test(naming.written(column.name, 123_456)),
  );
  if (ownShort || marks.length === 0) return [];
  const faults: string[] = [];
  const said = SHORT.exec(description)?.[0];
  if (said !== undefined)
    faults.push(`its text alternative writes a value short (${said}), as its axis does`);
  // Titles of every mark Herceg titles, drawn here where they were not.
  let written = titles;
  if (written === undefined) {
    try {
      const svg = renderToSVG(
        { ...options, width: size.width, height: size.height },
        { tooltip: "title" },
      );
      written = [...svg.matchAll(/<title>([^<]*)<\/title>/g)].map((match) =>
        decoded(match[1] ?? ""),
      );
    } catch (error) {
      // Past Herceg's most titles, or a mark it writes none for (a waterfall).
      if (!MOST_TITLES.test(String(error)) && !/tooltip: "title" goes on/.test(String(error))) {
        throw error;
      }
      written = [];
    }
  }
  const titled = written.find((title) => SHORT.test(title));
  if (titled !== undefined) {
    faults.push(`its tooltips write a value short (${SHORT.exec(titled)?.[0]}), as its axis does`);
  }
  return faults;
}

/**
 * Faults of how a chart of upright bars, lines, and areas names its value
 * axes: an axis holding one measure is named by it, on either side; one
 * holding several is named by none of them, and the legend names them.
 * Where the settings name the left axis or hide it, the left is not held.
 */
export function axisTitleFaults(
  read: DrawingRead,
  marks: readonly DataMark[],
  naming: Naming,
  stored: StoredSettings,
): string[] {
  const plot = read.plots[0];
  if (plot === undefined) return [];
  const sides = new Map<string, Set<string>>();
  for (const { spec } of marks) {
    if (!["bar", "line", "area"].includes(String(spec.type)) || spec.orient === "y") continue;
    const side = typeof spec.axis === "string" ? spec.axis : "left";
    const fields = sides.get(side) ?? new Set<string>();
    for (const field of valueFields(spec)) fields.add(field);
    sides.set(side, fields);
  }
  if (sides.size === 1 && sides.has("left")) return [];
  const faults: string[] = [];
  for (const [side, fields] of sides) {
    if (side === "left" && (typeof stored.yTitle === "string" || stored.showYAxis === false)) {
      continue;
    }
    const titles = read.writings
      .filter(
        (writing) =>
          writing.turned && (side === "left" ? writing.x < plot.x0 : writing.x > plot.x1),
      )
      .map((writing) => writing.text);
    const names = [...fields].map((field) =>
      naming.measure(field, side !== "left" && side !== "right"),
    );
    const [only] = names;
    if (names.length === 1 && only !== undefined && !titles.includes(only)) {
      faults.push(`its ${side} axis holds ${only} alone and is not named by it`);
    }
    if (names.length > 1 && titles.some((title) => names.includes(title))) {
      faults.push(`its ${side} axis holds several measures and is named by one of them`);
    }
  }
  return faults;
}
