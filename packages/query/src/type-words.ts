import type { BaseType } from "@novi/core";
import { exprText } from "./display.ts";
import type { ResolvedExpr } from "./resolved.ts";
import { familyOf } from "./types.ts";

/**
 * The words that refuse a value for its type: "Sum needs a number, and
 * Price is text." The resolver and the checks functions make of their own
 * arguments say it here, so each names the column to look at, what it is,
 * and what to do: a sync may have changed its type under a saved question,
 * because what it holds has changed.
 */

/** What a value of a type is, in words: "a number", "text"; undefined when it is not known. */
export function kindOf(type: BaseType): string | undefined {
  switch (familyOf(type)) {
    case "number":
      return "a number";
    case "string":
      return "text";
    case "boolean":
      return "a condition (true or false)";
    case "temporal":
      return "a date or time";
    case "other":
      return type === "json" ? "JSON" : type === "time" ? "a time of day" : "binary data";
    default:
      return undefined;
  }
}

/**
 * A value and what it is: "Price is text", "Lowercase gives text". A
 * constant is not written out, nor is what a calculation holds: a row
 * policy's refusal is read by the person the policy limits, who is not
 * told what it compares with.
 */
export function valueIs(value: ResolvedExpr): string {
  const kind = kindOf(value.type) ?? "another kind of value";
  switch (value.kind) {
    case "column":
    case "custom":
    case "output":
      return `${exprText(value)} is ${kind}`;
    case "call":
      return `${value.fn.displayName} gives ${kind}`;
    default:
      return `the value given is ${kind}`;
  }
}

/**
 * What to do about a column of a type that does not fit: a table's is typed
 * by its database, so its owner can correct it. `instead` comes first, where
 * something else can change; nothing is said of what is no column.
 */
function remedy(value: ResolvedExpr, instead = ""): string {
  if (value.kind !== "column") return "";
  const choose = instead === "" ? "Choose another field" : `${instead}, choose another field`;
  return value.column.read.type === "table"
    ? ` ${choose}, or correct ${exprText(value)} and sync again.`
    : ` ${choose}.`;
}

/** Why a function refuses a value: what it needs ("a number"), what the value is, and what to do. */
export function typeRefusal(who: string, need: string, value: ResolvedExpr): string {
  return `${who} needs ${need}, and ${valueIs(value)}.${remedy(value)}`;
}

/** Why a function refuses two values that do not go together: what each is, and what to do. */
export function mixedTypes(who: string, first: ResolvedExpr, other: ResolvedExpr): string {
  const second =
    first.kind === "literal" && other.kind === "literal"
      ? `another is ${kindOf(other.type) ?? "another kind of value"}`
      : valueIs(other);
  const [column, beside] = first.kind === "column" ? [first, other] : [other, first];
  // Of two columns either may be the wrong one.
  const done =
    beside.kind === "column"
      ? " Choose another field."
      : remedy(column, `Use ${kindOf(column.type) ?? "another kind of value"} there`);
  return `${who} needs values of one type: ${valueIs(first)}, and ${second}.${done}`;
}
