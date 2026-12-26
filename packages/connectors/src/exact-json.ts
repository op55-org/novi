/**
 * JSON whose numbers keep the text they were written as, for engines that
 * answer in JSON: a 64-bit whole number or a long decimal is never rounded
 * through a double, on the way in or out.
 */

/** A number of a JSON text, kept as that text (`JSON.rawJSON`). */
export interface RawNumber {
  readonly rawJSON: string;
}

/** `JSON.rawJSON` and `JSON.isRawJSON`, which Node has and TypeScript's library does not yet declare. */
const JSON_RAW = JSON as unknown as {
  rawJSON(text: string): RawNumber;
  isRawJSON(value: unknown): boolean;
};

/** Whether `value` is a number as `exactNumbers` leaves it. */
export const isRawNumber = (value: unknown): value is RawNumber =>
  typeof value === "object" && value !== null && JSON_RAW.isRawJSON(value);

/**
 * A whole number's digits as a JSON number, written as they are where the
 * value is sent (`JSON.stringify` keeps raw JSON). Throws on anything but
 * an optional sign and digits.
 */
export function rawNumber(digits: string): unknown {
  if (!/^-?\d+$/.test(digits)) throw new TypeError("Only whole numbers are sent as their digits.");
  return JSON_RAW.rawJSON(digits);
}

/** Parses JSON with each number kept as the text it was written as (`RawNumber`). */
export function exactNumbers(text: string): unknown {
  return JSON.parse(text, (_key, value: unknown, context?: { source?: string }) =>
    typeof value === "number" && context?.source !== undefined
      ? JSON_RAW.rawJSON(context.source)
      : value,
  );
}
