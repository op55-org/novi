import type { Json, TimeUnit, ZonedParts } from "@novi/core";
import {
  AUTOMATIC_UNIT,
  asItLooks,
  isDateOnly,
  parseTime,
  readsTwice,
  startOf,
  zonedParts,
  zoneOffset,
} from "@novi/core";
import { arity } from "./functions/registry.ts";
import { columnHint, generatedName, missingLabel } from "./names.ts";
import type { ResolvedCall, ResolvedExpr, ScopeColumn } from "./resolved.ts";

/**
 * Words for expressions: what the builder, the sentence, and result columns
 * show. English for now; the web app translates the words around these.
 */

/** What stands for a missing piece of an expression, as people write a blank: "Sum of …". */
export const PLACEHOLDER = "…";

/** `created_at` as "Created at". */
export function humanize(name: string): string {
  if (generatedName(name)) return columnHint(name) ?? "Column";
  const words = name
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/[_\-.]+/g, " ")
    .trim()
    .toLowerCase();
  if (words === "") return name;
  return words[0]!.toUpperCase() + words.slice(1);
}

/** "Product → Category" for a column reached through a join or a foreign key. */
export function columnLabel(
  column: Pick<ScopeColumn, "displayName" | "prefix" | "choiceLabel">,
): string {
  const label = column.choiceLabel ?? column.displayName;
  return column.prefix ? `${column.prefix} → ${label}` : label;
}

function ordinal(position: number): string {
  const end = position % 100;
  const suffix = end >= 11 && end <= 13 ? "th" : (["th", "st", "nd", "rd"][position % 10] ?? "th");
  return `${position}${suffix}`;
}

/** Distinguish headings that look the same by position in the complete source,
 * before a picker filters its choices or a preview sorts its list. */
export function choiceLabels(
  columns: readonly { name: string; displayName: string }[],
): ReadonlyMap<string, string> {
  const labels = new Map<string, string>();
  const looks = columns.map(({ displayName }) => asItLooks(displayName));
  const taken = new Set<string>();
  const repeats = new Set<string>();
  for (const [index, { name, displayName }] of columns.entries()) {
    const look = looks[index] ?? "";
    labels.set(name, displayName);
    if (taken.has(look)) repeats.add(look);
    taken.add(look);
  }
  if (!repeats.size) return labels;
  for (const [index, column] of columns.entries()) {
    if (!repeats.has(looks[index] ?? "")) continue;
    const base = `${column.displayName}, ${ordinal(index + 1)}`;
    let label = base;
    for (let n = 2; taken.has(asItLooks(label)); n++) label = `${base} (${n})`;
    taken.add(asItLooks(label));
    labels.set(column.name, label);
  }
  return labels;
}

/** Preserve the headings used for files and for matching a missing column. */
export function distinguishChoices(columns: ScopeColumn[]): void {
  const labels = choiceLabels(columns);
  for (const column of columns) {
    const label = labels.get(column.name);
    if (label !== undefined && label !== column.displayName) column.choiceLabel = label;
  }
}

/** Offer a single matching label without changing the saved reference. */
export function missingChoice(name: string, columns: Iterable<ScopeColumn>): string {
  const hint = columnHint(name);
  if (!hint) return "A column is missing. Choose a column again.";
  for (const column of columns) {
    if (column.displayName === hint && !column.choiceLabel)
      return `“${hint}” is missing. Choose the current “${columnLabel(column)}” if it is the column you meant.`;
  }
  return `“${hint}” is missing. Choose a replacement.`;
}

/** "Product" for a foreign key named "Product ID". */
export function foreignKeyLabel(displayName: string): string {
  const stripped = displayName.replace(/[\s_-]*\bid$/i, "").trim();
  return stripped === "" ? displayName : stripped;
}

const numberFormat = new Intl.NumberFormat("en-US", { maximumFractionDigits: 20 });

/** A number as people read it: `1,000.5`. */
export const formatNumber = (value: number): string => numberFormat.format(value);

const dayFormat = new Intl.DateTimeFormat("en-US", {
  timeZone: "UTC",
  year: "numeric",
  month: "long",
  day: "numeric",
});
const monthFormat = new Intl.DateTimeFormat("en-US", {
  timeZone: "UTC",
  year: "numeric",
  month: "long",
});
/**
 * The parts of a second a time is written with on `timeZone`'s clock: its
 * seconds where it has any, its milliseconds where it has any, and nothing
 * finer than it has, so 18:00 stays "18:00" and times a second or a
 * millisecond apart read apart. Options for `Intl.DateTimeFormat`, beside
 * its hour and minute; wherever a filter's time is written, it is written
 * to these.
 */
