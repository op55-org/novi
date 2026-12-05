import {
  buildHierarchy,
  type HierarchySettings,
  hierarchyPanel,
  resolveHierarchy,
} from "../../charts/hierarchy.ts";
import type { VisualizationImplementation } from "../../contracts.ts";

/** Steps of a process, each as wide as its value is to the first's (see `hierarchy.ts`). */
export const implementation: VisualizationImplementation<HierarchySettings> = {
  panel: hierarchyPanel("funnel"),
  resolve: (columns, stats, stored) => resolveHierarchy("funnel", columns, stats, stored),
  build: (input) => buildHierarchy("funnel", input),
};
