import {
  dateRangeSchema,
  isDateOnly,
  type Parameter,
  type ParameterValue,
  parseTime,
  startOf,
} from "@novi/core";
import { finestTimeParts, hasValue, markBlanks, relativeText } from "@novi/query";
import { locale, t } from "../../../i18n/index.ts";
import { pickPeriods, rangeDays, samePeriod } from "../../filters/index.ts";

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
export function dayWords(text: string): string {
  const day = text.trim();
  const date = new Date(`${day}T00:00:00Z`);
  if (!isDateOnly(day) || Number.isNaN(date.getTime())) return text;
  return new Intl.DateTimeFormat(locale(), { dateStyle: "medium", timeZone: "UTC" }).format(date);
}

/**
 * An instant written for the locale on `timeZone`'s clock, to its finest
 * part as every filter's time is (`finestTimeParts`): "Dec 5, 2026, 1:45 PM",
 * "Dec 5, 2026, 1:45:30.250 PM".
 */
function instantWords(epochMs: number, timeZone: string): string {
  return new Intl.DateTimeFormat(locale(), {
    year: "numeric",
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
    ...finestTimeParts(epochMs, timeZone),
    timeZone,
  }).format(new Date(epochMs));
}

/**
 * Two ends of a range, written as one in the report's zone: "1 Jan 2026 –
 * 31 Jan 2026", "From 1 Jan 2026". An end is a day or an instant; an
 * instant at midnight is written as a day (the end as the last day the
 * range includes), and any other with its time.
 */
export function rangeWords(from: string | null, to: string | null, timeZone: string): string {
  const days = rangeDays({ from, to }, timeZone);
  const words = (text: string | null, day: string | null): string | null => {
    if (text === null || day === null) return null;
    const instant = isDateOnly(text.trim()) ? null : parseTime(text, timeZone);
    if (instant === null || startOf(instant, "day", timeZone) === instant) return dayWords(day);
    return instantWords(instant, timeZone);
  };
  const first = words(from, days.from);
  const last = words(to, days.to);
  if (first && last) return t("{from} – {to}", { from: first, to: last });
  if (first) return t("From {day}", { day: first });
  if (last) return t("Until {day}", { day: last });
  return "";
}

const capital = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);

const valueText = (value: unknown) =>
  typeof value === "string" ? markBlanks(value) : String(value);

/**
 * A filter's value in a few words, for its place in the bar; empty when it
 * has none. Times are written in `timeZone`, the report's.
 */
export function valueWords(parameter: Parameter, value: ParameterValue, timeZone: string): string {
  if (!hasValue(value)) return "";
  if (parameter.type === "date-range") {
    const range = dateRangeSchema.safeParse(value);
    if (!range.success) return "";
    if (range.data.type === "absolute") {
      return rangeWords(range.data.from, range.data.to, timeZone);
    }
    const { direction, amount, unit, includeCurrent } = range.data;
    const period = { direction, amount, unit, includeCurrent };
    const quick = pickPeriods(QUICK_RANGES).find((entry) => samePeriod(entry.period, period));
    return quick ? quick.label : capital(relativeText(period));
  }
  if (parameter.type === "boolean") return value === true ? t("Yes") : t("No");
  if (parameter.type === "date" && typeof value === "string") return dayWords(value);
  const list = Array.isArray(value) ? value : [value];
  // Text shows its blanks at either end, so one typed by accident is seen.
  const first = valueText(list[0] ?? "");
  const operator = parameter.operator ?? "equals";
  if (operator === "between" && list.length === 2) {
    return t("{from} – {to}", { from: first, to: valueText(list[1] ?? "") });
  }
  const shown =
    operator === "greater-than"
      ? t("More than {value}", { value: first })
      : operator === "less-than"
        ? t("Less than {value}", { value: first })
        : operator === "contains"
          ? t("Contains {value}", { value: first })
          : operator === "starts-with"
            ? t("Starts with {value}", { value: first })
            : operator === "not-equals"
              ? t("Not {value}", { value: first })
              : first;
  return list.length > 1 && operator !== "between"
    ? t("{value} and {count} more", { value: shown, count: list.length - 1 })
    : shown;
}

/** The operators each kind of filter offers, with their names. */
export function operatorsOf(
  type: Parameter["type"],
): { value: NonNullable<Parameter["operator"]>; label: string }[] {
  switch (type) {
    case "text":
      return [
        { value: "equals", label: t("Is") },
        { value: "not-equals", label: t("Is not") },
        { value: "contains", label: t("Contains") },
        { value: "starts-with", label: t("Starts with") },
      ];
    case "number":
      return [
        { value: "equals", label: t("Equal to") },
        { value: "between", label: t("Between") },
        { value: "greater-than", label: t("More than") },
        { value: "less-than", label: t("Less than") },
      ];
    case "date":
      return [
        { value: "equals", label: t("On") },
        { value: "greater-than", label: t("After") },
        { value: "less-than", label: t("Before") },
      ];
    default:
      return [];
  }
}