export function finestTimeParts(
  epochMs: number,
  timeZone = "UTC",
): Pick<Intl.DateTimeFormatOptions, "second" | "fractionalSecondDigits"> {
  const { second, millisecond } = zonedParts(epochMs, timeZone);
  if (millisecond !== 0) return { second: "2-digit", fractionalSecondDigits: 3 };
  return second !== 0 ? { second: "2-digit" } : {};
}

/**
 * How far ahead of UTC `timeZone`'s clock is at an instant, which a time is
 * written with where its reading alone does not say which instant is meant
 * (`readsTwice`): "UTC−4", "UTC+10:30".
 */
export function offsetWords(epochMs: number, timeZone: string): string {
  const offset = zoneOffset(epochMs, timeZone);
  const seconds = Math.round(Math.abs(offset) / 1000);
  const two = (part: number) => String(part).padStart(2, "0");
  let words = `UTC${offset < 0 ? "−" : "+"}${Math.floor(seconds / 3600)}`;
  if (seconds % 3600 !== 0) words += `:${two(Math.floor(seconds / 60) % 60)}`;
  if (seconds % 60 !== 0) words += `:${two(seconds % 60)}`;
  return words;
}

const dateTimeFormats = new Map<string, Intl.DateTimeFormat>();

/** A clock's reading as the date whose UTC fields are it, which the formats here write. */
function readingDate(parts: ZonedParts): Date {
  const date = new Date(0);
  date.setUTCFullYear(parts.year, parts.month - 1, parts.day);
  date.setUTCHours(parts.hour, parts.minute, parts.second, parts.millisecond);
  return date;
}

/** A clock's reading in words, to its finest part (`finestTimeParts`): "March 5, 2026 at 14:30". */
function dateTimeWords(reading: Date): string {
  const parts = finestTimeParts(reading.getTime());
  const key = `${parts.second ?? ""}${parts.fractionalSecondDigits ?? ""}`;
  let format = dateTimeFormats.get(key);
  if (format === undefined) {
    format = new Intl.DateTimeFormat("en-US", {
      timeZone: "UTC",
      year: "numeric",
      month: "long",
      day: "numeric",
      hour: "numeric",
      minute: "2-digit",
      ...parts,
      hourCycle: "h23",
    });
    dateTimeFormats.set(key, format);
  }
  return format.format(reading);
}

/** An instant on `timeZone`'s clock, with its offset where `offset` says. */
function instantText(epochMs: number, timeZone: string, offset: boolean): string {
  const words = dateTimeWords(readingDate(zonedParts(epochMs, timeZone)));
  return offset ? `${words} (${offsetWords(epochMs, timeZone)})` : words;
}

/**
 * A date or time of a query in words: "March 5, 2026", "March 5, 2026 at
 * 14:30:05.250" (`finestTimeParts`). An instant (a time with `Z` or an
 * offset) is what `timeZone`'s clock, the report's, reads then; a day, or a
 * time without an offset, is that clock's reading already. One whose
 * reading the clock shows twice, as it goes back, is written with its
 * offset: "November 1, 2026 at 01:30 (UTC−4)". With a unit, the period it
 * starts there: "March 2026", "Q1 2026".
 */
export function formatTimeText(text: string, unit?: TimeUnit, timeZone = "UTC"): string {
  return timeText(text, unit, timeZone, comesTwice(text, timeZone));
}

/** Whether a time of a query is one whose reading `timeZone`'s clock shows twice; a day never is. */
function comesTwice(text: string, timeZone: string): boolean {
  const epoch = isDateOnly(text.trim()) ? null : parseTime(text, timeZone);
  return epoch !== null && readsTwice(epoch, timeZone);
}

/**
 * The two ends of one range in words, each as `formatTimeText` writes it,
 * and both with their offsets where the clock shows either's reading
 * twice: "November 1, 2026 at 01:55 (UTC−4)" and "November 1, 2026 at
 * 02:00 (UTC−5)", an hour and five minutes apart, which one offset alone
 * does not say.
 */
export function timePairText(
  first: string,
  last: string,
  unit?: TimeUnit,
  timeZone = "UTC",
): [string, string] {
  const offset = comesTwice(first, timeZone) || comesTwice(last, timeZone);
  return [timeText(first, unit, timeZone, offset), timeText(last, unit, timeZone, offset)];
}

