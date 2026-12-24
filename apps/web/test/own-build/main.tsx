// Before anything that builds a schema: the pages forbid what zod would try.
import "@novi/web/no-eval";
import { BUILTIN_FUNCTIONS, createFunctionRegistry } from "@novi/query";
import { createVisualizationRegistry } from "@novi/viz";
import { startApp } from "@novi/web/app";
import { cube, position } from "./functions.ts";
import visualizations from "./visualizations.ts";

startApp({
  visualizations: createVisualizationRegistry(visualizations),
  functions: createFunctionRegistry([...BUILTIN_FUNCTIONS, cube, position]),
});
