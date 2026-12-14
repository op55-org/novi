import { describe, expect, it } from "vitest";
import { databaseName, tableNames } from "../src/index.ts";

describe("table names in a list", () => {
  const orders = { datasourceId: "shop", schema: "sales", name: "orders", displayName: "Orders" };
  const past = { ...orders, schema: "archive" };
  it("uses the schema for a collision and the database name for two within a schema", () => {
    expect(tableNames([orders])(orders).label).toBe("Orders");
    expect([orders, past].map(tableNames([orders, past])).map((name) => name.label)).toEqual([
      "Orders (sales)",
      "Orders (archive)",
    ]);
    const other = { ...orders, name: "orders_2" };
    const name = tableNames([orders, other]);
    expect(name(orders).detail).toBe(databaseName(orders));
    expect(name(other).detail).toBe("sales.orders_2");
  });
  it("names the source in a mixed list", () => {
    const name = tableNames([orders, past], { sources: [{ id: "shop", name: "Shop" }] });
    expect(name(past).label).toBe("Orders (Shop · archive)");
  });
});

it("keeps final labels distinct even when a display name includes qualifiers", () => {
  const tables = ["no_key", "two_keys", "has spaces"].map((name, i) => ({
    name,
    schema: null,
    datasourceId: "lake",
    displayName: i === 2 ? "Mirror (no_key)" : "Mirror",
  }));
  for (const order of [tables, tables.toReversed()]) {
    const labels = order.map(tableNames(order)).map((words) => words.label);
    expect(new Set(labels).size).toBe(3);
    expect(labels).toContain("Mirror (no_key) (has spaces)");
  }
  expect(databaseName({ schema: "a.b", name: "c" })).toBe('"a.b".c');
  expect(databaseName({ schema: "a", name: "b.c" })).toBe('a."b.c"');
});
