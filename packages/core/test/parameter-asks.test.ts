import { describe, expect, it } from "vitest";
import {
  PARAMETER_ASKS,
  PARAMETER_ASKS_NOTHING,
  type Parameter,
  parameterAsks,
  parameterSchema,
} from "../src/index.ts";

/**
 * What a dashboard filter asks of the columns it is wired to: the one rule
 * that decides whether a stored wire is kept as it was judged, read by the
 * save and by the run of a draft. Only listing the columns' values
 * (`targets`) asks them for anything beyond the condition; a free-form
 * input and a list of its own ask nothing.
 */
describe("what a filter asks of a column", () => {
  it("decides every property of a filter: each asks, or asks nothing, never both", () => {
    const properties = Object.keys(parameterSchema.shape).sort();
    const decided = [...PARAMETER_ASKS, ...PARAMETER_ASKS_NOTHING].sort();
    expect(decided).toEqual(properties);
    expect(new Set(decided).size).toBe(decided.length);
  });

  const status: Parameter = { id: "status", name: "Status", slug: "status", type: "text" };

  it.each<[string, Parameter]>([
    ["another operator", { ...status, operator: "starts-with" }],
    ["another type", { ...status, type: "number" }],
    ["several values", { ...status, multiple: true }],
    ["the column's values listed", { ...status, values: { source: "targets" } }],
  ])("changes with %s", (_, changed) => {
    expect(parameterAsks(changed)).not.toBe(parameterAsks(status));
  });

  it("changes from the column's values listed to values of its own", () => {
    const targets: Parameter = { ...status, values: { source: "targets" } };
    const own: Parameter = { ...status, values: { source: "list", options: [{ value: "x" }] } };
    expect(parameterAsks(own)).not.toBe(parameterAsks(targets));
  });

  const listed = (value: string): Parameter => ({
    ...status,
    values: { source: "list", options: [{ value }] },
  });
  it.each<[string, Parameter, Parameter]>([
    ["another name", status, { ...status, name: "Order status" }],
    ["another place in the address", status, { ...status, slug: "order-status" }],
    ["a default", status, { ...status, default: "Shipped" }],
    ["needing a value", status, { ...status, required: true }],
    ["another id", status, { ...status, id: "other" }],
    ["its operator's default said", status, { ...status, operator: "equals" }],
    ["one value said", status, { ...status, multiple: false }],
    ["values of its own instead of none", status, listed("Shipped")],
    ["other values of its own", listed("Pending"), listed("Shipped")],
  ])("stays with %s", (_, before, after) => {
    expect(parameterAsks(after)).toBe(parameterAsks(before));
  });

  it("takes a date range's default operator as between", () => {
    const range: Parameter = { id: "d", name: "Date", slug: "d", type: "date-range" };
    expect(parameterAsks({ ...range, operator: "between" })).toBe(parameterAsks(range));
    expect(parameterAsks({ ...range, operator: "equals" })).not.toBe(parameterAsks(range));
  });
});
