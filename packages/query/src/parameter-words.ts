import {
  decimalDigits,
  formatDay,
  isDateOnly,
  numberValue,
  type Parameter,
  type ParameterValue,
  parameterCount,
  parameterOperator,
  parseTime,
  readParameterValue,
  readsTwice,
  startOf,
} from "@novi/core";
import { finestTimeParts, markBlanks, offsetWords } from "./display.ts";
import { type RelativeOptions, relativeText } from "./functions/time.ts";
import { hasValue } from "./parameters.ts";

type Translate = (source: string, values?: Record<string, string | number>) => string;
const english: Translate = (source, values) =>
  source.replace(/\{(\w+)\}/g, (_, key: string) => String(values?.[key] ?? ""));

/** A period relative to now, offered as one button. */
export interface QuickPeriod {
  id: string;
  label: string;
  period: RelativeOptions;
}

const period = (
  direction: RelativeOptions["direction"],
  amount: number,
  unit: RelativeOptions["unit"],
): RelativeOptions => ({ direction, amount, unit, includeCurrent: false });

/** Every quick period, by id; each page offers the ones that suit it, in its order. */
export function quickPeriods(t: Translate = english): Record<string, QuickPeriod> {
  const list: QuickPeriod[] = [
    { id: "today", label: t("Today"), period: period("current", 1, "day") },
    { id: "yesterday", label: t("Yesterday"), period: period("last", 1, "day") },
    { id: "previous-7-days", label: t("Previous 7 days"), period: period("last", 7, "day") },
    { id: "previous-30-days", label: t("Previous 30 days"), period: period("last", 30, "day") },
    { id: "this-month", label: t("This month"), period: period("current", 1, "month") },
    { id: "previous-month", label: t("Previous month"), period: period("last", 1, "month") },
    { id: "this-quarter", label: t("This quarter"), period: period("current", 1, "quarter") },
    { id: "this-year", label: t("This year"), period: period("current", 1, "year") },
  ];
  return Object.fromEntries(list.map((entry) => [entry.id, entry]));
}

/** The quick periods in an order, by id. */
export function pickPeriods(ids: readonly string[], t: Translate = english): QuickPeriod[] {
  const all = quickPeriods(t);
  return ids.flatMap((id) => (all[id] ? [all[id]] : []));
}

/** Whether two periods are the same period. */
export function samePeriod(a: RelativeOptions, b: RelativeOptions): boolean {
  return (
    a.direction === b.direction &&
    a.amount === b.amount &&
    a.unit === b.unit &&
    a.includeCurrent === b.includeCurrent
  );
}

/** Two days, either of which may be left open. */
export interface DayRange {
  from: string | null;
  to: string | null;
}

/**
 * A range's ends as the calendar shows them, in the report's zone: the
 * day it starts on, and the last day it includes. An end is a day
 * (`YYYY-MM-DD`) or an instant. An instant that ends the range is where
 * it stops, so one at midnight shows the day before; with `inclusiveEnd`
 * ("is between"), it is the last instant included. An end that names no
 * time shows as open.
 */
export function rangeDays(range: DayRange, timeZone: string, inclusiveEnd = false): DayRange {
  const day = (text: string | null, end: boolean): string | null => {
    if (text === null) return null;
    const trimmed = text.trim();
    if (isDateOnly(trimmed)) return trimmed;
    const instant = parseTime(trimmed, timeZone);
    if (instant === null) return null;
    // The last instant a range that stops at `instant` includes is the millisecond before.
    return formatDay(end && !inclusiveEnd ? instant - 1 : instant, timeZone);
  };
  return { from: day(range.from, false), to: day(range.to, true) };
}

/** The quick ranges a date range filter offers first, in order. */
export const QUICK_RANGES = [
  "today",
  "previous-7-days",
  "previous-30-days",
  "this-month",
  "this-quarter",
  "this-year",
] as const;

/** A day, `YYYY-MM-DD`, written for the locale: "5 Dec 2026". */
export function dayWords(text: string, locale = "en"): string {
  const day = text.trim();
  const date = new Date(`${day}T00:00:00Z`);
  if (!isDateOnly(day) || Number.isNaN(date.getTime())) return text;
  return new Intl.DateTimeFormat(locale, { dateStyle: "medium", timeZone: "UTC" }).format(date);
}

/**
 * An instant written for the locale on `timeZone`'s clock, to its finest
 * part as every filter's time is (`finestTimeParts`): "Dec 5, 2026, 1:45 PM",
 * "Dec 5, 2026, 1:45:30.250 PM"; with its offset where `offset` says:
 * "Nov 1, 2026, 1:55 AM (UTC−4)".
 */
