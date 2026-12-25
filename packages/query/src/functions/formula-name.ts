import type { FunctionDef } from "./registry.ts";

/**
 * A function's name in formulas: its registry name in camel case
 * (`count-distinct` is `countDistinct`), or for an operator its display
 * name (`+` is `add`), used where it is not written between its arguments.
 */
export function formulaName(def: Pick<FunctionDef, "name" | "displayName">): string {
  const base = /^[A-Za-z][A-Za-z0-9-]*$/.test(def.name) ? def.name : def.displayName;
  const words = base.split(/[^A-Za-z0-9]+/).filter((word) => word !== "");
  return words
    .map((word, index) =>
      index === 0 ? word.toLowerCase() : word[0]?.toUpperCase() + word.slice(1).toLowerCase(),
    )
    .join("");
}

/** A function's formula name as formulas are read: without regard to case. */
export const formulaKey = (def: Pick<FunctionDef, "name" | "displayName">): string =>
  formulaName(def).toLowerCase();

/** Constants written as a word and a value in parentheses: `date("2026-01-15")`. */
export const LITERAL_FORMS: ReadonlySet<string> = new Set(["date", "datetime", "number"]);
/** Constants that are a word. */
export const LITERAL_WORDS: ReadonlySet<string> = new Set(["true", "false", "null"]);
/** What formulas read as something of their own where a function's name would be, in lower case. */
export const FORMULA_WORDS: ReadonlySet<string> = new Set([
  ...LITERAL_FORMS,
  ...LITERAL_WORDS,
  "attribute",
]);
