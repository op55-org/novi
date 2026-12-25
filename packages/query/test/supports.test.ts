import { call, col, lit, metadataFrom, type StructuredQuery } from "@novi/core";
import { expect, describe as group, it } from "vitest";
import {
  addAggregation,
  addFilter,
  builtinFunctions,
  formulaCompletions,
  groupingsFor,
  listingAt,
  measuresFor,
  operatorsFor,
  readFormula,
  removePart,
  resolve,
} from "../src/index.ts";
import { column, metadata, orders, ordersQuery } from "./fixtures.ts";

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

group("functions where a question combines data sources", () => {
  const elsewhere = "0193a000-0000-7000-8000-000000000002";
  const joined: StructuredQuery["stages"][number] = {
    joins: [
      {
        alias: "c",
        strategy: "left",
        source: { type: "table", datasourceId: elsewhere, schema: null, table: "cities" },
        on: call("=", [col("user_id"), col("id", { join: "c" })]),
      },
    ],
  };
  const cities = {
    schema: null,
    name: "cities",
    displayName: "Cities",
    columns: [column("id", "integer", { primaryKey: true })],
  };
  /** The source lacks the median; the engine that combines lacks powers and "contains". */
  const both = {
    metadata: metadataFrom([orders], {}, { [elsewhere]: { name: "Other", tables: [cities] } }),
    supports,
    combines: new Set(
      builtinFunctions()
        .list()
        .map((def) => def.name)
        .filter((name) => !["power", "contains"].includes(name)),
    ),
  };
  const offered = (query: StructuredQuery, stage: number, word: string) =>
    formulaCompletions(query, { stage, clause: "aggregations" }, word, word.length, both)
      .filter((each) => each.kind === "function")
      .map((each) => each.insert);
  const operators = (query: StructuredQuery, stage: number) =>
    operatorsFor("string", listingAt(query, stage, both)).map((each) => each.fn);

  it("are the source's until another source is joined, then the combining engine's", () => {
    expect(offered(ordersQuery({}), 0, "power")).toEqual(["power("]);
    expect(offered(ordersQuery({}), 0, "median")).toEqual([]);
    expect(offered(ordersQuery(joined), 0, "power")).toEqual([]);
    expect(offered(ordersQuery(joined), 0, "median")).toEqual(["median("]);
    expect(operators(ordersQuery({}), 0)).toContain("contains");
    expect(operators(ordersQuery(joined), 0)).not.toContain("contains");
  });

  it("follow the step: one before the join is the source's, one after it is not", () => {
    const steps = ordersQuery({ fields: [col("user_id"), col("total")] }, joined, {});
    expect([0, 1, 2].map((stage) => offered(steps, stage, "power"))).toEqual([["power("], [], []]);
  });

  it("are refused there in words that say where", () => {
    const power = call("power", [col("total"), lit(2)]);
    const filter = call(">", [power, lit(1)]);
    expect(addFilter(ordersQuery({}), 0, filter, both).refused).toBeUndefined();
    expect(addFilter(ordersQuery(joined), 0, filter, both).refused).toBe(
      "Power cannot be computed where data sources are combined.",
    );
    const target = { stage: 0, clause: "custom" } as const;
    const said = readFormula(ordersQuery(joined), target, "power([Total], 2)", both).problems;
    expect(said.map((problem) => problem.message)).toEqual([
      "power(…) cannot be worked out where data sources are combined: write the formula without it.",
    ]);
  });
});
