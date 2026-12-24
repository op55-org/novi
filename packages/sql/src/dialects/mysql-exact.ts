import type { DecimalRules, Digits } from "./exact.ts";

/**
 * Decimals in MySQL and MariaDB. Both multiply decimals in nine words of
 * nine digits, counted from each operand's declared digits (a column's
 * whole digits and places, not its value's), and where a product needs
 * more words they drop words of the operands' fractions without an error:
 * `2.000000000000000000000000000001` squared in a `DECIMAL(65, 30)` is
 * `4.000000000000000000000000000002`. A result keeps at most 65 digits and
 * at most the product's places after the point (30 on MySQL, 38 on
 * MariaDB). So the dialect works out the digits each product needs
 * (`Digits`), from a column's type, a constant's value, or its own earlier
 * results, and refuses before it runs one the server cannot compute
 * exactly, with the message for a number past what the engine holds. A sum
 * or a difference is computed in words too, the larger whole part's and a
 * word for a carry beside the places', and drops places where they need
 * more (`0.9999999999` plus 65 nines loses its last place), so it is held
 * to the same nine words; and a total of a column, to them with as many
 * more whole digits as a table's rows may add. The servers count the digits
 * of the type they declare for a value, which for a computed one (a total,
 * a rounded value, a choice between values) may be more than it can hold,
 * so an operand whose digits the dialect worked out is cast to them first
 * (`declared`), and the digits the rule counts are the ones the server does.
 */

/** Whole digits of the integer types: as many as their largest value has, signed and unsigned. */
const WHOLE: Record<string, readonly [number, number]> = {
  tinyint: [3, 3],
  smallint: [5, 5],
  mediumint: [7, 8],
  int: [10, 10],
  integer: [10, 10],
  bigint: [19, 20],
  year: [4, 4],
};

/** The most digits a whole number computed here has: a `BIGINT UNSIGNED`'s. */
const ANY_WHOLE: Digits = { precision: 20, scale: 0 };

/** The most digits any result keeps. */
const MAX_PRECISION = 65;
/** Digits in each word of the servers' decimal arithmetic, and the words a result is computed in. */
const WORD = 9;
const WORDS = 9;

const words = (digits: number): number => Math.ceil(digits / WORD);

/** The digits of a type as the server names it (`decimal(10,2) unsigned`, `int`), where it is an exact number. */
function typeDigits(type: string): Digits | null {
  const name = type.trim().toLowerCase();
  const decimal = /^(?:decimal|numeric|dec|fixed)\s*\(\s*(\d+)\s*(?:,\s*(\d+)\s*)?\)/.exec(name);
  if (decimal !== null) {
    return { precision: Number(decimal[1]), scale: Number(decimal[2] ?? 0) };
  }
  const whole = /^(tinyint|smallint|mediumint|integer|int|bigint|year)\b/.exec(name);
  if (whole !== null) {
    const [signed, unsigned] = WHOLE[whole[1] as string] as readonly [number, number];
    return { precision: /\bunsigned\b/.test(name) ? unsigned : signed, scale: 0 };
  }
  return null;
}

/**
 * The digits of the product of numbers of `digits`, where the servers
 * compute it exactly: its whole digits in words, and each operand's places
 * in words of their own, within the nine words of their arithmetic, and the
 * result within 65 digits and `places` after the point. Null otherwise.
 */
function productDigits(digits: readonly Digits[], places: number): Digits | null {
  const [first, ...rest] = digits;
  if (first === undefined) return null;
  let product = first;
  for (const each of rest) {
    const whole = product.precision - product.scale + (each.precision - each.scale);
    const scale = product.scale + each.scale;
    if (whole + scale > MAX_PRECISION || scale > places) return null;
    if (words(whole) + words(product.scale) + words(each.scale) > WORDS) return null;
    product = { precision: whole + scale, scale };
  }
  return product;
}

/** Rows a table may have, as whole digits a total may add: 15 holds 10^15 rows. */
const ROW_DIGITS = 15;

/** Whether the servers add numbers of `whole` digits before the point and `scale` after it exactly. */
const adds = (whole: number, scale: number, places: number): boolean =>
  whole + 1 + scale <= MAX_PRECISION && scale <= places && words(whole) + 1 + words(scale) <= WORDS;

/**
 * The digits of a sum or difference of numbers of `digits`, where the
 * servers compute it exactly, one term after another: the larger whole
 * part and a word for its carry, and the most places, within nine words
 * and 65 digits. Null otherwise.
 */
function sumDigits(digits: readonly Digits[], places: number): Digits | null {
  const [first, ...rest] = digits;
  if (first === undefined) return null;
  let sum = first;
  for (const each of rest) {
    const whole = Math.max(sum.precision - sum.scale, each.precision - each.scale);
    const scale = Math.max(sum.scale, each.scale);
    if (!adds(whole, scale, places)) return null;
    sum = { precision: whole + 1 + scale, scale };
  }
  return sum;
}

/**
 * What MySQL and MariaDB compute exactly, by `places`, the most digits a
 * result keeps after the point (30 on MySQL, 38 on MariaDB). A total is
 * refused where a running total over as many rows as a table may hold could
 * need more than the servers add exactly.
 */
export const mysqlDecimals = (engine: string, places: number): DecimalRules => ({
  engine,
  typeDigits,
  anyWhole: ANY_WHOLE,
  product: (digits) => productDigits(digits, places),
  sum: (digits) => sumDigits(digits, places),
  total: ({ precision, scale }) => {
    const whole = precision - scale + ROW_DIGITS;
    return adds(whole, scale, places) ? { precision: whole + 1 + scale, scale } : null;
  },
});
