import { roundLarge } from "../compile/functions.ts";
import { join, raw, type Sql, sql } from "../sql.ts";

/**
 * A double as an engine shows it, its 15 significant digits, for an engine
 * whose own rounding of a double works on its binary value (Redshift,
 * Snowflake): 1.005 is stored a little below itself, and rounded to two
 * places as stored gives 1.00 where a person reads 1.01.
 */

/** An exact decimal rounded to a constant number of places. */
export type RoundedTo = (exact: Sql, places: number) => Sql;

const plainly: RoundedTo = (exact, places) => sql`ROUND(${exact}, ${raw(String(places))})`;

/** Whether a double's 15 digits are written without an exponent: from 0.0001 up to 10^15. */
const plainlyWritten = (value: Sql): Sql =>
  sql`ABS(${value}) >= 0.0001 AND ABS(${value}) < 1000000000000000`;

/** The decimal a range of doubles is cast to: the powers of ten it covers, and its places. */
interface Shown {
  from: number;
  to: number;
  places: number;
}

/** The doubles whose 15 digits are written without an exponent. */
const PLAIN: Shown = { from: 14, to: -4, places: 18 };

/**
 * A double within `shown` as a decimal of its 15 significant digits: rounded
 * to as many places as leave 15 digits, by its magnitude, whatever number of
 * digits the engine writes. Its cast to a decimal need only be right to 16
 * digits. `rounded` must give every number of places one type, since a
 * choice among them has one.
 */
function fifteenDigits(value: Sql, rounded: RoundedTo, shown = PLAIN): Sql {
  const exact = sql`CAST(${value} AS DECIMAL(38, ${raw(String(shown.places))}))`;
  const branches: Sql[] = [];
  for (let power = shown.from; power >= shown.to; power--) {
    const places = 14 - power;
    branches.push(sql`WHEN ABS(${value}) >= ${raw(`1e${power}`)} THEN ${rounded(exact, places)}`);
  }
  return sql`(CASE ${join(branches, " ")} END)`;
}

/**
 * A double as text of its 15 significant digits, without trailing zeros;
 * where that takes an exponent (below 0.0001, from 10^15), and for zero, as
 * the engine writes it as `type`.
 */
export function fifteenDigitText(value: Sql, type: string, rounded = plainly): Sql {
  const shown = sql`RTRIM(RTRIM(CAST(${fifteenDigits(value, rounded)} AS VARCHAR(64)), '0'), '.')`;
  return sql`(CASE WHEN ${plainlyWritten(value)} THEN ${shown} ELSE CAST(${value} AS ${raw(type)}) END)`;
}

/**
 * A double rounded to `places`, halves away from zero, as the decimal of
 * its 15 significant digits where that is written without an exponent;
 * elsewhere `itself`, how the engine rounds the double.
 */
export function roundFifteenDigits(
  value: Sql,
  places: number,
  rounded = plainly,
  itself = sql`ROUND(${value}, ${raw(String(places))})`,
): Sql {
  const digits = raw(String(places));
  return sql`(CASE WHEN ${plainlyWritten(value)} THEN CAST(ROUND(${fifteenDigits(value, rounded)}, ${digits}) AS DOUBLE PRECISION) WHEN ABS(${value}) >= 1e19 THEN ${roundLarge(value, places, itself)} ELSE ${itself} END)`;
}

/**
 * The same for a double below 0.0001, where the engine's own rounding works
 * on the binary value there too: `itself` of `roundFifteenDigits`. One below
 * a tenth of the last place kept rounds to zero however it is rounded.
 */
export function roundSmallDigits(value: Sql, places: number, rounded: RoundedTo): Sql {
  const digits = raw(String(places));
  const itself = sql`ROUND(${value}, ${digits})`;
  const shown: Shown = { from: PLAIN.to - 1, to: -places - 1, places: 37 };
  if (shown.to > shown.from) return itself;
  return sql`(CASE WHEN ABS(${value}) < 0.0001 AND ABS(${value}) >= ${raw(`1e${shown.to}`)} THEN CAST(ROUND(${fifteenDigits(value, rounded, shown)}, ${digits}) AS DOUBLE PRECISION) ELSE ${itself} END)`;
}
