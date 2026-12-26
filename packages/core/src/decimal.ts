import { withoutEndZeroes } from "./parameter-input.ts";

/** A number as databases and JavaScript write one, with or without an exponent. */
const DECIMAL = /^([+-]?)(\d*)(?:\.(\d*))?(?:e([+-]?\d+))?$/i;

/** A number's digits in plain decimal notation, without an exponent; undefined where it is none. */
export function plainDecimal(text: string): string | undefined {
  const match = DECIMAL.exec(text.trim());
  if (match === null) return undefined;
  const [, sign = "", whole = "", part = "", power = "0"] = match;
  if (whole === "" && part === "") return undefined;
  const shift = Number(power);
  if (!Number.isSafeInteger(shift) || Math.abs(shift) > 400) return undefined;
  const all = `${whole}${part}`;
  // Where the point falls in `all`, its digits padded with zeros to reach it.
  const at = whole.length + shift;
  const padded = at <= 0 ? `${"0".repeat(1 - at)}${all}` : all.padEnd(at, "0");
  const cut = Math.max(at, 1);
  const head = padded.slice(0, cut).replace(/^0+(?=\d)/, "") || "0";
  const tail = withoutEndZeroes(padded.slice(cut));
  const body = tail === "" ? head : `${head}.${tail}`;
  return sign === "-" && /[1-9]/.test(body) ? `-${body}` : body;
}
