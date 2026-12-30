import {
  type Parameter,
  type ParameterValue,
  parameterComparison,
  parameterOperator,
} from "@novi/core";
import {
  dayWords as day,
  type ParameterSource,
  parameterComparisons,
  parameterValuesFor,
  rangeWords as range,
  valueWords as words,
} from "@novi/query";
import { locale, t } from "../../../i18n/index.ts";

export { QUICK_RANGES } from "@novi/query";

/** A day in the active language. */
export const dayWords = (text: string) => day(text, locale());
/** A range on the report clock. */
export const rangeWords = (from: string | null, to: string | null, zone: string) =>
  range(from, to, zone, locale(), t);
/** The dashboard filter's displayed value. */
export const valueWords = (parameter: Parameter, v: ParameterValue, zone: string) =>
  words(parameter, v, zone, locale(), t);

type Comparison = NonNullable<Parameter["operator"]>;

/** What a comparison is called on a kind of filter. */
function comparisonLabel(type: Parameter["type"], operator: Comparison): string {
  const number = type === "number";
  const date = type === "date";
  switch (operator) {
    case "equals":
      return number ? t("Equal to") : date ? t("On") : t("Is");
    case "not-equals":
      return number ? t("Not equal to") : date ? t("Not on") : t("Is not");
    case "contains":
      return t("Contains");
    case "starts-with":
      return t("Starts with");
    case "between":
      return t("Between");
    case "greater-than":
      return date ? t("After") : t("More than");
    case "less-than":
      return date ? t("Before") : t("Less than");
  }
}

/**
 * The comparisons a kind of filter offers, with their names, as the query
 * library has them; none for a kind with one, which leaves nothing to choose.
 */
export function operatorsOf(type: Parameter["type"]): { value: Comparison; label: string }[] {
  const offered = parameterComparisons(type);
  if (offered.length < 2) return [];
  return offered.map((value) => ({ value, label: comparisonLabel(type, value) }));
}

/** A condition a dashboard's filter may have: what it asks, and its name. */
export interface Condition {
  value: string;
  label: string;
  asks: Pick<Parameter, "type" | "operator">;
}

/**
 * The conditions a filter may have on its column: its kind's comparisons,
 * and for a date, which is asked for as a period or as a day, those of
 * both.
 */
export function conditionsOf(type: Parameter["type"]): Condition[] {
  const dates = type === "date" || type === "date-range";
  const compared = dates ? "date" : type;
  const conditions = operatorsOf(compared).map(
    ({ value, label }): Condition => ({
      value,
      label,
      // Its kind's own comparison is asked by naming none.
      asks: { type: compared, operator: value === "equals" ? undefined : value },
    }),
  );
  if (!dates) return conditions;
  const period = { type: "date-range" as const, operator: undefined };
  return [{ value: "period", label: t("In a period"), asks: period }, ...conditions];
}

/** Whether a filter has this condition: a period's two comparisons are one. */
export function asksSo(parameter: Parameter, { asks }: Condition): boolean {
  if (parameter.type !== asks.type) return false;
  if (parameter.type === "date-range") return parameterComparison(parameter) !== undefined;
  return parameterOperator(parameter) === parameterOperator(asks);
}

/** What a filter without a list lets a person give it. */
function typedLabel(type: Parameter["type"]): string {
  switch (type) {
    case "text":
    case "number":
      return t("Whatever is typed");
    case "boolean":
      return t("Yes or no");
    case "date":
      return t("Any day");
    case "date-range":
      return t("Any period");
  }
}

/** Where a filter's choices may come from, as the query library has it, with their names. */
export function sourcesOf(parameter: Parameter): { value: ParameterSource; label: string }[] {
  const labels: Record<ParameterSource, string> = {
    targets: t("The values of its columns"),
    list: t("A list of its own"),
    typed: typedLabel(parameter.type),
  };
  return parameterValuesFor(parameter).sources.map((value) => ({ value, label: labels[value] }));
}
