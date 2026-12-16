/** Shared by the result collector and the SQL readers. The factory travels
 * as source to SQLite workers, so it depends only on built-ins. */
export function resultReaders() {
  const MAX_NUMBER_TEXT = 400;
  const EPOCH_LIMIT = 8.64e15;
  const INTEGER_TEXT = /^[+-]?\d+$/;
  const NUMBER_TEXT = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i;
  const yes = new Set(["true", "t", "1", "yes", "y", "on"]);
  const no = new Set(["false", "f", "0", "no", "n", "off"]);
  function numberText(value: string): string | null {
    if (value.length > MAX_NUMBER_TEXT + 64) return null;
    const text = value.trim();
    return text.length > MAX_NUMBER_TEXT ? null : text;
  }
  function flag(value: unknown): boolean | undefined {
    if (typeof value === "boolean") return value;
    if (typeof value === "number" || typeof value === "bigint") return value !== 0 && value !== 0n;
    if (typeof value !== "string") return;
    const text = value.trim().toLowerCase();
    if (yes.has(text)) return true;
    if (no.has(text)) return false;
  }
  return { MAX_NUMBER_TEXT, EPOCH_LIMIT, INTEGER_TEXT, NUMBER_TEXT, numberText, flag };
}
/** The limits and parsers used when a result column is read. */
export const RESULT_READERS = resultReaders();
