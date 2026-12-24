import type { Json, ResultColumn } from "@novi/core";
import { typeFamily } from "@novi/core";
import { displayOf } from "herceg/fields";
import type { StoredSettings } from "../src/index.ts";

/**
 * How Novi writes a column's values, by the suite's own account of the
 * product's rules ([How values are written](../../../docs/architecture.md)),
 * not by the production rules (`fieldRules`): a column's display is what
 * its type and meaning declare, then its metadata's, then what a person
 * stored, a later one's keys over an earlier one's; numbers are written by
 * `Intl.NumberFormat` with the format's options, times by a small writer
 * of the patterns Novi uses, on the result's clock. A format this account
 * does not know is refused, so the suite says so rather than guess.
 */

/** A column's display as declared: its format, its missing text, its mappings. */
export interface Declared {
  /** `Intl.NumberFormat` options, or `{ time: pattern }`. */
  format: Record<string, Json> | undefined;
  missing: string | undefined;
  /** Category texts written otherwise, by the text. */
  mappings: ReadonlyMap<string, string>;
}

/** Times by their truncation unit: a month "Jan 2026", a day "Jan 5, 2026". */
const BY_UNIT: Record<string, string> = {
  minute: "%b %-d, %Y %H:%M",
  hour: "%b %-d, %Y %H:00",
  day: "%b %-d, %Y",
  week: "%b %-d, %Y",
  month: "%b %Y",
  quarter: "Q%q %Y",
  year: "%Y",
};

/** What a column's type and meaning declare, before its metadata and settings. */
function byType(column: ResultColumn): Record<string, Json> | undefined {
  const family = typeFamily(column.baseType);
  if (family === "temporal") {
    const pattern = column.unit ?? (column.baseType === "date" ? "day" : undefined);
    return pattern === undefined ? undefined : { time: BY_UNIT[pattern] ?? null };
  }
  if (family !== "number") return undefined;
  switch (column.semanticType) {
    case "currency":
      return { minimumFractionDigits: 2, maximumFractionDigits: 2 };
    case "percentage":
      return { style: "percent", maximumFractionDigits: 1 };
    case "key":
    case "foreign-key":
    case "postal-code":
      return { useGrouping: false, maximumFractionDigits: 0 };
    case "latitude":
    case "longitude":
      return { maximumFractionDigits: 4 };
  }
  // Whole numbers people group by (years, codes): "2026", not "2,026"; a
  // whole number of rows' own, without decimals.
  if (
    column.baseType === "integer" &&
    column.binning === undefined &&
    column.role === "dimension"
  ) {
    return { useGrouping: false, maximumFractionDigits: 0 };
  }
  if (column.baseType === "integer" && column.kind !== "aggregation") {
    return { maximumFractionDigits: 0 };
  }
  return undefined;
}

const object = (value: Json | undefined): Record<string, Json> | undefined =>
  value !== null && typeof value === "object" && !Array.isArray(value) ? value : undefined;

/** A column's display as declared, with what `stored` sets for it. */
export function declared(column: ResultColumn, stored: StoredSettings = {}): Declared {
  let format = byType(column);
  let missing: string | undefined;
  let mappings = new Map<string, string>();
  if (column.baseType === "boolean") {
    mappings = new Map([
      ["true", "Yes"],
      ["false", "No"],
    ]);
  }
  const own = object(object(stored.columns)?.[column.name])?.display;
  for (const display of [column.display as Json | undefined, own]) {
    const entry = object(display);
    if (entry === undefined) continue;
    if (entry.format !== undefined)
      format = entry.format === false ? undefined : object(entry.format);
    const text = typeof entry.missing === "string" ? entry.missing : object(entry.missing)?.text;
    if (typeof text === "string" && text.trim() !== "") missing = text;
    if (Array.isArray(entry.mappings)) {
      mappings = new Map(
        entry.mappings.flatMap((mapping) => {
          const one = object(mapping);
          return one && typeof one.value === "string" && typeof one.text === "string"
            ? [[one.value, one.text] as const]
            : [];
        }),
      );
    }
  }
  return { format, missing, mappings };
}

/** Herceg writes a number given no format with two decimals, three significant digits below one. */
const PLAIN = (value: number): Intl.NumberFormatOptions =>
  Math.abs(value) < 1 && value !== 0
    ? { maximumSignificantDigits: 3 }
    : { maximumFractionDigits: 2 };

/** The `Intl.NumberFormat` options of a format, or a fault for one this account does not know. */
export function numberOptions(
  format: Record<string, Json> | undefined,
  value: number,
): Intl.NumberFormatOptions {
  if (format === undefined) return PLAIN(value);
  for (const key of ["number", "time", "duration", "prefix", "si", "binary"]) {
    if (key in format)
      throw new Error(`the suite writes no number format ${JSON.stringify(format)}`);
  }
  return format as Intl.NumberFormatOptions;
}

