import type { VisualizationExample } from "../../contracts.ts";
import { makeResult } from "../../fixtures.ts";

/** The sample shop's revenue by category, last year's and this year's. */
export function revenueByYear() {
  return makeResult(
    [
      { name: "category", displayName: "Category", baseType: "string" },
      ...[
        { name: "last_year", displayName: "Last year" },
        { name: "this_year", displayName: "This year" },
      ].map(
        (column) =>
          ({
            ...column,
            baseType: "decimal",
            kind: "aggregation",
            additive: true,
            semanticType: "currency",
          }) as const,
      ),
    ],
    [
      ["Electronics", 84_200, 97_600],
      ["Furniture", 71_500, 58_900],
      ["Clothing", 46_300, 61_800],
      ["Books", 38_400, 35_100],
      ["Toys", 22_700, 31_900],
      ["Garden", 27_600, 27_600],
      ["Sports", 18_900, 12_300],
      ["Beauty", 9_800, 16_400],
    ],
  );
}

/** The example: how each category's revenue moved in a year. */
export function example(): VisualizationExample {
  return { title: "Revenue, last year and this", result: revenueByYear() };
}
