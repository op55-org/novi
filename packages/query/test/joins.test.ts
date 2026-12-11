import type { StructuredQuery } from "@novi/core";
import { call, col, lit, metadataFrom } from "@novi/core";
import { describe, expect, it } from "vitest";
import {
  addJoin,
  type EditContext,
  joinCondition,
  joinPairs,
  joinSides,
  pairsCondition,
  resolve,
} from "../src/index.ts";
import { metadata, orders, ordersQuery, people, products, vendors } from "./fixtures.ts";

const context: EditContext = { metadata };
const peopleSource = { type: "table" as const, schema: "public", table: "people" };
const productsSource = { type: "table" as const, schema: "public", table: "products" };

describe("joins as pairs of columns", () => {
  it("reads one equality, or several joined by and, either way round", () => {
    const pair = { left: col("user_id"), right: col("id", { join: "people" }) };
    expect(joinPairs(call("=", [col("user_id"), col("id", { join: "people" })]), "people")).toEqual(
      [pair],
    );
    expect(joinPairs(call("=", [col("id", { join: "people" }), col("user_id")]), "people")).toEqual(
      [pair],
    );
    const two = call("and", [
      call("=", [col("user_id"), col("id", { join: "people" })]),
      call("=", [col("status"), col("name", { join: "people" })]),
    ]);
    expect(joinPairs(two, "people")).toHaveLength(2);
    expect(pairsCondition(joinPairs(two, "people") ?? [])).toEqual(two);
    expect(pairsCondition([pair])).toEqual(call("=", [pair.left, pair.right]));
  });

  it("does not read a condition of another shape", () => {
    expect(joinPairs(call(">", [col("user_id"), col("id", { join: "people" })]), "people")).toBe(
      undefined,
    );
    expect(joinPairs(call("=", [col("user_id"), lit(1)]), "people")).toBe(undefined);
    expect(joinPairs(call("=", [col("user_id"), col("total")]), "people")).toBe(undefined);
  });
});

describe("the columns each side may pair", () => {
  it("offers the step's columns on the left and the joined table's on the right, before it is added", () => {
    const sides = joinSides(ordersQuery(), 0, { source: peopleSource }, context);
    expect(sides?.alias).toBe("people");
    expect(sides?.joined).toBe("People");
    expect(sides?.left.map((group) => group.displayName)).toEqual(["Orders", "Product", "User"]);
    expect(sides?.right.map((entry) => entry.ref)).toContainEqual(col("email", { join: "people" }));
    // Nothing was added.
    expect(ordersQuery().stages[0]?.joins).toBeUndefined();
  });

  it("offers the same for a join being changed, and the joins before it on the left", () => {
    const first = addJoin(ordersQuery(), 0, { source: peopleSource, strategy: "left" }, context);
    const second = addJoin(first.query, 0, { source: productsSource, strategy: "left" }, context);
    const sides = joinSides(second.query, 0, { index: 1 }, context);
    expect(sides?.alias).toBe("products");
    expect(sides?.left.map((group) => group.displayName)).toContain("People");
    expect(sides?.right.some((entry) => entry.name === "title")).toBe(true);
  });

  it("offers nothing for a table the person may not build on", () => {
    const blocked = metadataFrom([orders, { ...people, buildable: false }, products, vendors], {});
    expect(
      joinSides(
        ordersQuery(),
        0,
        { source: peopleSource },
        { metadata: blocked, buildableOnly: true },
      ),
    ).toBeUndefined();
  });
});

describe("whether a join repeats rows", () => {
  it("is not said through the joined table's key, and is said at the join on any other column", () => {
    const counted = (query: StructuredQuery): StructuredQuery => ({
      ...query,
      stages: [{ ...query.stages[0], aggregations: [{ name: "count", expr: call("count", []) }] }],
    });
    const byKey = addJoin(ordersQuery(), 0, { source: peopleSource, strategy: "left" }, context);
    expect(joinCondition(ordersQuery(), 0, peopleSource, context)).toBeDefined();
    expect(resolve(counted(byKey.query), metadata).diagnostics).toEqual([]);
    const byName = addJoin(
      ordersQuery(),
      0,
      {
        source: peopleSource,
        strategy: "left",
        on: (alias) => call("=", [col("status"), col("name", { join: alias })]),
      },
      context,
    );
    expect(
      resolve(counted(byName.query), metadata).diagnostics.map((d) => [d.path, d.code]),
    ).toEqual([["stages[0].joins[0]", "join-repeats-rows"]]);
  });
});
