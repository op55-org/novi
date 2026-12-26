// Before anything that builds a schema: the pages forbid what zod would try.
import "@novi/web/no-eval";
import { createVisualizationRegistry } from "@novi/viz";
import { startPublicPage } from "@novi/web/public";
import visualizations from "./visualizations.ts";

startPublicPage({ visualizations: createVisualizationRegistry(visualizations) });