/** What `make` made for each key, made once: an `Intl` format costs far more to make than to use. */
function kept<T>(make: (key: string) => T): (key: string) => T {
  const made = new Map<string, T>();
  return (key) => {
    let one = made.get(key);
    if (one === undefined) {
      one = make(key);
      made.set(key, one);
    }
    return one;
  };
}

/** The number format of a locale and its options, as JSON. */
const numbers = kept((key) => {
  const [locale, options] = JSON.parse(key) as [string, Intl.NumberFormatOptions];
  return new Intl.NumberFormat(locale, options);
});

/** A number in a declared format, as `Intl` writes it. */
export function writeNumber(
  value: number,
  format: Record<string, Json> | undefined,
  locale = "en-US",
) {
  return numbers(JSON.stringify([locale, numberOptions(format, value)])).format(value);
}

/** A time zone's clock: every part of an instant but the month's name, and that name. */
const clocks = kept((timeZone) => ({
  parts: new Intl.DateTimeFormat("en-US", {
    timeZone,
    year: "numeric",
    month: "numeric",
    day: "numeric",
    hour: "numeric",
    minute: "numeric",
    hourCycle: "h23",
  }),
  month: new Intl.DateTimeFormat("en-US", { timeZone, month: "short" }),
}));

/** The parts of an instant on a clock: its year, month, day, hour, minute, and short month name. */
function clockParts(epochMs: number, timeZone: string) {
  const clock = clocks(timeZone);
  const parts = clock.parts.formatToParts(new Date(epochMs));
  const part = (type: string) =>
    Number(parts.find((one) => one.type === type)?.value ?? Number.NaN);
  const month = part("month");
  const name = clock.month.format(new Date(epochMs));
  return {
    year: part("year"),
    month,
    day: part("day"),
    hour: part("hour"),
    minute: part("minute"),
    name,
  };
}

const pad = (value: number) => String(value).padStart(2, "0");

/**
 * An instant written by a pattern of the directives Novi's formats use:
 * `%Y`, `%m`, `%d`, `%-d`, `%b`, `%H`, `%M`, `%q` (the quarter); any other
 * is refused.
 */
export function writeTime(epochMs: number, pattern: string, timeZone: string): string {
  const clock = clockParts(epochMs, timeZone);
  return pattern.replace(/%(-?)([A-Za-z%])/g, (_, bare: string, directive: string) => {
    switch (directive) {
      case "Y":
        return String(clock.year);
      case "m":
        return pad(clock.month);
      case "d":
        return bare === "-" ? String(clock.day) : pad(clock.day);
      case "b":
        return clock.name;
      case "H":
        return pad(clock.hour);
      case "M":
        return pad(clock.minute);
      case "q":
        return String(Math.floor((clock.month - 1) / 3) + 1);
      case "%":
        return "%";
      default:
        throw new Error(`the suite writes no time directive %${bare}${directive}`);
    }
  });
}

/**
 * A time in a declared format. An instant with none (a time of rows, of no
 * unit) Novi leaves to Herceg's default writing, "as precise as the axis
 * resolves it", which is Herceg's to define: the suite takes it from
 * Herceg rather than restate it.
 */
export function writeInstant(
  epochMs: number,
  format: Record<string, Json> | undefined,
  timeZone: string,
) {
  if (format === undefined) {
    return displayOf([], { field: "time", kind: "time" }, { timeZone }).text(epochMs);
  }
  const pattern = format.time;
  if (typeof pattern !== "string") {
    throw new Error(`the suite writes no time format ${JSON.stringify(format)}`);
  }
  return writeTime(epochMs, pattern, timeZone);
}

/**
 * A value a cell holds, as its column writes it: a number or a time in its
 * format, a text by its mappings, no value (none, or a number that is not
 * one) as its missing text, else `missing`.
 */
export function writeCell(
  column: ResultColumn,
  display: Declared,
  value: string | number | boolean | null,
  where: { locale: string; timeZone: string },
  missing = "",
): string {
  if (value === null || (typeof value === "number" && !Number.isFinite(value))) {
    return display.missing ?? missing;
  }
  if (typeof value === "boolean") {
    const label = value ? "true" : "false";
    return display.mappings.get(label) ?? label;
  }
  if (typeof value === "string") return display.mappings.get(value) ?? value;
  if (typeFamily(column.baseType) === "temporal") {
    return writeInstant(value, display.format, where.timeZone);
  }
  return writeNumber(value, display.format, where.locale);
}