/** `formatTimeText`, with an instant's offset where `offset` says. */
function timeText(
  text: string,
  unit: TimeUnit | undefined,
  timeZone: string,
  offset: boolean,
): string {
  const day = isDateOnly(text.trim());
  // A day is the same day on every clock, one whose midnight a zone skips included.
  const zone = day ? "UTC" : timeZone;
  const epoch = parseTime(text, zone);
  if (epoch === null) return text;
  const date = readingDate(zonedParts(epoch, zone));
  switch (unit) {
    case "year":
      return String(date.getUTCFullYear());
    case "quarter":
      return `Q${Math.floor(date.getUTCMonth() / 3) + 1} ${date.getUTCFullYear()}`;
    case "month":
      return monthFormat.format(date);
    case "week":
      return `the week of ${dayFormat.format(date)}`;
    case "day":
      return dayFormat.format(date);
    case "hour":
      // An hour the clock shows twice is one bucket, which holds both.
      return dateTimeWords(date);
    case undefined:
      return day ? dayFormat.format(date) : instantText(epoch, zone, offset);
    default:
      return instantText(epoch, zone, offset && !day);
  }
}

/** A day on a clock, in words: "March 5, 2026". */
const dayWords = (parts: ZonedParts) =>
  dayFormat.format(new Date(Date.UTC(parts.year, parts.month - 1, parts.day)));
/** A month on a clock, in words: "March 2026". */
const monthWords = (parts: ZonedParts) =>
  monthFormat.format(new Date(Date.UTC(parts.year, parts.month - 1, 1)));

/**
 * A range of times from `from` (included) up to `to` (not included), as a
 * filter says it; either end may be missing. Where its ends start days on
 * `timeZone`'s clock (the report's, where a day starts), it is said in
 * those days, or the whole months or years they make: "is in January
 * 2026", "is in 2026", "is on March 5, 2026", "is from March 5, 2026
 * through March 11, 2026", "is on or after March 5, 2026". Otherwise its
 * ends are that clock's times (`timePairText`): "is from March 5, 2026 at
 * 09:30 up to March 5, 2026 at 17:00".
 */
export function timeRangeText(
  from: string | undefined,
  to: string | undefined,
  timeZone = "UTC",
): string {
  const dayStart = (text: string | undefined) => {
    if (text === undefined) return undefined;
    const epoch = parseTime(text, timeZone);
    return epoch !== null && startOf(epoch, "day", timeZone) === epoch ? epoch : undefined;
  };
  const words = (text: string) => formatTimeText(text, undefined, timeZone);
  const both = (first: string, last: string) =>
    `is from ${timePairText(first, last, undefined, timeZone).join(" up to ")}`;
  const start = dayStart(from);
  const end = dayStart(to);
  if (from !== undefined && to !== undefined && start !== undefined && end !== undefined) {
    if (end <= start) return both(from, to);
    const first = zonedParts(start, timeZone);
    const next = zonedParts(end, timeZone);
    // The day of the last moment it holds.
    const last = zonedParts(end - 1, timeZone);
    const months = next.year * 12 + next.month - (first.year * 12 + first.month);
    if (first.day === 1 && next.day === 1 && first.month === 1 && next.month === 1) {
      return months === 12 ? `is in ${first.year}` : `is from ${first.year} through ${last.year}`;
    }
    if (first.day === 1 && next.day === 1) {
      return months === 1
        ? `is in ${monthWords(first)}`
        : `is from ${monthWords(first)} through ${monthWords(last)}`;
    }
    const oneDay = first.year === last.year && first.month === last.month && first.day === last.day;
    return oneDay
      ? `is on ${dayWords(first)}`
      : `is from ${dayWords(first)} through ${dayWords(last)}`;
  }
  if (from !== undefined && to !== undefined) return both(from, to);
  if (from !== undefined) {
    return start !== undefined
      ? `is on or after ${dayWords(zonedParts(start, timeZone))}`
      : `is on or after ${words(from)}`;
  }
  if (to !== undefined) {
    return end !== undefined
      ? `is before ${dayWords(zonedParts(end, timeZone))}`
      : `is before ${words(to)}`;
  }
  return "is any time";
}

export interface TextOptions {
  /** Put text constants in quotes (in formulas), or not (in sentences). */
  quote?: boolean | undefined;
  /** The unit a time constant stands for, when compared with a truncated time. */
  unit?: TimeUnit | undefined;
  /**
   * An automatic grouping by the unit it takes ("Created at: Month"), as a
   * result's column is named, not as it was asked ("Created at:
   * Automatic"), unless that unit is a guess.
   */
  taken?: boolean | undefined;
  /** The zone whose clock says when an instant is, the report's; UTC when absent. */
  timeZone?: string | undefined;
  /** Words for a part of the expression, where it has others than its own. */
  part?: ((expr: ResolvedExpr) => string | undefined) | undefined;
}

