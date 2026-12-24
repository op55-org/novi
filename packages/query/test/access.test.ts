import { call, col, metadataFrom } from "@novi/core";
import { describe, expect, it } from "vitest";
import {
  addBreakout,
  addFilter,
  addJoin,
  filterTargets,
  joinCondition,
  joinSides,
  removePart,
  scope,
  setSource,
} from "../src/index.ts";
import {
  metadata as everything,
  orders,
  ordersQuery,
  people,
  products,
  QUESTION,
  vendors,
} from "./fixtures.ts";

/**
 * What a person may choose is what they may run: asked to, scopes leave out
 * the tables the person may not build on and edits refuse to bring one in,
 * while a query that reads one already can still be repaired.
 */

/** May build on Orders and Vendors; may only see People and Products. */
const metadata = metadataFrom([
  { ...orders, buildable: true },
  { ...products, buildable: false },
  { ...vendors, buildable: true },
  { ...people, buildable: false },
]);
const building = { metadata, buildableOnly: true };

const groupNames = (query = ordersQuery(), options = building) =>
  scope(query, 0, "breakouts", options.metadata, options).map((group) => group.displayName);

describe("building on what the person may build on", () => {
  it("leaves out of every scope the tables the person may not build on", () => {
    expect(groupNames(ordersQuery(), { metadata, buildableOnly: false })).toEqual([
      "Orders",
      "Product",
      "User",
    ]);
    expect(groupNames()).toEqual(["Orders"]);
    // A source the person may only see offers nothing to build with.
    const onProducts = setSource(
      ordersQuery(),
      { type: "table", schema: "public", table: "products" },
      { metadata },
    ).query;
    expect(scope(onProducts, 0, "filters", metadata, building)).toEqual([]);
    // Reading a query never depends on it: the dashboard's wiring sees every column.
    expect(filterTargets(ordersQuery(), metadata, "text").map((target) => target.label)).toContain(
      "Product → Category",
    );
  });

  it("refuses an edit that brings in a table the person may not build on", () => {
    const query = ordersQuery();
    const viaProduct = col("category", { via: ["product_id"] });
    expect(addBreakout(query, 0, viaProduct, building).refused).toBe(
      "You may not build questions on Products.",
    );
    expect(
      addFilter(query, 0, call("=", [viaProduct, { type: "literal", value: "Toys" }]), building)
        .refused,
    ).toBe("You may not build questions on Products.");
    expect(
      setSource(query, { type: "table", schema: "public", table: "people" }, building).refused,
    ).toBe("You may not build questions on People.");
    expect(
      addJoin(
        query,
        0,
        { source: { type: "table", schema: "public", table: "people" }, strategy: "left" },
        building,
      ).refused,
    ).toBe("You may not build questions on People.");
    // Without the limit, the same edits are made.
    expect(addBreakout(query, 0, viaProduct, { metadata: everything }).refused).toBeUndefined();
  });

  it("refuses a blocked lookup or join before checking a mismatched target", () => {
    const restricted = {
      ...building,
      metadata: metadataFrom([
        orders,
        {
          ...people,
          buildable: false,
          columns: people.columns.map((c) =>
            c.name === "id" ? { ...c, baseType: "float" as const } : c,
          ),
        },
      ]),
    };
    const query = ordersQuery();
    const source = { type: "table", schema: "public", table: "people" } as const;
    const via = col("name", { via: ["user_id"] });
    const reason = "You may not build questions on People.";
    expect.soft(addJoin(query, 0, { source, strategy: "left" }, restricted).refused).toBe(reason);
    expect.soft(addBreakout(query, 0, via, restricted).refused).toBe(reason);
    expect.soft(addFilter(query, 0, call("is-null", [via]), restricted).refused).toBe(reason);
    expect.soft(joinCondition(query, 0, source, restricted)).toBeUndefined();
    expect.soft(joinSides(query, 0, { source }, restricted)).toBeUndefined();
  });

  it("checks build access through the key of a saved question", () => {
    const saved = { ...ordersQuery(), source: { type: "question" as const, questionId: QUESTION } };
    const context = {
      ...building,
      metadata: metadataFrom([orders, { ...people, buildable: false }], {
        [QUESTION]: {
          name: "Orders",
          columns: [
            {
              name: "buyer",
              displayName: "Buyer",
              baseType: "integer",
              kind: "raw",
              role: "dimension",
              field: { schema: "public", table: "orders", column: "user_id" },
            },
          ],
        },
      }),
    };
    expect(addBreakout(saved, 0, col("name", { via: ["buyer"] }), context).refused).toBe(
      "You may not build questions on People.",
    );
  });

  it("keeps the trial join's own refusal at the join limit", () => {
    const query = ordersQuery({
      fields: [col("id")],
      joins: Array.from({ length: 32 }, (_, i) => ({
        source: { type: "table" as const, schema: "public", table: "vendors" },
        alias: `v${i}`,
        strategy: "left" as const,
        on: call("=", [col("id"), col("id", { join: `v${i}` })]),
      })),
    });
    const join = {
      source: { type: "table", schema: "public", table: "products" },
      strategy: "left",
    } as const;
    expect(addJoin(query, 0, join, { metadata: everything }).refused).toBe(
      "A step can have at most 32 joins.",
    );
  });

  it("keeps a query that reads one already repairable: removing parts, other changes, other data", () => {
    const viaProduct = col("category", { via: ["product_id"] });
    const query = addBreakout(ordersQuery(), 0, viaProduct, { metadata }).query;
    // Something that brings nothing new in.
    const filtered = addFilter(
      query,
      0,
      call("=", [col("status"), { type: "literal", value: "Paid" }]),
      building,
    );
    expect(filtered.refused).toBeUndefined();
    // Removing the part that reads it.
    const removed = removePart(query, { stage: 0, clause: "breakouts", index: 0 }, building);
    expect(removed.refused).toBeUndefined();
    expect(removed.query.stages[0]?.breakouts).toBeUndefined();
    // Other data the person may build on.
    const vendorsQuery = setSource(
      query,
      { type: "table", schema: "public", table: "vendors" },
      building,
    );
    expect(vendorsQuery.refused).toBeUndefined();
  });
});
