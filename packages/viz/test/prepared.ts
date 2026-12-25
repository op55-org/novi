import { type ResultSet, valueAt } from "@novi/core";
import type { ChartDrawing, HercegTable } from "../src/index.ts";
import { countryOf } from "../src/maps/countries.ts";
import { OTHER } from "../src/visualizations/pie/implementation.ts";
import { emptyHeld, fieldOf, heldText, type Spec, specOf } from "./accounting.ts";
import { addsUp } from "./adds.ts";
import { branchFaults, isBranching } from "./branches.ts";
import { comparedOf } from "./compared.ts";
import { dayOf } from "./days.ts";
import { edgedFaults, isEdged } from "./edges.ts";
import { handed } from "./handed.ts";
import { rowSum } from "./numbers.ts";

/**
 * What a chart hands Herceg, against its result, digit for digit: each row
 * of each data mark's table, as Herceg was handed it (`handed.ts`), is a
 * row of the result, every field the mark reads holding that row's value
 * exactly. The table a drawing declares beside a mark (`MarkInfo.table`,
 * which clicks are read against) is the one it hands Herceg. Pixels cannot tell 100 from
 * 100.4; this can, and it holds for every mark, those whose drawing the
 * suite does not read (a heatmap's cells, a box plot's boxes, a Sankey's
 * flows, a radar's points, a map's points) among them.
 *
 * A mark's table may reshape the result only as Herceg's rules for the
 * mark allow, each said here: a row the drawing declares filled in
 * (`MarkInfo.filled`) stands for no row and holds no amount; a pie's
 * "Other" holds the sum of the slices it gathers; a histogram's row of a
 * bin the query made may stand anywhere in that bin; a cell between edges
 * holds the number or the sum of the rows its edges do (`edges.ts`), and a
 * group of a hierarchy, of the rows under it (`branches.ts`).
 */

/** The fields a mark places by, or sizes or colors with: every channel that reads a field. */
const CHANNELS = [
  "x",
  "y",
  "series",
  "category",
  "value",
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
  "labelField",
] as const;

/** A value as a key: digits for a number, the text, `true` or `false`, or none. */
type Key = string;
/** The key of no value. */
export const NONE = "\u0000none";

/** A result's value as a key. */
export function resultKey(value: string | number | boolean | null): Key {
  if (value === null) return NONE;
  if (typeof value === "number") return Number.isNaN(value) ? NONE : String(value);
  return String(value);
}

/** A table's value at a row as a key, as `resultKey` writes the result's. */
export function tableKey(table: HercegTable, field: string, row: number): Key {
  if (table.kind(field) === "category") {
    const { codes, dictionary } = table.categories(field);
    const label = dictionary[codes[row] ?? -1];
    if (label === undefined || emptyHeld(label)) return NONE;
    return heldText(label) ?? label;
  }
  const value = table.numbers(field)[row] ?? Number.NaN;
  return Number.isNaN(value) ? NONE : String(value);
}

/** The fields a mark's spec reads, as channels name them: one, a list, or `{ field }`. */
export function channelFields(spec: Spec): string[] {
  const out = new Set<string>();
  for (const channel of CHANNELS) {
    const value = spec[channel];
    if (Array.isArray(value)) {
      for (const entry of value) if (typeof entry === "string") out.add(entry);
    } else {
      const one = fieldOf(spec, channel);
      if (one !== undefined) out.add(one);
    }
  }
  const encode = spec.encode;
  if (encode !== null && typeof encode === "object" && "color" in encode) {
    const color = fieldOf(encode as Spec, "color");
    if (color !== undefined) out.add(color);
  }
  const path = spec.path;
  if (Array.isArray(path)) for (const entry of path) if (typeof entry === "string") out.add(entry);
  return [...out];
}

/**
 * The place a value of a field names, where rows of several values share
 * one: a calendar's cell holds the rows of its day, whatever time each has,
 * and a map's region those of its country, however each writes it. Any
 * other value is its own.
 */
export function placesOf(spec: Spec, timeZone: string): (field: string, key: string) => string {
  const date = fieldOf(spec, "date");
  const region = spec.type === "geoshape" ? fieldOf(spec, "labelField") : undefined;
  return (field, key) => {
    if (key === NONE) return key;
    if (field === date) return String(dayOf(Number(key), timeZone));
    return field === region ? (countryOf(key)?.name ?? key) : key;
  };
}

