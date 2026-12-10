/**
 * The series of a chart split by a grouping with several measures: a pair
 * of a measure and a value of the grouping each ("Revenue, North"), as
 * Herceg draws them. Settings set for one are stored by its key; Herceg's
 * scales and names take it by its parts (`seriesPair`).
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
 * How a pair is named where no name is set for it: its measure's name,
 * then its value's ("Revenue, North"). The measure comes first because
 * pairs are listed, colored, and stacked measure by measure, so a legend
 * reads in runs of one measure. Herceg writes it from the parts
 * (`PAIR_LABEL`); Novi writes it the same way where it names a pair itself.
 */
export function pairName(measure: string, value: string): string {
  return `${measure}, ${value}`;
}

/** `pairName` as the label parts of a Herceg mark that draws pairs. */
export const PAIR_LABEL = [{ seriesPart: "field" }, ", ", { seriesPart: "series" }] as const;

/**
 * A pair as a Herceg scale and `pairNames` name it: by its parts, the
 * measure's column name and the value as the chart's table holds it.
 */
export function seriesPair(measure: string, value: string): { field: string; value: string } {
  return { field: measure, value };
}
