import type { BaseType, ColumnInfo, LiteralExpr, TypeFamily } from "@novi/core";
import {
  decimalDigits,
  isDateOnly,
  numberValue,
  parseTime,
  typeFamily,
  withoutEndZeroes,
} from "@novi/core";

/**
 * Types of expressions: the base type a column has once how it stores times
 * is taken into account, the type of a literal, and which types fit together.
 */

/**
 * A column's type as queries see it. A column an admin says holds times (ISO
 * text, epoch numbers) is a datetime whatever the database calls it, and one
 * stored as a calendar day is a date.
 */
export function columnType(column: Pick<ColumnInfo, "baseType" | "temporalStorage">): BaseType {
  switch (column.temporalStorage) {
    case null:
      return column.baseType;
    case "date":
      return "date";
    default:
      return column.baseType === "date" ? "date" : "datetime";
  }
}

/** The type of a constant. Null has no type of its own (`unknown`) and fits anywhere. */
export function literalType(literal: LiteralExpr): BaseType {
  if (literal.as === "date") return "date";
  if (literal.as === "datetime") return "datetime";
  if (literal.as === "number") {
    return typeof literal.value === "string" && literal.value.includes(".") ? "decimal" : "integer";
  }
  const value = literal.value;
  if (value === null) return "unknown";
  if (typeof value === "boolean") return "boolean";
  // A whole number past 64 bits written as a number is a double (1e100).
  if (typeof value === "number") {
    return Number.isInteger(value) && Math.abs(value) < 2 ** 63 ? "integer" : "float";
  }
  return "string";
}

/** What is wrong with a literal, if anything: a date or datetime that does not parse. */
export function literalProblem(literal: LiteralExpr): string | undefined {
  if (literal.as === undefined) {
    if (typeof literal.value === "number" && !Number.isFinite(literal.value)) {
      return "Numbers must be finite.";
    }
    return undefined;
  }
  if (literal.as === "number") {
    if (literal.value === null) return undefined;
    return typeof literal.value === "string" && EXACT_NUMBER.test(literal.value.trim())
      ? undefined
      : "An exact number is digits with an optional sign and point, at most 38 of them.";
  }
  if (typeof literal.value !== "string") {
    return literal.value === null ? undefined : "A date or time must be written as text.";
  }
  if (literal.as === "date") {
    return isDateOnly(literal.value.trim()) && validCalendar(literal.value)
      ? undefined
      : `"${literal.value}" is not a date (YYYY-MM-DD).`;
  }
  return parseTime(literal.value, "UTC") !== null && validCalendar(literal.value)
    ? undefined
    : `"${literal.value}" is not a date and time.`;
}

/** An exact number: an optional sign, digits, and an optional point and digits; at most 38 digits in all. */
const EXACT_NUMBER = /^[-+]?(?=(?:\d\.?){1,38}$)\d+(?:\.\d+)?$/;

const CALENDAR = /^\s*(-?\d{4,6})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2}))?)?/;

/** Whether the day and time a text starts with exist: no 13th month, no February 30th, no 25 o'clock. */
function validCalendar(text: string): boolean {
  const match = CALENDAR.exec(text);
  if (!match) return true;
  const [year, month, day] = [Number(match[1]), Number(match[2]), Number(match[3])];
  const lastDay = new Date(Date.UTC(year, month, 0)).getUTCDate();
  if (month < 1 || month > 12 || day < 1 || day > lastDay) return false;
  const [hour, minute, second] = [
    Number(match[4] ?? 0),
    Number(match[5] ?? 0),
    Number(match[6] ?? 0),
  ];
  return hour < 24 && minute < 60 && second < 60;
}

/** A type's family, with `unknown` (a missing value, or a type nobody knows) fitting every family. */
export function familyOf(type: BaseType): TypeFamily | "any" {
  return type === "unknown" ? "any" : typeFamily(type);
}

