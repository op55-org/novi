import type { Parameter, ParameterValue } from "@novi/core";
import { dayWords as day, parameterValuesFor, rangeWords as range } from "@novi/query";
import { locale, t } from "../../../i18n/index.ts";

export { QUICK_RANGES } from "@novi/query";

/** A day in the active language. */
export const dayWords = (text: string) => day(text, locale());
/** A range on the report clock. */
export const rangeWords = (from: string | null, to: string | null, zone: string) =>
  range(from, to, zone, locale(), t);
/** The dashboard filter's displayed value. */
export const valueWords = (parameter: Parameter, v: ParameterValue, zone: string) =>
  parameterValuesFor(parameter).words(v, zone, locale(), t);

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
