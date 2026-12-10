import { formatLocal } from "@novi/core";
import type { ListChoice, ListSubject } from "../dialect.ts";
import { listParam, type ParamKind, type Sql } from "../sql.ts";
import { fullDigits, spaced } from "./common.ts";

/**
 * ClickHouse's lists of choices (`in`, `not-in`): one `Array` parameter,
 * `x IN {p1:Array(Int64)}`, so a list of any length is one of the 1,000
 * values a request may carry.
 *
 * ClickHouse converts a list's values to the type of what it is compared
 * with, and refuses a decimal against whole numbers or doubles; parsing
 * text, it wraps a whole number past its type (300 as an `Int8` is 44) and
 * cuts places past a decimal's scale (1.00005 as a `Decimal(19, 4)` is
 * 1.0000). So a list of numbers compared with a column of a known number
 * type is written in that type, and a choice that is no value of it (a
 * fraction against whole numbers, a number past the type's range, more
 * places than the scale) is left out: it matches nothing, as comparing
 * with it does on every engine, and the rest of the list still applies.
 * The column then meets a list of its own type, so its index serves it.
 */

/** The longest text one parameter may be (`http_max_field_value_size`). */
const MAX_LIST_BYTES = 131_072;

/** A whole-number, decimal, or double type of ClickHouse. */
type NumberType =
  | { kind: "whole"; signed: boolean; bits: number }
  | { kind: "decimal"; precision: number; scale: number }
  | { kind: "double" };

/** The precision of `Decimal32(S)` and its kin, by their width. */
const DECIMAL_PRECISION: Readonly<Record<string, number>> = {
  "32": 9,
  "64": 18,
  "128": 38,
  "256": 76,
};

/** A type that keeps the values of the type it wraps. */
const WRAPPER = /^(?:Nullable|LowCardinality)\((.*)\)$/s;

/**
 * The number type a ClickHouse type name stands for (`Nullable(UInt64)`,
 * `Decimal(19, 4)`, `Decimal64(4)`, `Float32`), or undefined for any other.
 */
function numberType(name: string | undefined): NumberType | undefined {
  if (name === undefined) return undefined;
  let type = name.trim();
  for (let inner = WRAPPER.exec(type); inner !== null; inner = WRAPPER.exec(type)) {
    type = (inner[1] ?? "").trim();
  }
  const whole = /^(U?)Int(8|16|32|64|128|256)$/.exec(type);
  if (whole !== null) return { kind: "whole", signed: whole[1] === "", bits: Number(whole[2]) };
  if (/^Float(32|64)$/.test(type)) return { kind: "double" };
  const sized = /^Decimal(32|64|128|256)\(\s*(\d+)\s*\)$/.exec(type);
  const decimal = /^Decimal\(\s*(\d+)\s*(?:,\s*(\d+)\s*)?\)$/.exec(type);
  const precision =
    (sized !== null ? DECIMAL_PRECISION[sized[1] ?? ""] : Number(decimal?.[1])) ?? Number.NaN;
  const scale = Number((sized !== null ? sized[2] : decimal?.[2]) ?? 0);
  if (!(precision >= 1 && precision <= 76 && scale <= precision)) return undefined;
  return { kind: "decimal", precision, scale };
}

/**
 * The number type a list compared with `subject` is written in: the
 * column's own; for a value of no known type, one that holds every value
 * of its kind (`Int256`, a `Decimal(76, S)` with the choices' most places,
 * `Float64`), which ClickHouse converts to the value's own exactly or
 * leaves out.
 */
function listType(subject: ListSubject, choices: readonly ListChoice[]): NumberType | undefined {
  const own = numberType(subject.databaseType);
  if (own !== undefined) return own;
  switch (subject.type) {
    case "integer":
      return { kind: "whole", signed: true, bits: 256 };
    case "float":
      return { kind: "double" };
    case "decimal": {
      const places = choices.map((choice) => fullDigits(String(choice.value))?.places.length ?? 0);
      return { kind: "decimal", precision: 76, scale: Math.min(76, Math.max(0, ...places)) };
    }
    default:
      return undefined;
  }
}

