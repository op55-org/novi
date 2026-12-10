import type { ResultSet } from "@novi/core";
import type { StoredSettings, VisualizationExample } from "./contracts.ts";

/** The sample shop's results (`fixtures.ts`), as `shopExample` is given them. */
export type SampleShop = typeof import("./fixtures.ts");

/**
 * A visualization's example (`VisualizationDefinition.example`) made from
 * the sample shop's results, which are loaded only when it is asked for:
 *
 * ```ts
 * example: shopExample((shop) => shop.revenueByCategory(), "Revenue by category"),
 * ```
 */
export function shopExample(
  make: (shop: SampleShop) => ResultSet,
  title: string,
  settings?: StoredSettings,
): () => Promise<VisualizationExample> {
  return async () => {
    const shop = await import("./fixtures.ts");
    return { title, result: make(shop), ...(settings === undefined ? {} : { settings }) };
  };
}