/** Faults of what each data mark of a chart hands Herceg, against the result. */
export function preparedFaults(drawing: ChartDrawing, result: ResultSet): string[] {
  const faults: string[] = [];
  for (const mark of drawing.options.marks) {
    const spec = specOf(mark);
    const id = typeof spec?.id === "string" ? spec.id : undefined;
    const info = id === undefined ? undefined : drawing.marks[id];
    if (spec === undefined || info === undefined) continue;
    const own = handed(mark);
    if (own === undefined) {
      faults.push(
        `${id} is declared as a mark of the result's rows, and Herceg was handed no table for it`,
      );
      continue;
    }
    if (own.table !== info.table) faults.push(`${id} declares one table and hands Herceg another`);
    if (isBranching(spec, info)) {
      const folded = (drawing.issues ?? [])
        .filter((issue) => issue.reason === "folded")
        .reduce((sum, issue) => sum + issue.rows, 0);
      faults.push(...branchFaults({ spec, table: own.table, info }, result, folded));
      continue;
    }
    if (isEdged(spec)) {
      faults.push(...edgedFaults({ spec, table: own.table, info }, result));
      continue;
    }
    if (spec.type === "segment" && info.members !== undefined) {
      // A segment of two rows of the result: what it goes between is read from them.
      const compared = comparedOf(spec, own.table, info.members, result);
      if (own.table.length > 0 && compared === undefined) {
        faults.push(
          `${id} are not drawn between two rows of one number, at the two values of one grouping`,
        );
      }
      continue;
    }
    faults.push(...markFaults(spec, own.table, info.filled, result, info.members));
    faults.push(...reduceFaults(spec, own.table, result));
  }
  return faults;
}

function markFaults(
  spec: Spec,
  table: HercegTable,
  filled: Uint8Array | undefined,
  result: ResultSet,
  members?: readonly (readonly number[])[],
): string[] {
  const id = String(spec.id);
  const names = new Set(result.columns.map((column) => column.name));
  const fields = channelFields(spec).filter((field) => names.has(field) && has(table, field));
  if (fields.length === 0) return [];
  const data = new Map(
    fields.map((field) => [field, result.data[result.columns.findIndex((c) => c.name === field)]]),
  );
  const resultAt = (field: string, row: number): Key => {
    const own = data.get(field);
    return own === undefined ? NONE : resultKey(valueAt(own, row));
  };
  // A histogram's bins the query made: a row stands anywhere in its own bin.
  const bins =
    spec.type === "histogram" && spec.bins !== null && typeof spec.bins === "object"
      ? (spec.bins as { step?: unknown; start?: unknown })
      : undefined;
  const step = typeof bins?.step === "number" ? bins.step : undefined;
  const start = typeof bins?.start === "number" ? bins.start : 0;
  const binned = step !== undefined ? fieldOf(spec, "x") : undefined;
  const binOf = (key: Key): Key =>
    key === NONE || step === undefined
      ? key
      : String(Math.floor((Number(key) - start) / step + 1e-9));
  const keyOf = (row: number, at: (field: string, row: number) => Key) =>
    JSON.stringify(
      fields.map((field) => (field === binned ? binOf(at(field, row)) : at(field, row))),
    );

  // The result's rows by their values of the fields the mark reads.
  const rows = new Map<string, number>();
  for (let row = 0; row < result.rowCount; row++) {
    const key = keyOf(row, resultAt);
    rows.set(key, (rows.get(key) ?? 0) + 1);
  }
  const category = fieldOf(spec, "category");
  const value = fieldOf(spec, "value");
  const faults: string[] = [];
  const strays: string[] = [];
  for (let row = 0; row < table.length; row++) {
    if (filled?.[row]) {
      // Filled in: no row of the result, so no amount.
      for (const field of fields) {
        if (table.kind(field) !== "number") continue;
        const amount = table.numbers(field)[row] ?? Number.NaN;
        if (amount !== 0 && !Number.isNaN(amount) && !isPlace(spec, field)) {
          faults.push(`${id} fills in a row with ${field} ${amount}, standing for no row`);
        }
      }
      continue;
    }
    if (spec.type === "pie" && category !== undefined && tableKey(table, category, row) === OTHER) {
      if (value !== undefined) faults.push(...otherFaults(table, row, category, value, result));
      continue;
    }
    if (members) {
      const measure =
        spec.type === "heatmap" || spec.type === "geoshape" ? fieldOf(spec, "color") : value;
      if (!measure) throw new Error("a sum needs a measure");
      const grouping = fields.filter((field) => field !== measure);
      const placeOf = placesOf(spec, result.timeZone);
      const expected = Array.from({ length: result.rowCount }, (_, i) => i).filter((i) => {
        const one = Number(resultAt(measure, i));
        if (Math.abs(one) === Infinity) return false;
        if (["pie", "funnel", "treemap", "sunburst"].includes(String(spec.type)) && !(one >= 0))
          return false;
        return grouping.every(
          (field) =>
            placeOf(field, resultAt(field, i)) === placeOf(field, tableKey(table, field, row)),
        );
      });
      const finite = expected.map((row) => Number(resultAt(measure, row))).filter(Number.isFinite);
      const amount = Number(
        rowSum(result, measure, expected) ??
          (finite.length ? finite.reduce((sum, value) => sum + value, 0) : NaN),
      );
      const placed = table.numbers(measure)[row] ?? NaN;
      if (
        JSON.stringify(expected) !== JSON.stringify(members[row]) ||
        !(
          Object.is(placed, amount) ||
          Math.abs(placed - amount) <= Math.abs(amount) * Number.EPSILON * table.length
        )
      ) {
        faults.push(`${id} row ${row} is not the sum of its result rows`);
      }
      continue;
    }
    const key = keyOf(row, (field, at) => tableKey(table, field, at));
    const left = rows.get(key) ?? 0;
    if (left > 0) rows.set(key, left - 1);
    else strays.push(describe(fields, key));
  }
  if (strays.length > 0) {
    faults.push(
      `${id} hands Herceg ${strays.length} rows the result does not hold (${strays.slice(0, 2).join("; ")})`,
    );
  }
  return faults;
}

