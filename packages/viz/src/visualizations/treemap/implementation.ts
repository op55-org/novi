import {
  buildHierarchy,
  type HierarchySettings,
  hierarchyPanel,
  resolveHierarchy,
} from "../../charts/hierarchy.ts";
import type { VisualizationImplementation } from "../../contracts.ts";

/** Nested rectangles sized by a measure, for one or two groupings (see `hierarchy.ts`). */
export const implementation: VisualizationImplementation<HierarchySettings> = {
  panel: hierarchyPanel("treemap"),
  resolve: (columns, _stats, stored) => resolveHierarchy("treemap", columns, stored),
  build: (input) => buildHierarchy("treemap", input),
};
