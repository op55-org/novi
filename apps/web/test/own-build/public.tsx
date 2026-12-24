import { createVisualizationRegistry } from "@novi/viz";
import { startPublicPage } from "@novi/web/public";
import visualizations from "./visualizations.ts";

startPublicPage({ visualizations: createVisualizationRegistry(visualizations) });
