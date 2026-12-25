import type { ResultSet } from "@novi/core";
import type { ChartConfig } from "herceg";
import { fieldOf, fieldsOf, type Spec } from "./accounting.ts";
import { comparedOf } from "./compared.ts";
import { type AxisSide, type DrawingRead, valueSide, valueTicks } from "./drawn.ts";
import { type DataMark, stacks, valueFields } from "./placed.ts";

/**
 * What a mark draws along each of its value axes: the fields it reads
 * there, or `"rows"` where it counts rows itself (a histogram without a
 * weight from the result). A mark of shares (a normalized stack) draws
 * none whose ticks must be whole.
 */
function valueAxesOf(
  { spec, table, info }: DataMark,
  options: ChartConfig,
  result: ResultSet,
): { side: AxisSide; fields: string[] }[] {
  const beside = valueSide(spec.axis, options);
  switch (spec.type) {
    case "bar":
    case "line":
    case "area": {
      if (sharesOf(spec)) return [];
      return [{ side: spec.orient === "y" ? "x" : beside, fields: valueFields(spec) }];
    }
    case "point":
      return [
        { side: "x", fields: fieldsOf(spec, "x") },
        { side: beside, fields: fieldsOf(spec, "y") },
      ];
    case "histogram": {
      const weight = fieldOf(spec, "weight");
      return [{ side: "left", fields: [weight ?? "rows"] }];
    }
    case "boxplot":
    case "violin":
    case "waterfall":
      return [{ side: "left", fields: fieldsOf(spec, "y") }];
    case "candlestick":
      return [
        {
          side: "left",
          fields: ["open", "high", "low", "close"].flatMap((key) => fieldsOf(spec, key)),
        },
      ];
    case "segment":
      return [
        {
          side: "x",
          fields: [
            comparedOf(spec, table, info.members, result)?.measure ?? fieldsOf(spec, "x"),
          ].flat(),
        },
      ];
    default:
      return [];
  }
}

/** Whether a mark stacks its values as shares of each place's total. */
function sharesOf(spec: Spec): boolean {
  if (!stacks(spec)) return false;
  const stack = spec.stack;
  return (
    stack === "fill" ||
    (stack !== null && typeof stack === "object" && "offset" in stack && stack.offset === "fill")
  );
}

/** Whether a side's axis is logarithmic. */
function logarithmic(options: ChartConfig, side: AxisSide): boolean {
  if (typeof side === "number") return false;
  const axis = side === "x" ? options.x : side === "right" ? options.yRight : options.y;
  return axis !== undefined && axis !== null && typeof axis === "object" && "type" in axis
    ? axis.type === "log"
    : false;
}

/**
 * Whether a field holds whole numbers alone, by the result's own word for
 * it: an integer column (a count, a sum of whole numbers, a whole-number
 * column), its bins whole where it was binned. A field the chart made
 * that is no column of the result counts whole only as `"rows"`.
 */
function wholeField(result: ResultSet, field: string): boolean {
  if (field === "rows") return true;
  const column = result.columns.find((one) => one.name === field);
  if (column === undefined) return false;
  if (column.baseType !== "integer") return false;
  const bins = column.binning;
  return bins === undefined || (Number.isInteger(bins.width) && Number.isInteger(bins.origin));
}

/**
 * Faults of a value axis whose every measure is whole and which ticks
 * between whole numbers: a count of 1 and 2 ticked 0.0, 0.2, 0.4, ...,
 * or ticks at 1.5 and 2.5 that the column's whole-number format writes
 * "2" and "3" where 1.5 and 2.5 stand. A linear axis of whole numbers
 * ticks at whole numbers only, each written where it stands: its labels'
 * values change at one rate along it.
 */
export function wholeTickFaults(
  read: DrawingRead,
  marks: readonly DataMark[],
  options: ChartConfig,
  result: ResultSet,
): string[] {
  const sides = new Map<AxisSide, string[]>();
  for (const mark of marks) {
    for (const { side, fields } of valueAxesOf(mark, options, result)) {
      sides.set(side, [...(sides.get(side) ?? []), ...fields]);
    }
  }
  // A side of shares is not checked, whatever else stands on it.
  for (const mark of marks) {
    if (sharesOf(mark.spec)) sides.delete(mark.spec.orient === "y" ? "x" : "left");
  }
  const faults: string[] = [];
  for (const [side, fields] of sides) {
    if (fields.length === 0 || logarithmic(options, side)) continue;
    if (!fields.every((field) => wholeField(result, field))) continue;
    const ticks = valueTicks(read, side).sort((a, b) => a.at - b.at);
    const between = ticks.filter(({ value }) => Math.abs(value - Math.round(value)) > 1e-9);
    if (between.length > 0) {
      faults.push(
        `its ${side} axis of whole numbers ticks between them (${between
          .slice(0, 3)
          .map((tick) => tick.value)
          .join(", ")})`,
      );
      continue;
    }
    const first = ticks[0];
    const last = ticks.at(-1);
    if (first === undefined || last === undefined || ticks.length < 3) continue;
    const rate = (last.value - first.value) / (last.at - first.at);
    const misplaced = ticks.find(
      (tick) =>
        Math.abs(first.value + (tick.at - first.at) * rate - tick.value) >
        (0.05 * Math.abs(last.value - first.value)) / (ticks.length - 1) + 1e-9,
    );
    if (misplaced !== undefined) {
      faults.push(
        `its ${side} axis of whole numbers ticks between them (“${misplaced.value}” stands where no whole number does)`,
      );
    }
  }
  return faults;
}