const TYPE_WORDS: Readonly<Record<BaseType, string>> = {
  string: "text",
  integer: "whole numbers",
  float: "floating-point numbers",
  decimal: "exact decimals",
  boolean: "true-or-false values",
  date: "dates",
  datetime: "dates and times",
  time: "times of day",
  json: "JSON, lists, or records",
  binary: "binary values",
  unknown: "values of this type",
};

/** Words for the values of a type, in messages: "cannot compute Variance of floating-point numbers". */
export const valuesOfType = (type: BaseType): string => TYPE_WORDS[type];

/** Whether expressions can combine these types. Stored columns joined by equality use `keyMatch`. */
export function compatible(a: BaseType, b: BaseType): boolean {
  const fa = familyOf(a);
  const fb = familyOf(b);
  return fa === "any" || fb === "any" || fa === fb;
}

/**
 * The type that holds values of both: numbers widen (integer, decimal,
 * float), a date and a datetime give a datetime. Undefined when they do not
 * fit together.
 */
export function commonType(a: BaseType, b: BaseType): BaseType | undefined {
  if (a === "unknown") return b;
  if (b === "unknown") return a;
  if (a === b) return a;
  const fa = typeFamily(a);
  if (fa !== typeFamily(b)) return undefined;
  if (fa === "number") {
    if (a === "float" || b === "float") return "float";
    return "decimal";
  }
  if (fa === "temporal") return "datetime";
  return fa === "other" ? "unknown" : a;
}

/** Whether values of the type have an order (numbers, text, times). */
export function ordered(type: BaseType): boolean {
  const family = familyOf(type);
  return family === "any" || family === "number" || family === "string" || family === "temporal";
}

// Of text without blanks at its ends. Each character has one place in them, so text that does not
// fit is known in one pass, however long it is.
const DECIMAL = /^([-+]?)(\d*)(?:\.(\d*))?$/;
const SCIENTIFIC = /^[-+]?(?:\d+(?:\.\d*)?|\.\d+)[eE][-+]?\d+$/;

/** Decimal digits without a sign, leading zeros, or trailing zeros after the point. */
function canonicalDecimal(whole: string, fraction: string): string {
  const integer = whole.replace(/^0+/, "") || "0";
  const decimals = withoutEndZeroes(fraction);
  return decimals === "" ? integer : `${integer}.${decimals}`;
}

/**
 * Text of a number as the value of a literal: a number when a double holds
 * it as written (`12`, `-0.5`, `1.50`, `1e3`), else its exact decimal digits
 * (`9007199254740993`, `9.007199254740993e15`, `0.12345678901234567890`)
 * with `as: "number"`, so no digit is lost on the way to the database.
 * Whole numbers past 2^53 written out are always exact digits, even those a
 * double happens to hold, so they compare with a database's integers as
 * integers. An exponent is read as every input's is (`numberValue`).
 * Undefined when it is not a number, or is digits past what databases hold
 * (38) that no double is.
 */
export function numberLiteral(
  given: string,
): { value: number; as?: undefined } | { value: string; as: "number" } | undefined {
  const text = given.trim();
  if (SCIENTIFIC.test(text)) {
    const read = numberValue(text);
    if (typeof read !== "string") return read === undefined ? undefined : { value: read };
    const value = Number(text);
    return read === decimalDigits(value) ? { value } : { value: read, as: "number" };
  }
  const match = DECIMAL.exec(text);
  if (!match) return undefined;
  const [, sign = "", whole = "", fraction = ""] = match;
  if (whole === "" && fraction === "") return undefined;
  const value = Number(text);
  if (!Number.isFinite(value)) return undefined;
  const written = canonicalDecimal(whole, fraction);
  const shown = String(Math.abs(value));
  const integral = Number.isInteger(value);
  if (!shown.includes("e") && shown === written && (!integral || Number.isSafeInteger(value))) {
    return { value };
  }
  const exact = `${sign === "-" && written !== "0" ? "-" : ""}${written}`;
  return literalProblem({ type: "literal", value: exact, as: "number" }) === undefined
    ? { value: exact, as: "number" }
    : undefined;
}
