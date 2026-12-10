import type { VisualizationExample } from "../../contracts.ts";
import { makeResult } from "../../fixtures.ts";

/**
 * The sample shop's month, from its revenue to its profit: what each line
 * of the accounts adds or takes away. The profit is the closing total.
 */
export function profitBridge() {
  return makeResult(
    [
      { name: "line", displayName: "Line", baseType: "string" },
      {
        name: "amount",
        displayName: "Amount",
        baseType: "float",
        kind: "aggregation",
        additive: true,
      },
    ],
    [
      ["Revenue", 48_210],
      ["Cost of goods", -21_640],
      ["Shipping", -4_380],
      ["Refunds", -2_150],
      ["Marketing", -6_900],
      ["Other income", 1_260],
    ],
  );
}

/** The waterfall's example: the profit bridge, its revenue a starting balance. */
export function example(): VisualizationExample {
  return { title: "From revenue to profit", result: profitBridge(), settings: { opening: true } };
}