/**
 * Faults of how a mark that draws one place of several rows combines
 * them (a radar's spoke of a series, a heatmap's cell; Herceg's `reduce`,
 * the last by default; a calendar's cell is a day, a map's region a
 * country): a measure that adds up is shown as its rows' sum, and of any other only the last is drawn,
 * the rest left out and counted (`account`).
 */
function reduceFaults(spec: Spec, table: HercegTable, result: ResultSet): string[] {
  const type = String(spec.type);
  const places =
    type === "radar"
      ? [fieldOf(spec, "category"), fieldOf(spec, "series")]
      : type === "heatmap"
        ? [fieldOf(spec, "x"), fieldOf(spec, "y"), fieldOf(spec, "date")]
        : type === "geoshape"
          ? [fieldOf(spec, "labelField")]
          : undefined;
  const value = fieldOf(spec, type === "radar" ? "value" : "color");
  if (places === undefined || value === undefined) return [];
  const fields = places.filter(
    (field): field is string => field !== undefined && has(table, field),
  );
  const column = result.columns.find((one) => one.name === value);
  if (column === undefined || !addsUp(column)) return [];
  const placeOf = placesOf(spec, result.timeZone);
  const seen = new Set<string>();
  let shared = 0;
  for (let row = 0; row < table.length; row++) {
    const key = JSON.stringify(fields.map((field) => placeOf(field, tableKey(table, field, row))));
    if (seen.has(key)) shared++;
    seen.add(key);
  }
  const reduce = typeof spec.reduce === "string" ? spec.reduce : "last";
  return shared > 0 && reduce !== "sum"
    ? [
        `${String(spec.id)} draws places of several rows of ${value} as their ${reduce}, not their sum`,
      ]
    : [];
}

/** Whether a field places a mark (a position), rather than sizing it. */
function isPlace(spec: Spec, field: string): boolean {
  const along = spec.orient === "y" ? "y" : "x";
  return fieldOf(spec, along) === field || fieldOf(spec, "series") === field;
}

/** A pie's "Other": the sum of the result's amounts of the slices the table does not draw apart. */
function otherFaults(
  table: HercegTable,
  at: number,
  category: string,
  value: string,
  result: ResultSet,
): string[] {
  const apart = new Set<string>();
  for (let row = 0; row < table.length; row++) {
    if (row !== at) apart.add(tableKey(table, category, row));
  }
  const names = result.data[result.columns.findIndex((column) => column.name === category)];
  const amounts = result.data[result.columns.findIndex((column) => column.name === value)];
  let sum = 0;
  for (let row = 0; names && amounts && row < result.rowCount; row++) {
    const amount = valueAt(amounts, row);
    if (typeof amount !== "number" || !Number.isFinite(amount) || amount < 0) continue;
    if (!apart.has(resultKey(valueAt(names, row)))) sum += amount;
  }
  const drawn = table.numbers(value)[at] ?? Number.NaN;
  return Math.abs(drawn - sum) <= Math.abs(sum) * 1e-12
    ? []
    : [`the gathered slice holds ${drawn} for slices of ${sum}`];
}

/** Whether a table has a field. */
function has(table: HercegTable, field: string): boolean {
  try {
    table.kind(field);
    return true;
  } catch {
    return false;
  }
}

function describe(fields: readonly string[], key: string): string {
  const values = JSON.parse(key) as string[];
  return fields
    .map((field, index) => `${field} ${values[index] === NONE ? "none" : values[index]}`)
    .join(", ");
}
