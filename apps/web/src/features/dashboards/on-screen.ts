import {
  type Parameter,
  type ParameterValue,
  type ParameterValues,
  parameterOperator,
} from "@novi/core";
import { hasValue } from "@novi/query";
import { t } from "../../i18n/index.ts";
import { chosenValue } from "./filterbar/FilterBar.tsx";
import { valueWords } from "./filterbar/words.ts";
import { decodeValue, withPageValue, writeValue } from "./filters.ts";

/** What a page shows other than as it opens by itself, for a link that opens the same. */
export interface OnScreen {
  /** What the link keeps: filters, or only the tab shown. */
  what: "filters" | "tab";
  /** It in words: "Status is Completed · Tab: Notes". */
  words: string;
  /** The search of an address that holds it, and nothing else the page keeps in its own. */
  search: Record<string, unknown>;
}

/** A filter with its value as a condition: "Status is Completed", "Total is more than 5". */
function conditionWords(parameter: Parameter, value: ParameterValue, timeZone: string): string {
  const { name } = parameter;
  if (!hasValue(value)) return t("{name} is cleared", { name });
  const words = valueWords(parameter, value, timeZone);
  const operator = parameterOperator(parameter);
  if (operator === "between") return `${name}: ${words}`;
  if (operator === "equals") return t("{name} is {value}", { name, value: words });
  // The words start with the comparison, which goes on the sentence here.
  const compared = words.charAt(0).toLocaleLowerCase() + words.slice(1);
  return operator === "contains" || operator === "starts-with"
    ? `${name} ${compared}`
    : t("{name} is {value}", { name, value: compared });
}

/**
 * What the page shows that its bare address would not, or null for nothing.
 * It is made from the values themselves, never from the page's address,
 * which also holds what is this person's alone: the auto-refresh, a card
 * expanded, a question being added. `tab` is the tab shown where the page
 * would open on another.
 */
export function onScreen(
  parameters: readonly Parameter[],
  values: ParameterValues,
  timeZone: string,
  tab?: { id: string; name: string },
): OnScreen | null {
  let search: Record<string, unknown> = {};
  const words: string[] = [];
  for (const parameter of parameters) {
    if (!Object.hasOwn(values, parameter.id)) continue;
    // One the filter cannot take is left out, as an address that holds it would be read.
    const given = decodeValue(parameter, values[parameter.id] ?? null);
    const value = given === undefined ? undefined : chosenValue(parameter, given);
    if (value === undefined) continue;
    search = writeValue(search, parameter, value);
    words.push(conditionWords(parameter, value, timeZone));
  }
  const what = words.length > 0 ? "filters" : "tab";
  if (tab) {
    search = withPageValue(search, "tab", tab.id, parameters);
    words.push(t("Tab: {name}", { name: tab.name }));
  }
  return words.length > 0 ? { what, words: words.join(" · "), search } : null;
}
