import { dateRangeSchema, type Parameter, type ParameterValue } from "@novi/core";
import { hasValue, relativeText } from "@novi/query";
import { locale, t } from "../../../i18n/index.ts";
import { pickPeriods, samePeriod } from "../../filters/index.ts";

/** The quick ranges a date range filter offers first, in order. */
export const QUICK_RANGES = [
  "today",
  "previous-7-days",
  "previous-30-days",
  "this-month",
  "this-quarter",
  "this-year",
] as const;

const DAY = /^\d{4}-\d{2}-\d{2}$/;

/** A day or an instant, written for the locale: "5 Dec 2026". */
export function dayWords(text: string): string {
  const date = DAY.test(text) ? new Date(`${text}T00:00:00Z`) : new Date(text);
  if (Number.isNaN(date.getTime())) return text;
  return new Intl.DateTimeFormat(locale(), {
    dateStyle: "medium",
    ...(DAY.test(text) ? { timeZone: "UTC" } : {}),
  }).format(date);
}

/** Two ends of a range, written as one: "1 Jan 2026 – 31 Jan 2026", "From 1 Jan 2026". */
export function rangeWords(from: string | null, to: string | null): string {
  if (from && to) return t("{from} – {to}", { from: dayWords(from), to: dayWords(to) });
  if (from) return t("From {day}", { day: dayWords(from) });
  if (to) return t("Until {day}", { day: dayWords(to) });
  return "";
}

const capital = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);

/** A filter's value in a few words, for its place in the bar; empty when it has none. */
export function valueWords(parameter: Parameter, value: ParameterValue): string {
  if (!hasValue(value)) return "";
  if (parameter.type === "date-range") {
    const range = dateRangeSchema.safeParse(value);
    if (!range.success) return "";
    if (range.data.type === "absolute") return rangeWords(range.data.from, range.data.to);
    const { direction, amount, unit, includeCurrent } = range.data;
    const period = { direction, amount, unit, includeCurrent };
    const quick = pickPeriods(QUICK_RANGES).find((entry) => samePeriod(entry.period, period));
    return quick ? quick.label : capital(relativeText(period));
  }
  if (parameter.type === "boolean") return value === true ? t("Yes") : t("No");
  if (parameter.type === "date" && typeof value === "string") return dayWords(value);
  const list = Array.isArray(value) ? value : [value];
  const first = String(list[0] ?? "");
  const operator = parameter.operator ?? "equals";
  if (operator === "between" && list.length === 2) {
    return t("{from} – {to}", { from: first, to: String(list[1]) });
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
