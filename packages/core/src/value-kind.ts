/** The kind carried by a driver value with no declared type. This
 * function is also passed into engine workers as source text. */
export function valueKind(value: unknown): "integer" | "float" | "string" | "binary" | "unknown" {
  if (typeof value === "bigint") return "integer";
  // An integral double outside the safe range may already have lost digits.
  if (typeof value === "number") return Number.isSafeInteger(value) ? "integer" : "float";
  if (typeof value === "string") return "string";
  if (typeof value === "object" && value !== null && "byteLength" in value) return "binary";
  return "unknown";
}
