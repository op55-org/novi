import { call, col, custom, lit } from "@novi/core";
import { describe, expect, it } from "vitest";
import { drillChoices, drills, filterTargets, scope } from "../src/index.ts";
import { metadata, ordersQuery } from "./fixtures.ts";

const MARCH = Date.parse("2026-03-01T00:00:00Z");
const APRIL = Date.parse("2026-04-01T00:00:00Z");

const withCustom = ordersQuery({
  custom: [
    { name: "month", expr: call("time-bucket", [col("created_at")], { unit: "month" }) },
    { name: "state", expr: col("status"), displayName: "State" },
    { name: "doubled", expr: call("*", [col("total"), lit(2)]) },
    { name: "state_again", expr: custom("state") },
  ],
});

describe("custom columns that are fields", () => {
  it("carry the field they come from in scope and filter targets", () => {
    const group = scope(withCustom, 0, "filters", metadata).find((g) => g.kind === "custom");
    expect(
      group?.columns.map((entry) => [entry.name, entry.field?.column, entry.semanticType]),
    ).toEqual([
      ["month", "created_at", "created-at"],
      ["state", "status", "category"],
      ["doubled", undefined, null],
      ["state_again", "status", "category"],
    ]);
    const targets = filterTargets(withCustom, metadata, "date-range");
    expect(targets.find((target) => target.column.type === "custom")).toMatchObject({
      column: custom("month"),
      field: { schema: "public", table: "orders", column: "created_at" },
    });
  });

  it("are filtered as the field when drilled", () => {
    const [again] = drills(
      withCustom,
      [{ column: "state_again", value: "paid" }],
      metadata,
    ).flatMap(drillChoices);
    expect(again?.query.stages[0]?.filters).toEqual([call("=", [col("status"), lit("paid")])]);
    const [computed] = drills(withCustom, [{ column: "doubled", value: 4 }], metadata).flatMap(
      drillChoices,
    );
    expect(computed?.query.stages[0]?.filters).toEqual([call("=", [custom("doubled"), lit(4)])]);

    const summary = ordersQuery({
      custom: [
        { name: "month", expr: call("time-bucket", [col("created_at")], { unit: "month" }) },
      ],
      breakouts: [{ name: "month", expr: custom("month") }],
      aggregations: [{ name: "count", expr: call("count", []) }],
    });
    const underlying = drills(
      summary,
      [{ column: "month", from: MARCH, to: APRIL }],
      metadata,
    ).find((drill) => drill.kind === "underlying");
    expect(underlying?.query?.stages[0]?.filters).toEqual([
      call("time-range", [
        col("created_at"),
        lit("2026-03-01T00:00:00.000Z", "datetime"),
        lit("2026-04-01T00:00:00.000Z", "datetime"),
      ]),
    ]);
  });
});

describe("scope points", () => {
  it("give nothing for a stage or index out of range", () => {
    expect(scope(withCustom, 1, "filters", metadata)).toEqual([]);
    expect(scope(withCustom, -1, "filters", metadata)).toEqual([]);
    expect(scope(withCustom, 0, { clause: "custom", index: 5 }, metadata)).toEqual([]);
    expect(scope(withCustom, 0, { clause: "custom", index: -1 }, metadata)).toEqual([]);
    expect(scope(withCustom, 0, { clause: "joins", index: 1 }, metadata)).toEqual([]);
    // One past the last is where a new part goes.
    expect(
      scope(withCustom, 0, { clause: "custom", index: 4 }, metadata).at(-1)?.columns,
    ).toHaveLength(4);
    expect(scope(withCustom, 0, { clause: "joins", index: 0 }, metadata).length).toBeGreaterThan(0);
  });
});
