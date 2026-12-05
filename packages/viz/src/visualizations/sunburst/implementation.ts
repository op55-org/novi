import {
  buildHierarchy,
  type HierarchySettings,
  hierarchyPanel,
  resolveHierarchy,
} from "../../charts/hierarchy.ts";
import type { VisualizationImplementation } from "../../contracts.ts";

/** Rings of nested groupings sized by a measure, for up to three groupings (see `hierarchy.ts`). */
export const implementation: VisualizationImplementation<HierarchySettings> = {
  panel: hierarchyPanel("sunburst"),
  resolve: (columns, stats, stored) => resolveHierarchy("sunburst", columns, stats, stored),
  build: (input) => buildHierarchy("sunburst", input),
};
