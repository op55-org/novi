import type { VisualizationImplementation } from "../contracts.ts";
import {
  buildHierarchy,
  type HierarchySettings,
  hierarchyPanel,
  resolveHierarchy,
} from "./hierarchy.ts";

/** Nested rectangles sized by a measure, for one or two groupings (see `hierarchy.ts`). */
export const implementation: VisualizationImplementation<HierarchySettings> = {
  panel: hierarchyPanel("treemap"),
  resolve: (columns, stats, stored) => resolveHierarchy("treemap", columns, stats, stored),
  build: (input) => buildHierarchy("treemap", input),
};
