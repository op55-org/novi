import { someRowsOf } from "@novi/core";
import { locale, t } from "./index.ts";

const UNITS: [Intl.RelativeTimeFormatUnit, number][] = [
  ["year", 365 * 24 * 3600],
  ["month", 30 * 24 * 3600],
  ["week", 7 * 24 * 3600],
  ["day", 24 * 3600],
  ["hour", 3600],
  ["minute", 60],
];

/**
 * When something happened, relative to now: "5 minutes ago", "yesterday".
 * Older than a month, the date itself.
 */
export function formatRelative(iso: string, now: Date = new Date()): string {
  const then = new Date(iso);
  const seconds = (then.getTime() - now.getTime()) / 1000;
  const age = Math.abs(seconds);
  if (age >= 30 * 24 * 3600) return formatDate(iso);
  const relative = new Intl.RelativeTimeFormat(locale(), { numeric: "auto" });
  for (const [unit, size] of UNITS) {
    if (age >= size) return relative.format(Math.round(seconds / size), unit);
  }
  return relative.format(0, "second");
}

/** A date, written for the locale: "5 Dec 2026". */
export function formatDate(iso: string): string {
  return new Intl.DateTimeFormat(locale(), { dateStyle: "medium" }).format(new Date(iso));
}

/** Names in a sentence: "Sales", "Sales and Finance", "Sales, Finance, and Ops". */
export function joinNames(names: readonly string[]): string {
  return new Intl.ListFormat(locale(), { type: "conjunction" }).format(names);
}

/** A date and time, written for the locale. */
export function formatDateTime(iso: string): string {
  return new Intl.DateTimeFormat(locale(), { dateStyle: "medium", timeStyle: "short" }).format(
    new Date(iso),
  );
}

/**
 * When data was taken, as briefly as it is clear: the time alone on the
 * same day ("14:05"), the date and time otherwise ("9 Dec, 14:05"). In
 * `timeZone` when given (a result's, the report's), so it reads as the
 * times beside it do; in the browser's otherwise.
 */
export function formatAsOf(
  iso: string,
  options: { timeZone?: string | undefined; now?: Date | undefined } = {},
): string {
  const then = new Date(iso);
  const now = options.now ?? new Date();
  const zone = options.timeZone === undefined ? {} : { timeZone: options.timeZone };
  const day = new Intl.DateTimeFormat("en-CA", { ...zone, dateStyle: "short" });
  const year = new Intl.DateTimeFormat("en-CA", { ...zone, year: "numeric" });
  const sameDay = day.format(then) === day.format(now);
  return new Intl.DateTimeFormat(
    locale(),
    sameDay
      ? { ...zone, timeStyle: "short" }
      : {
          ...zone,
          day: "numeric",
          month: "short",
          ...(year.format(then) === year.format(now) ? {} : { year: "numeric" }),
          hour: "numeric",
          minute: "2-digit",
        },
  ).format(then);
}

/**
 * How old a result's data is, for a result read from a copy Novi keeps:
 * "Data as of …", in the zone the result's times are in (the report's), so
 * it reads as the times beside it do wherever the person is. Null for a
 * result read from the source itself. Every place that says it uses this.
 */
export function dataAsOf(result: { asOf?: string | undefined; timeZone: string }): string | null {
  if (result.asOf === undefined) return null;
  return t("Data as of {when}", {
    when: formatAsOf(result.asOf, { timeZone: result.timeZone }),
  });
}

/**
 * What a result's rows are where they come in no particular order and a
 * limit cut them (`ResultSet.someRows`): "2,000 of about 1.2 billion
 * rows, in no particular order" where the table's count is known from the
 * engine's statistics, else "The first 2,000 rows the database returned".
 * Null for rows in an order or not cut, which say so otherwise.
 */
export function someRowsText(result: {
  someRows?: { of: number | null } | undefined;
  truncated: boolean;
  rowCount: number;
}): string | null {
  const some = someRowsOf(result);
  if (some === undefined || !result.truncated) return null;
  const of = some.of;
  if (of === null) {
    return t("The first {count} rows the database returned", { count: result.rowCount });
  }
  const amount = new Intl.NumberFormat(locale(), {
    notation: "compact",
    compactDisplay: "long",
    maximumSignificantDigits: 2,
  }).format(of);
  return t("{count} of about {amount} rows, in no particular order", {
    count: result.rowCount,
    amount,
  });
}
