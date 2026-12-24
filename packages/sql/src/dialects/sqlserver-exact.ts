import type { DecimalRules, Digits } from "./exact.ts";

/**
 * Decimals in SQL Server, by the rules of "Precision, scale, and length"
 * in its reference. A product is declared with every digit it needs (the
 * operands' together, and one more), a sum with one more whole digit than
 * the larger operand; a type holds 38. Where a result needs more, its
 * places are cut to make room for its whole digits, and the value is
 * rounded to them without an error: `decimal(20, 10)` multiplied by itself
 * keeps 17 of its 20 places. A product with at most six places keeps them
 * all whatever it needs, and fails where its whole digits do not fit. So a
 * calculation whose places would be cut is refused before it runs, and any
 * other is exact or fails with the error of a number too large.
 *
 * A total is a `decimal(38, s)` with the places of its column, so it is
 * exact, or too large. A choice between values takes the most whole digits
 * and the most places of any, and cuts places likewise.
 */

/** The most digits a type holds. */
const MOST = 38;
/** The places a product keeps however many digits it needs. */
const KEPT_PLACES = 6;

/** The digits of each type of whole number, and of money, as arithmetic reads them. */
const FIXED: Readonly<Record<string, Digits>> = {
  tinyint: { precision: 3, scale: 0 },
  smallint: { precision: 5, scale: 0 },
  int: { precision: 10, scale: 0 },
  bigint: { precision: 19, scale: 0 },
  money: { precision: 19, scale: 4 },
  smallmoney: { precision: 10, scale: 4 },
};

/** The digits of a type as SQL Server names it (`decimal(10,2)`, `int`, `money`), where it is an exact number. */
export function typeDigits(type: string): Digits | null {
  const name = type.trim().toLowerCase();
  const decimal = /^(?:decimal|numeric)\s*\(\s*(\d+)\s*(?:,\s*(\d+)\s*)?\)$/.exec(name);
  if (decimal !== null) {
    return { precision: Number(decimal[1]), scale: Number(decimal[2] ?? 0) };
  }
  return Object.hasOwn(FIXED, name) ? (FIXED[name] as Digits) : null;
}

/** What SQL Server computes exactly, or fails. */
export const SQLSERVER_DECIMALS: DecimalRules = {
  engine: "SQL Server",
  typeDigits,
  anyWhole: { precision: 19, scale: 0 },
  product(digits) {
    const [first, ...rest] = digits;
    if (first === undefined) return null;
    let product = first;
    for (const each of rest) {
      const precision = product.precision + each.precision + 1;
      const scale = product.scale + each.scale;
      if (precision > MOST && scale > KEPT_PLACES) return null;
      product = { precision: Math.min(precision, MOST), scale };
    }
    return product;
  },
  sum(digits) {
    const [first, ...rest] = digits;
    if (first === undefined) return null;
    let sum = first;
    for (const each of rest) {
      const whole = Math.max(sum.precision - sum.scale, each.precision - each.scale);
      const scale = Math.max(sum.scale, each.scale);
      if (whole + scale > MOST) return null;
      sum = { precision: Math.min(whole + scale + 1, MOST), scale };
    }
    return sum;
  },
  total: ({ scale }) => ({ precision: MOST, scale }),
  most: MOST,
};
