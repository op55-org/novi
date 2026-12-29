import type { Json, TimePart, TimeUnit } from "@novi/core";
import { AUTOMATIC_UNIT, timeUnitSchema } from "@novi/core";
import { z } from "zod";
import { define, firstType, NON_FINITE, options, param, temporalResult } from "./define.ts";
import type { CallInfo, FunctionDef } from "./registry.ts";

/**
 * Time functions. Truncation, parts, and calendar arithmetic happen on the
 * report time zone's calendar with the configured week start; relative
 * dates are turned into half-open ranges of instants (`time-range`) by
 * `resolveRelativeTimes` before a query is compiled.
 */

export const UNIT_WORDS: Record<TimeUnit, { one: string; many: string; adjective: string }> = {
  minute: { one: "minute", many: "minutes", adjective: "Minute" },
  hour: { one: "hour", many: "hours", adjective: "Hour" },
  day: { one: "day", many: "days", adjective: "Day" },
  week: { one: "week", many: "weeks", adjective: "Week" },
  month: { one: "month", many: "months", adjective: "Month" },
  quarter: { one: "quarter", many: "quarters", adjective: "Quarter" },
  year: { one: "year", many: "years", adjective: "Year" },
};

/** What a grouping by time is called by its unit: "Month", or "Automatic" where the unit is left to Novi. */
export const unitWord = (unit: Json | undefined): string =>
  unit === AUTOMATIC_UNIT ? "Automatic" : (UNIT_WORDS[unit as TimeUnit]?.adjective ?? "Unit");

export const PART_WORDS: Record<TimePart, string> = {
  "minute-of-hour": "Minute of hour",
  "hour-of-day": "Hour of day",
  "day-of-week": "Day of week",
  "day-of-month": "Day of month",
  "day-of-year": "Day of year",
  "week-of-year": "Week of year",
  "month-of-year": "Month of year",
  "quarter-of-year": "Quarter of year",
  year: "Year",
};

export const relativeOptionsSchema = z.strictObject({
  direction: z.enum(["last", "next", "current"]),
  amount: z.number().int().min(1).max(10_000),
  unit: timeUnitSchema,
  includeCurrent: z.boolean(),
});
export type RelativeOptions = z.infer<typeof relativeOptionsSchema>;

/**
 * A relative period in words that cannot be misread: "the previous 7 days"
 * (the seven whole days before today), "the previous 7 days and today",
 * "this month", "the previous month", "today and the next 2 weeks".
 */
export function relativeText(options: Record<string, Json>): string {
  const parsed = relativeOptionsSchema.safeParse(options);
  if (!parsed.success) return "a relative period";
  const { direction, amount, unit, includeCurrent } = parsed.data;
  const words = UNIT_WORDS[unit];
  const current = unit === "day" ? "today" : `this ${words.one}`;
  if (direction === "current") return current;
  const span = amount === 1 ? words.one : `${amount} ${words.many}`;
  if (direction === "last") {
    return `the previous ${span}${includeCurrent ? ` and ${current}` : ""}`;
  }
  return `${includeCurrent ? `${current} and ` : ""}the next ${span}`;
}

function temporalRange(call: CallInfo): string | undefined {
  for (const index of [1, 2]) {
    const arg = call.args[index];
    if (!arg) continue;
    if (arg.kind !== "literal") return "The ends of a time range must be constants.";
    if (arg.value !== null && arg.as === undefined) {
      return "The ends of a time range must be dates or times, or missing when open.";
    }
  }
  return undefined;
}

function wholeAmount(call: CallInfo): string | undefined {
  const amount = call.args[1];
  if (
    amount?.kind === "literal" &&
    typeof amount.value === "number" &&
    !Number.isInteger(amount.value)
  ) {
    return "Times are moved by a whole number of units.";
  }
  return undefined;
}