function instantWords(epochMs: number, timeZone: string, locale: string, offset: boolean): string {
  const words = new Intl.DateTimeFormat(locale, {
    year: "numeric",
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
    ...finestTimeParts(epochMs, timeZone),
    timeZone,
  }).format(new Date(epochMs));
  return offset ? `${words} (${offsetWords(epochMs, timeZone)})` : words;
}

/**
 * Two ends of a range, written as one in the report's zone: "1 Jan 2026 –
 * 31 Jan 2026", "From 1 Jan 2026". An end is a day or an instant; an
 * instant that starts a day is written as a day (the end as the last day
 * the range includes), and any other with its time. A range whose ends are
 * not both days, and one of whose times the clock shows twice, has both
 * instants written with their time and offset.
 */
export function rangeWords(
  from: string | null,
  to: string | null,
  timeZone: string,
  locale = "en",
  t: Translate = english,
): string {
  const days = rangeDays({ from, to }, timeZone);
  const instants = [from, to].map((text) =>
    text === null || isDateOnly(text.trim()) ? null : parseTime(text, timeZone),
  );
  const startsDay = (at: number) => startOf(at, "day", timeZone) === at;
  const offset =
    instants.some((at) => at !== null && !startsDay(at)) &&
    instants.some((at) => at !== null && readsTwice(at, timeZone));
  const words = (at: number | null, day: string | null): string | null => {
    if (day === null) return null;
    return at === null || (startsDay(at) && !offset)
      ? dayWords(day, locale)
      : instantWords(at, timeZone, locale, offset);
  };
  const [starts = null, ends = null] = instants;
  const first = words(starts, days.from);
  const last = words(ends, days.to);
  if (first && last) return t("{from} – {to}", { from: first, to: last });
  if (first) return t("From {day}", { day: first });
  if (last) return t("Until {day}", { day: last });
  return "";
}

const capital = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);

/**
 * A filter's value in a few words, for its place in the bar; empty when it
 * has none. The words say the comparison too, wherever it is not plain
 * equality: "Not Yes", "At least 10". Times are written in `timeZone`, the
 * report's.
 */
export function valueWords(
  parameter: Parameter,
  value: ParameterValue,
  timeZone: string,
  locale = "en",
  t: Translate = english,
): string {
  if (!hasValue(value)) return "";
  // A stored value the filter cannot read is still shown, as it is.
  const read = readParameterValue(parameter, value) ?? value;
  if (typeof read === "object" && !Array.isArray(read)) {
    if (read === null || parameter.type !== "date-range") return "";
    if (read.type === "absolute") return rangeWords(read.from, read.to, timeZone, locale, t);
    const { direction, amount, unit, includeCurrent } = read;
    const period = { direction, amount, unit, includeCurrent };
    const quick = pickPeriods(QUICK_RANGES, t).find((entry) => samePeriod(entry.period, period));
    return quick ? quick.label : capital(relativeText(period));
  }
  if (parameter.type === "date-range") return "";
  const words = (item: string | number | boolean): string => {
    if (parameter.type === "boolean")
      return item === true ? t("Yes") : item === false ? t("No") : "";
    if (parameter.type === "date" && typeof item === "string") return dayWords(item, locale);
    const read = parameter.type === "number" ? numberValue(item) : undefined;
    // A number is said in digits rather than with an exponent, unless they are too many.
    if (typeof read === "number") return decimalDigits(read) ?? String(read);
    // Text shows its blanks at either end, so one typed by accident is seen.
    return markBlanks(String(read ?? item));
  };
  const list = Array.isArray(read) ? read : [read];
  const first = words(list[0] ?? "");
  if (first === "") return "";
  const operator = parameterOperator(parameter);
  if (operator === "between" && parameterCount(parameter) === "ends") {
    const last = list[1];
    if (last !== undefined) return t("{from} – {to}", { from: first, to: words(last) });
    return parameter.type === "date"
      ? t("From {day}", { day: first })
      : t("At least {value}", { value: first });
  }
  const shown =
    operator === "greater-than"
      ? t(parameter.type === "date" ? "After {value}" : "More than {value}", { value: first })
      : operator === "less-than"
        ? t(parameter.type === "date" ? "Before {value}" : "Less than {value}", { value: first })
        : operator === "contains"
          ? t("Contains {value}", { value: first })
          : operator === "starts-with"
            ? t("Starts with {value}", { value: first })
            : operator === "not-equals"
              ? t("Not {value}", { value: first })
              : first;
  return list.length > 1
    ? t("{value} and {count} more", { value: shown, count: list.length - 1 })
    : shown;
}
