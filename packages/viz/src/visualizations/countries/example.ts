import type { ResultSet } from "@novi/core";
import type { VisualizationExample } from "../../contracts.ts";
import { makeResult } from "../../fixtures.ts";

/** The sample shop's revenue by the country it ships to, largest first. */
const REVENUE: readonly (readonly [country: string, revenue: number])[] = [
  ["Germany", 412_300.5],
  ["France", 288_120],
  ["United Kingdom", 251_904.25],
  ["Netherlands", 143_870],
  ["Poland", 120_455.75],
  ["Spain", 118_020],
  ["Italy", 97_310.4],
  ["Sweden", 88_640],
  ["Austria", 74_215],
  ["Switzerland", 69_980],
  ["Belgium", 61_330.5],
  ["Denmark", 47_205],
  ["Czechia", 41_890],
  ["Portugal", 33_460],
  ["Finland", 29_775],
  ["Ireland", 27_140],
  ["Norway", 24_900],
  ["Greece", 18_385],
  ["Luxembourg", 9_215],
  ["Malta", 4_120],
];

/** Revenue by country, as the shop's orders give it. */
export const revenueByCountry = (): ResultSet =>
  makeResult(
    [
      {
        name: "ship_country",
        displayName: "Ship to country",
        baseType: "string",
        semanticType: "country",
      },
      {
        name: "sum_total",
        displayName: "Sum of Total",
        baseType: "decimal",
        kind: "aggregation",
        additive: true,
      },
    ],
    REVENUE.map((row) => [...row]),
  );

/** The map of countries' example: where the sample shop's revenue comes from. */
export function example(): VisualizationExample {
  return { title: "Revenue by country", result: revenueByCountry() };
}
