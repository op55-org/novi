import { z } from "zod";
import { argAt, define, numericResult, param } from "./define.ts";
import type { FunctionDef } from "./registry.ts";

/** Aggregates: summaries over the rows of each group (or of the whole stage). */

const aggregate = (def: Omit<Parameters<typeof define>[0], "kind" | "category">): FunctionDef =>
  define({ ...def, kind: "aggregate", category: "aggregate" });

export const AGGREGATE_FUNCTIONS: FunctionDef[] = [
  aggregate({
    name: "count",
    displayName: "Count",
    description: "The number of rows; given a value, the number of rows where it is present.",
    params: [param("value", "any", { optional: true })],
    returns: "integer",
    additive: true,
    format: ([a]) => (a === undefined ? "Count" : `Count of ${a}`),
  }),
  aggregate({
    name: "count-distinct",
    displayName: "Distinct values",
    description: "The number of different values present.",
    params: [param("value", "any")],
    returns: "integer",
    format: ([a]) => `Distinct values of ${a}`,
  }),
  aggregate({
    name: "sum",
    displayName: "Sum",
    params: [param("value", "number")],
    returns: numericResult,
    additive: true,
    format: ([a]) => `Sum of ${a}`,
  }),
  aggregate({
    name: "avg",
    displayName: "Average",
    params: [param("value", "number")],
    returns: "float",
    format: ([a]) => `Average of ${a}`,
  }),
  aggregate({
    name: "min",
    displayName: "Minimum",
    params: [param("value", "ordered")],
    returns: "same",
    format: ([a]) => `Minimum of ${a}`,
  }),
  aggregate({
    name: "max",
    displayName: "Maximum",
    params: [param("value", "ordered")],
    returns: "same",
    format: ([a]) => `Maximum of ${a}`,
  }),
  aggregate({
    name: "median",
    displayName: "Median",
    description: "The middle value, interpolated between the two middle ones.",
    params: [param("value", "number")],
    returns: "float",
    format: ([a]) => `Median of ${a}`,
  }),
  aggregate({
    name: "percentile",
    displayName: "Percentile",
    description: "The value below which the share `p` (0 to 1) of values fall, interpolated.",
    params: [param("value", "number")],
    options: z.strictObject({ p: z.number().min(0).max(1) }),
    returns: "float",
    format: ([a], opts) => `${Math.round(Number(opts.p) * 100)}th percentile of ${a}`,
  }),
  aggregate({
    name: "variance",
    displayName: "Variance",
    description: "The sample variance.",
    params: [param("value", "number")],
    returns: "float",
    expand: (call, build) => {
      const value = argAt(call, 0);
      const count = build.call("count", [value]);
      return build.call("/", [
        build.call("-", [
          build.call("sum", [build.call("*", [value, value])]),
          build.call("*", [build.call("sum", [value]), build.call("avg", [value])]),
        ]),
        build.call("-", [count, build.literal(1)]),
      ]);
    },
    expandsTo: ["/", "-", "*", "sum", "avg", "count"],
    format: ([a]) => `Variance of ${a}`,
  }),
  aggregate({
    name: "stddev",
    displayName: "Standard deviation",
    description: "The sample standard deviation.",
    params: [param("value", "number")],
    returns: "float",
    expand: (call, build) => build.call("sqrt", [build.call("variance", [argAt(call, 0)])]),
    expandsTo: ["sqrt", "variance"],
    format: ([a]) => `Standard deviation of ${a}`,
  }),
  aggregate({
    name: "count-if",
    displayName: "Count where",
    description: "The number of rows where a condition holds.",
    params: [param("condition", "boolean")],
    returns: "integer",
    expand: (call, build) =>
      build.call("count", [build.call("case", [argAt(call, 0), build.literal(1)])]),
    expandsTo: ["count", "case"],
    additive: true,
    format: ([a]) => `Count where ${a}`,
  }),
  aggregate({
    name: "sum-if",
    displayName: "Sum where",
    description: "The sum of a value over the rows where a condition holds.",
    params: [param("value", "number"), param("condition", "boolean")],
    returns: (call) => numericResult(call),
    expand: (call, build) =>
      build.call("sum", [build.call("case", [argAt(call, 1), argAt(call, 0)])]),
    expandsTo: ["sum", "case"],
    additive: true,
    format: ([a, condition]) => `Sum of ${a} where ${condition}`,
  }),
  aggregate({
    name: "share",
    displayName: "Share where",
    description: "The share of rows (0 to 1) where a condition holds.",
    params: [param("condition", "boolean")],
    returns: "float",
    expand: (call, build) =>
      build.call("/", [build.call("count-if", [argAt(call, 0)]), build.call("count", [])]),
    expandsTo: ["/", "count-if", "count"],
    format: ([a]) => `Share where ${a}`,
  }),
];