/** What stands for a blank at either end of a value shown, so one typed by accident is seen. */
export const BLANK_MARK = "\u2423";

/**
 * Text as a value is shown: each blank (a space, a tab) at either end
 * written as `␣`, so " ACME " reads "␣ACME␣" and a value of blanks alone
 * shows. Blanks inside are left as they are.
 */
export function markBlanks(text: string): string {
  const lead = /^\s*/.exec(text)?.[0].length ?? 0;
  if (lead === text.length) return BLANK_MARK.repeat(text.length);
  const trail = /\s*$/.exec(text)?.[0].length ?? 0;
  return BLANK_MARK.repeat(lead) + text.slice(lead, text.length - trail) + BLANK_MARK.repeat(trail);
}

/** A constant in words; text in a sentence with its blanks at either end marked (`markBlanks`). */
export function literalText(
  value: string | number | boolean | null,
  as: "date" | "datetime" | "number" | undefined,
  options: TextOptions = {},
): string {
  if (value === null) return "empty";
  if (typeof value === "boolean") return value ? "true" : "false";
  if (typeof value === "number") return formatNumber(value);
  // An exact number is written with all its digits.
  if (as === "number") return value.trim();
  if (as !== undefined) return formatTimeText(value, options.unit, options.timeZone);
  return options.quote ? JSON.stringify(value) : markBlanks(value);
}

/**
 * Two constants that are the ends of one range, in words: two times by
 * `timePairText`; undefined where either is anything else, which is
 * written by itself.
 */
export function pairText(
  first: ResolvedExpr | undefined,
  last: ResolvedExpr | undefined,
  options: TextOptions = {},
): [string, string] | undefined {
  const time = (expr: ResolvedExpr | undefined) =>
    expr?.kind === "literal" &&
    (expr.as === "date" || expr.as === "datetime") &&
    typeof expr.value === "string"
      ? expr.value
      : undefined;
  const from = time(first);
  const to = time(last);
  return from === undefined || to === undefined
    ? undefined
    : timePairText(from, to, options.unit, options.timeZone);
}

const INFIX = new Set(["+", "-", "*", "/", "and", "or", "=", "!=", "<", "<=", ">", ">="]);

/** The words for an expression: "Sum of Total", "Created at: Month", "Total + Tax". */
export function exprText(expr: ResolvedExpr, options: TextOptions = { quote: true }): string {
  const other = options.part?.(expr);
  if (other !== undefined) return other;
  switch (expr.kind) {
    case "column":
      return columnLabel(expr.column);
    case "custom":
      return expr.displayName ?? humanize(expr.name);
    case "literal":
      return literalText(expr.value, expr.as, options);
    case "output":
      return expr.displayName;
    case "attribute":
      return `the user's ${humanize(expr.name).toLowerCase()}`;
    case "invalid":
      return expr.displayName ?? invalidText(expr.expr);
    case "call":
      return callText(expr, options);
  }
}

function callText(call: ResolvedCall, options: TextOptions): string {
  const args = call.args.map((arg) => {
    const text = exprText(arg, options);
    return INFIX.has(call.fn.name) && arg.kind === "call" && INFIX.has(arg.fn.name)
      ? `(${text})`
      : text;
  });
  if (call.fn.operator?.values === "two") {
    args.splice(1, 2, ...(pairText(call.args[1], call.args[2], options) ?? args.slice(1, 3)));
  }
  // A call missing arguments it needs reads with blanks where they go.
  const { min } = arity(call.fn);
  while (args.length < min) args.push(PLACEHOLDER);
  const asked = call.automatic && !(options.taken && call.automatic.certain);
  const given = asked ? { ...call.options, unit: AUTOMATIC_UNIT } : call.options;
  if (call.fn.format) return call.fn.format(args, given);
  return `${call.fn.displayName}(${args.join(", ")})`;
}

function invalidText(expr: { type: string; name?: string; fn?: string }): string {
  if (typeof expr.name === "string")
    return generatedName(expr.name) ? missingLabel(expr.name) : humanize(expr.name);
  if (typeof expr.fn === "string") return expr.fn;
  return "?";
}

/** The unit a `time-bucket` call truncates to, if `expr` is one: for an automatic grouping, the one it takes. */
export function bucketUnit(expr: ResolvedExpr): TimeUnit | undefined {
  if (expr.kind !== "call" || expr.fn.name !== "time-bucket") return undefined;
  return expr.options.unit as TimeUnit | undefined;
}

/** Options as plain words, for messages. */
export const optionText = (value: Json | undefined): string =>
  value === undefined ? "" : typeof value === "string" ? value : JSON.stringify(value);
