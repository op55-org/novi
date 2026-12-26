import type { BaseType } from "@novi/core";
import { exprText } from "./display.ts";
import type { ResolvedExpr } from "./resolved.ts";
import { familyOf } from "./types.ts";

/**
 * The words that refuse a value for its type: "Sum needs a number, and
 * Price is text." The resolver and the checks functions make of their own
 * arguments say it here, so each names the column to look at and what it
 * is, which is enough to act on when a sync changed a column's type under
 * a saved question.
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

/** Why a function refuses a value: what it needs ("a number"), and what the value is. */
export function typeRefusal(who: string, need: string, value: ResolvedExpr): string {
  return `${who} needs ${need}, and ${valueIs(value)}.`;
}

/** Why a function refuses two values that do not go together: what each is. */
export function mixedTypes(who: string, first: ResolvedExpr, other: ResolvedExpr): string {
  const second =
    first.kind === "literal" && other.kind === "literal"
      ? `another is ${kindOf(other.type) ?? "another kind of value"}`
      : valueIs(other);
  return `${who} needs values of one type: ${valueIs(first)}, and ${second}.`;
}
