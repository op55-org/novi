import {
  builtinVisualizations,
  createVisualizationRegistry,
  type VisualizationDefinition,
  type VisualizationRegistry,
} from "@novi/viz";
import { offered, PARTS } from "../offered.ts";

/**
 * The visualizations a server draws in reports. Charts are drawn in a
 * thread of their own (`pictures.ts`), which shares no objects with the
 * server, so a server is told of them by the address of a module whose
 * default export lists them; the thread loads it and makes its own
 * registry. The web app's build imports the same module, so a chart is
 * drawn alike on a page and in a report.
 */

/** The module that lists Novi's own. */
export const BUILTIN_VISUALIZATIONS = new URL("./builtin-visualizations.ts", import.meta.url);

/** The visualizations `module` lists. Throws an `Error` saying what is wrong with it. */
async function listedVisualizations(module: URL): Promise<VisualizationDefinition[]> {
  const { default: listed }: { default?: unknown } = await import(module.href);
  if (!Array.isArray(listed) || !listed.every(isDefinition)) {
    throw new Error("its default export is not a list of visualizations");
  }
  return listed;
}

/**
 * A registry of the visualizations `module` lists, held to what every
 * list of parts is (`offered`): the drawing thread draws with it, and a
 * start makes it first, so what would stop the one stops the other.
 */
export const loadVisualizations = async (module: URL): Promise<VisualizationRegistry> =>
  createVisualizationRegistry(
    offered(PARTS.visualization, await listedVisualizations(module), builtinVisualizations()),
  );

const isDefinition = (value: unknown): value is VisualizationDefinition =>
  typeof value === "object" &&
  value !== null &&
  "id" in value &&
  typeof value.id === "string" &&
  "name" in value &&
  typeof value.name === "string" &&
  "load" in value &&
  typeof value.load === "function";
