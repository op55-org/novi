import type { Query, QueryColumn, RelationInfo, StructuredQuery } from "@novi/core";
import { call, col, metadataFrom } from "@novi/core";
import { describe, expect, it } from "vitest";
import { resolve, scope, type TableRef, tablesToRead, withFilterTargets } from "../src/index.ts";
import { DATASOURCE, orders, ordersQuery, people, products, vendors } from "./fixtures.ts";

/**
 * A page reading a question's tables in rounds, as the question page does:
 * each round reads what `tablesToRead` names, holding what the person may
 * see and knowing the rest is not there, until it names nothing.
 */
function readInRounds(
  query: Query,
  seen: readonly RelationInfo[],
  questions: Record<string, { name: string; columns: QueryColumn[] }> = {},
) {
  const key = (table: TableRef) => `${table.schema}.${table.table}`;
  const held = new Map<string, RelationInfo>();
  const absent = new Set<string>();
  const provider = () => metadataFrom([...held.values()], questions);
  const rounds: string[][] = [];
  for (;;) {
    const named = tablesToRead(
      query,
      provider(),
      (table) => held.has(key(table)) || absent.has(key(table)),
    );
    if (named.length === 0) break;
    rounds.push(named.map(key));
    for (const table of named) {
      const found = seen.find((each) => each.schema === table.schema && each.name === table.table);
      if (found) held.set(key(table), found);
      else absent.add(key(table));
    }
    if (rounds.length > 10) throw new Error("The rounds do not end.");
  }
  return { rounds, metadata: provider() };
}

/** The tables the scope of the question's first stage offers one key away. */
function offeredByKey(query: StructuredQuery, metadata: ReturnType<typeof metadataFrom>) {
  return scope(query, 0, "filters", metadata)
    .filter((group) => group.kind === "via")
    .map((group) => group.displayName);
}

const everything = [orders, products, vendors, people];

describe("the tables a question's editor reads", () => {
  it("reads a question's tables, then those one key away that its scope offers", () => {
    const query = ordersQuery({
      joins: [
        {
          alias: "people",
          source: { type: "table", schema: "public", table: "people" },
          strategy: "left",
          on: call("=", [col("user_id"), col("id", { join: "people" })]),
        },
      ],
    });
    const { rounds, metadata } = readInRounds(query, everything);
    // A joined table's own keys are not followed: only the first stage's input's are.
    expect(rounds).toEqual([["public.orders", "public.people"], ["public.products"]]);
    expect(offeredByKey(query, metadata)).toEqual(["Product", "User"]);
  });

  it("reads, for a question built on a saved one, the table each of its columns comes from, then their keys", () => {
    const QUESTION = "0193a000-0000-7000-8000-0000000000cc";
    const columns: QueryColumn[] = [
      {
        name: "product_id",
        displayName: "Product ID",
        baseType: "integer",
        semanticType: "foreign-key",
        kind: "raw",
        role: "dimension",
        field: { schema: "public", table: "orders", column: "product_id" },
      },
      {
        name: "count",
        displayName: "Count",
        baseType: "integer",
        kind: "aggregation",
        role: "measure",
      },
    ];
    const query: StructuredQuery = {
      type: "structured",
      version: 1,
      datasourceId: DATASOURCE,
      source: { type: "question", questionId: QUESTION },
      stages: [{}],
    };
    const questions = { [QUESTION]: { name: "Orders by product", columns } };
    const { rounds, metadata } = readInRounds(query, everything, questions);
    expect(rounds).toEqual([["public.orders"], ["public.products"]]);
    expect(offeredByKey(query, metadata)).toEqual(["Product"]);
    const category = col("category", { via: ["product_id"] });
    const via = { ...query, stages: [{ fields: [category] }] };
    const missingKey = metadataFrom(
      [{ ...products, columns: products.columns.filter((c) => c.name !== "id") }, orders],
      questions,
    );
    const wired = withFilterTargets(query, [{ type: "column", stage: 0, column: category }]);
    for (const reading of [via, wired]) {
      expect(resolve(reading, metadata).diagnostics.filter((d) => d.severity === "error")).toEqual(
        [],
      );
      expect(resolve(reading, missingKey).diagnostics.some((d) => d.severity === "error")).toBe(
        true,
      );
    }
  });

  it("follows a chain of keys a round at a time, as far as the query's own path goes", () => {
    const query = ordersQuery({
      breakouts: [{ name: "vendor", expr: col("name", { via: ["product_id", "vendor_id"] }) }],
      aggregations: [{ name: "count", expr: call("count", []) }],
    });
    const { rounds, metadata } = readInRounds(query, everything);
    expect(rounds).toEqual([
      ["public.orders"],
      ["public.products", "public.people"],
      ["public.vendors"],
    ]);
    expect(offeredByKey(query, metadata)).toEqual(["Product", "User"]);
  });

  it("reads a question in SQL's field filters' tables, once", () => {
    const query: Query = {
      type: "native",
      version: 1,
      language: "sql",
      datasourceId: DATASOURCE,
      text: "select 1 where {{from}} and {{to}}",
      tags: [
        {
          name: "from",
          kind: "field-filter",
          type: "date-range",
          field: { schema: "public", table: "orders", column: "created_at" },
        },
        {
          name: "to",
          kind: "field-filter",
          type: "text",
          field: { schema: "public", table: "people", column: "name" },
        },
      ],
    };
    expect(readInRounds(query, everything).rounds).toEqual([["public.orders", "public.people"]]);
  });

  it("asks once for a table one key away that the person may not see, and offers nothing of it", () => {
    const query = ordersQuery({});
    const { rounds, metadata } = readInRounds(query, [orders, products, vendors]);
    expect(rounds).toEqual([["public.orders"], ["public.products", "public.people"]]);
    expect(offeredByKey(query, metadata)).toEqual(["Product"]);
    const category = col("category", { via: ["product_id"] });
    const via = { ...query, stages: [{ fields: [category] }] };
    const missingKey = metadataFrom(
      [{ ...products, columns: products.columns.filter((c) => c.name !== "id") }, orders],
      {},
    );
    const wired = withFilterTargets(query, [{ type: "column", stage: 0, column: category }]);
    for (const reading of [via, wired]) {
      expect(resolve(reading, metadata).diagnostics.filter((d) => d.severity === "error")).toEqual(
        [],
      );
      expect(resolve(reading, missingKey).diagnostics.some((d) => d.severity === "error")).toBe(
        true,
      );
    }
  });

  it("names nothing a page already holds or knows is not there", () => {
    const query = ordersQuery({});
    const metadata = metadataFrom([orders]);
    expect(tablesToRead(query, metadata, () => true)).toEqual([]);
    expect(
      tablesToRead(query, metadata, (table) => table.table !== "products").map((t) => t.table),
    ).toEqual(["products"]);
  });
});
