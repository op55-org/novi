import { bucketEnd, type ResultSet } from "@novi/core";
import { type ChartMark, segment } from "herceg";
import { columnNamed } from "../src/index.ts";
import { fieldsOf, isOwnSpans, type Spec } from "./accounting.ts";
import { handed } from "./handed.ts";
import { tooltipFields } from "./roles.ts";

/**
 * The column of the result a chart's own spans end at: the other time its
 * tooltip names. Undefined where it names none, or more than one.
 */
export function endColumn(spec: Spec, result: ResultSet): string | undefined {
  const [start] = fieldsOf(spec, "x");
  const times = tooltipFields(spec).filter(
    (name) => name !== start && columnNamed(result.columns, name)?.encoding === "epoch-ms",
  );
  return times.length === 1 ? times[0] : undefined;
}

/** When a time read as an end is over: a date or a period with its last moment, any other at once. */
export function overAt(result: ResultSet, name: string, value: number): number {
  const column = columnNamed(result.columns, name);
  const unit = column?.unit ?? (column?.baseType === "date" ? "day" : undefined);
  return unit === undefined ? value : bucketEnd(value, unit, result.timeZone);
}

/**
 * A chart's own spans as segments of the same table, fields, and tooltip:
 * Herceg writes no tooltips as titles in an SVG of a chart's own marks, and
 * words both kinds alike.
 */
export function asSegments(mark: ChartMark): ChartMark {
  const own = handed(mark);
  if (own === undefined || !isOwnSpans(own.spec)) return mark;
  const { id, x, y, series, tooltip } = own.spec;
  return segment(own.table, {
    id,
    x,
    y,
    ...(series === undefined ? {} : { series }),
    tooltip,
  } as Parameters<typeof segment>[1]);
}
