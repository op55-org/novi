import { call, col } from "@novi/core";
import { expect, describe as group, it } from "vitest";
import {
  addAggregation,
  addFilter,
  builtinFunctions,
  groupingsFor,
  measuresFor,
  operatorsFor,
  removePart,
  resolve,
} from "../src/index.ts";
import { metadata, ordersQuery } from "./fixtures.ts";

/**
 * What a data source's engine can run, as its description says: the
 * builder neither offers nor accepts a function outside it, and a question
 * that uses one says which function this data source cannot run.
 */

/** Every function but the median, the approximate distinct count, and binning. */
const supports = new Set(
  builtinFunctions()
    .list()
    .map((def) => def.name)
    .filter((name) => !["median", "approx-distinct", "bin"].includes(name)),
);
const context = { metadata, supports };
const median = call("median", [col("total")]);

group("functions the data source cannot run", () => {
  it("are not offered", () => {
    const offered = measuresFor("decimal", { supports }).map((measure) => measure.fn);
    expect(offered).toContain("avg");
    expect(offered).not.toContain("median");
    expect(measuresFor("decimal").map((measure) => measure.fn)).toContain("median");
    expect(
      groupingsFor({ ref: col("total"), baseType: "decimal" }, { supports }).map((g) => g.kind),
    ).toEqual(["value"]);
    expect(operatorsFor("decimal", { supports }).length).toBe(operatorsFor("decimal").length);
  });

  it("are not accepted, and a question that uses one already can be changed otherwise", () => {
    const refused = addAggregation(ordersQuery(), 0, median, context);
    expect(refused.refused).toBe("This data source cannot compute Median.");
    expect(refused.query).toEqual(ordersQuery());

    // Saved before, or made elsewhere: it says why it cannot run, and other edits go on.
    const saved = addAggregation(ordersQuery(), 0, median, { metadata }).query;
    expect(resolve(saved, metadata, { supports }).diagnostics).toEqual([
      expect.objectContaining({
        code: "unsupported-function",
        message: "This data source cannot compute Median.",
      }),
    ]);
    const filtered = addFilter(saved, 0, call("is-null", [col("status")]), context);
    expect(filtered.refused).toBeUndefined();
    expect(removePart(saved, { stage: 0, clause: "aggregations", index: 0 }, context).refused).toBe(
      undefined,
    );
    // A second one is still a new one.
    const again = addAggregation(saved, 0, median, context);
    expect(again.refused).toBe("This data source cannot compute Median.");
  });
});
