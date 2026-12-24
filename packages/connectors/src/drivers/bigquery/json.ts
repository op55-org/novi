/**
 * Reading Google's JSON, whose shape is checked where each part is read: a
 * part that is not what the reference says it is reads as absent. A 64-bit
 * number arrives as text.
 */

export type JsonObject = Record<string, unknown>;

/** An object's members, or none for anything else. */
export const objectOf = (value: unknown): JsonObject =>
  typeof value === "object" && value !== null && !Array.isArray(value) ? (value as JsonObject) : {};

/** A list's items, or none for anything else. */
export const listOf = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);

/** Text that is not empty. */
export const textOf = (value: unknown): string | undefined =>
  typeof value === "string" && value !== "" ? value : undefined;

/** A whole number of zero or more, as a number or as its digits. */
export function countOf(value: unknown): number | undefined {
  const count = typeof value === "string" && /^\d+$/.test(value) ? Number(value) : value;
  return typeof count === "number" && Number.isFinite(count) && count >= 0 ? count : undefined;
}
