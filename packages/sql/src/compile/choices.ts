import { type FunctionDef, familyOf, type ResolvedExpr, type ResolvedQuery } from "@novi/query";
import type { Compiled, Dialect, FunctionWriter } from "../dialect.ts";
import { sql } from "../sql.ts";
import { storedColumn } from "./expr.ts";

/**
 * Whether a value may be chosen from a list to filter by: the compiler's
 * own function, which no question names (`ofChoices` puts it in).
 */
export const IS_CHOICE: FunctionDef = {
  name: "novi-is-choice",
  presence: true,
  kind: "scalar",
  category: "comparison",
  displayName: "Can be chosen",
  description: "Whether a filter for the value as it is shown finds its rows.",
  params: [{ name: "value", type: "any" }],
  returns: "boolean",
  missing: "never",
};

/** `IS_CHOICE`: of an engine that keeps bytes under any type, every value but bytes. */
export const isChoice: FunctionWriter = (context) => {
  const [value] = context.args as [Compiled];
  const { isBytes } = context.dialect;
  if (!isBytes) return context.unsupported("This database keeps bytes in columns of their own.");
  return { sql: sql`(NOT ${isBytes(storedColumn(value))})`, type: "boolean", definite: true };
};

/** Types whose values are never shown as bytes are: what is no number or time is missing. */
const TOLD_APART = new Set(["number", "temporal", "boolean"]);

/**
 * A query whose last step lists the values of its grouping to filter by,
 * without those that are bytes (`Dialect.isBytes`): a result shows their
 * size alone, which no row equals.
 */
export function ofChoices(resolved: ResolvedQuery, dialect: Dialect): ResolvedQuery {
  const last = resolved.stages.at(-1);
  const listed = last?.breakouts[0]?.expr;
  if (!dialect.isBytes || !last || !listed || TOLD_APART.has(familyOf(listed.type)))
    return resolved;
  const choice: ResolvedExpr = {
    kind: "call",
    fn: IS_CHOICE,
    args: [listed],
    options: {},
    aggregate: false,
    type: "boolean",
    path: listed.path,
  };
  return {
    ...resolved,
    stages: [...resolved.stages.slice(0, -1), { ...last, filters: [...last.filters, choice] }],
  };
}