export const TIME_FUNCTIONS: FunctionDef[] = [
  define({
    name: "time-bucket",
    category: "time",
    displayName: "Truncate",
    description:
      "The start of the minute, hour, day, week, month, quarter, or year a time is in. Hours and longer are read on the report time zone's clock (both 01:00 hours of a night the clocks go back are one hour); minutes are exact spans.",
    params: [param("time", "temporal")],
    options: options.unit,
    returns: temporalResult,
    takesBlankTimes: true,
    timeDetail: "microsecond",
    format: ([a], opts) => `${a}: ${unitWord(opts.unit)}`,
  }),
  define({
    name: "time-part",
    category: "time",
    displayName: "Part of a time",
    description:
      "A number from a time: its hour, day of the week (1 to 7 from the week start), month…",
    params: [param("time", "temporal")],
    options: options.part,
    returns: "integer",
    takesBlankTimes: true,
    timeDetail: "microsecond",
    readsInstants: true,
    format: ([a], opts) => `${a}: ${PART_WORDS[opts.part as TimePart] ?? "Part"}`,
  }),
  define({
    name: "time-relative",
    category: "time",
    displayName: "Relative period",
    description:
      "Whether a time is in a period relative to now: the whole units of the report time zone's calendar before or after the current one, with the current one or without it. False when the time is missing.",
    params: [param("time", "temporal")],
    options: relativeOptionsSchema,
    returns: "boolean",
    valueArguments: "none",
    missing: "never",
    operator: { families: ["temporal"], label: "is in", values: "none" },
    format: ([a], opts) => `${a} is in ${relativeText(opts)}`,
  }),
  define({
    name: "time-range",
    category: "time",
    displayName: "Time range",
    description:
      "Whether a time is in a half-open range: from the first time (included) to the second (not included). Either end may be missing, leaving it open. A day stands for its first moment in the report time zone. False when the time is missing.",
    params: [param("time", "temporal"), param("from", "any"), param("to", "any")],
    returns: "boolean",
    valueArguments: "none",
    missing: "never",
    takesBlankTimes: true,
    neverFails: true,
    check: temporalRange,
    operator: { families: ["temporal"], label: "is within", values: "two" },
    format: ([a, from, to]) => `${a} from ${from} up to ${to}`,
  }),
  define({
    name: "time-diff",
    category: "time",
    displayName: "Time between",
    description:
      "The whole units from the first time to the second, negative when the second is earlier: minutes and hours exactly, days and longer on the report time zone's clock.",
    params: [param("from", "temporal"), param("to", "temporal")],
    options: options.unit,
    returns: "integer",
    takesBlankTimes: true,
    readsInstants: true,
    format: ([a, b], opts) =>
      `${UNIT_WORDS[opts.unit as TimeUnit]?.many ?? "units"} from ${a} to ${b}`,
  }),
  define({
    name: "time-add",
    category: "time",
    displayName: "Move a time",
    description:
      "A time moved by whole units: minutes and hours exactly, days and longer on the report time zone's clock (a day later is the same time of day); the last day of a month stays in range.",
    params: [param("time", "temporal"), param("amount", "number")],
    options: options.unit,
    returns: temporalResult,
    takesBlankTimes: true,
    check: wholeAmount,
    readsInstants: true,
    format: ([a, amount], opts) =>
      `${a} + ${amount} ${UNIT_WORDS[opts.unit as TimeUnit]?.many ?? "units"}`,
  }),
  define({
    name: "now",
    category: "time",
    displayName: "Now",
    description: "The current time.",
    params: [],
    returns: "datetime",
    missing: "never",
    unsteady: true,
    format: () => "now",
  }),
];

export const binOptionsSchema = z
  .strictObject({
    width: z.number().positive().finite().optional(),
    origin: z.number().finite().optional(),
    count: z.number().int().min(1).max(1000).optional(),
  })
  .refine((value) => (value.width === undefined) !== (value.count === undefined), {
    message: "Give either a bin width or a number of bins.",
  });

export const BINNING_FUNCTIONS: FunctionDef[] = [
  define({
    name: "bin",
    category: "binning",
    displayName: "Bin",
    description:
      "Puts numbers in bins of equal width and gives each bin's lower edge. Given a number of bins, the width is a readable one that makes about as many of the field's range.",
    params: [param("value", "number")],
    options: binOptionsSchema,
    returns: (call) => {
      const { width, origin } = call.options;
      const whole = [width, origin].every(
        (value) => typeof value !== "number" || Number.isInteger(value),
      );
      const type = firstType(call);
      if (type === "integer" && whole) return "integer";
      return type === "decimal" ? "decimal" : "float";
    },
    nonFinite: NON_FINITE.finite,
    // The width is a round number, and the largest value may start a bin of its own.
    format: ([a], opts) =>
      typeof opts.width === "number"
        ? `${a}: bins of ${opts.width}`
        : `${a}: about ${opts.count} bins`,
  }),
];
