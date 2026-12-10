/**
 * The series of a chart split by a grouping with several measures: a pair
 * of a measure and a value of the grouping each ("Revenue, North"), as
 * Herceg draws them. Settings set for one are stored by its key.
 */

/**
 * A pair's key in per-series settings: JSON of its measure's column name
 * and its value, `["sum_total","North"]`, which no measure's name is and
 * no value a database returns reads as.
 */
export function pairKey(measure: string, value: string): string {
  return JSON.stringify([measure, value]);
}

/** The measure and the value a pair's key names; undefined for any other key. */
export function pairOf(key: string): { measure: string; value: string } | undefined {
  if (!key.startsWith('["')) return undefined;
  try {
    const parts: unknown = JSON.parse(key);
    if (
      Array.isArray(parts) &&
      parts.length === 2 &&
      typeof parts[0] === "string" &&
      typeof parts[1] === "string"
    ) {
      return { measure: parts[0], value: parts[1] };
    }
  } catch {
    // Not JSON: a value that starts like it.
  }
  return undefined;
}

/**
 * How Herceg names a pair where a color scale looks it up: its measure's
 * column name and its value, as stored, joined by a comma and a space.
 */
export function pairLookup(measure: string, value: string): string {
  return `${measure}, ${value}`;
}