/** The type's name as ClickHouse writes it, from its parts alone. */
function typeName(type: NumberType): string {
  switch (type.kind) {
    case "whole":
      return `${type.signed ? "" : "U"}Int${type.bits}`;
    case "decimal":
      return `Decimal(${type.precision}, ${type.scale})`;
    case "double":
      return "Float64";
  }
}

/**
 * A choice written as a value of `type`, or undefined where no value of the
 * type equals it. A double column is compared with the double nearest each
 * choice, as every engine compares a double with a number.
 */
function choiceAs(choice: ListChoice, type: NumberType): string | undefined {
  if (typeof choice.value === "boolean") return undefined;
  if (type.kind === "double") {
    const value = Number(choice.value);
    return Number.isFinite(value) ? String(value) : undefined;
  }
  const digits = fullDigits(choice.value);
  if (digits === null) return undefined;
  const { whole, places } = digits;
  const sign = digits.negative ? "-" : "";
  if (type.kind === "whole") {
    if (places !== "") return undefined;
    const value = BigInt(`${sign}${whole || "0"}`);
    const bits = BigInt(type.bits);
    const [low, high] = type.signed
      ? [-(2n ** (bits - 1n)), 2n ** (bits - 1n) - 1n]
      : [0n, 2n ** bits - 1n];
    return value >= low && value <= high ? value.toString() : undefined;
  }
  if (places.length > type.scale || whole.length > type.precision - type.scale) return undefined;
  return `${sign}${whole || "0"}${places === "" ? "" : `.${places}`}`;
}

/** Text as ClickHouse quotes it inside a list: `'` and `\` and control characters escaped. */
const quotedInList = (value: string | number | boolean): string =>
  `'${String(value).replace(/[\\'\n\r\t\0]/g, (char) =>
    char === "\n"
      ? "\\n"
      : char === "\r"
        ? "\\r"
        : char === "\t"
          ? "\\t"
          : char === "\0"
            ? "\\0"
            : `\\${char}`,
  )}'`;

/**
 * How each kind of constant is written in a list ClickHouse reads as an
 * `Array` of the kind's own type (`paramType`), where it is not written in
 * the type of a number it is compared with: times as readings, which it
 * converts exactly to the type compared with or leaves out (a time with
 * milliseconds against a `DateTime`). A kind not here is bound a value at
 * a time.
 */
const LIST_ELEMENTS: Partial<Record<ParamKind, (value: string | number | boolean) => string>> = {
  integer: (value) => String(value),
  number: (value) => String(value),
  boolean: (value) => (value === true ? "true" : "false"),
  text: quotedInList,
  zone: quotedInList,
  date: quotedInList,
  local: (value) => quotedInList(spaced(String(value))),
  instant: (value) => quotedInList(spaced(formatLocal(value as number, "UTC"))),
};

const NUMBER_KINDS: ReadonlySet<ParamKind> = new Set(["integer", "number", "exact"]);

/** ClickHouse's `Dialect.bindList`. */
export function bindList(
  choices: readonly ListChoice[],
  subject: ListSubject,
): Sql | { refused: string } | undefined {
  const fits = (texts: readonly string[]) =>
    new TextEncoder().encode(`[${texts.join(",")}]`).length <= MAX_LIST_BYTES;
  const refused = {
    refused: `This question compares a value with ${choices.length} choices, more than ClickHouse takes in one list (128 KiB of text). Use fewer choices, or shorter ones.`,
  };
  const type = choices.every((choice) => NUMBER_KINDS.has(choice.kind))
    ? listType(subject, choices)
    : undefined;
  if (type !== undefined) {
    const texts: string[] = [];
    for (const choice of choices) {
      const text = choiceAs(choice, type);
      if (text !== undefined) texts.push(text);
    }
    if (!fits(texts)) return refused;
    const element = type.kind === "double" ? "number" : "exact";
    return listParam(`[${texts.join(",")}]`, element, typeName(type));
  }
  const kind = choices[0]?.kind;
  const write = kind === undefined ? undefined : LIST_ELEMENTS[kind];
  if (kind === undefined || write === undefined) return undefined;
  if (choices.some((choice) => choice.kind !== kind)) return undefined;
  const texts = choices.map((choice) => write(choice.value));
  if (!fits(texts)) return refused;
  return listParam(`[${texts.join(",")}]`, kind);
}
