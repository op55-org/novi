import type { QueryColumn, Visualization } from "@novi/core";
import type { VisualizationRegistry } from "@novi/viz";

/**
 * What a question will most likely be drawn as, before it has an answer.
 * A public link's page reads this before anything draws, from this file and
 * not from the feature's `index.ts`: every screen would load what that one
 * leads to (`chunks.ts`).
 */

/** The visualization "automatic" will most likely draw a question's columns as, before any rows arrive. */
export function likelyType(
  registry: VisualizationRegistry,
  columns: readonly QueryColumn[],
): string | null {
  if (columns.length === 0) return null;
  // Without something to group by, a summary is one row; with it, several.
  const grouped = columns.some((column) => column.role === "dimension");
  return (
    registry.automatic(columns, {
      rowCount: grouped ? 2 : 1,
      truncated: false,
      columns: {},
    }) ?? null
  );
}

/** The visualization a question is drawn as before its answer arrives: its own, or the likely automatic one. */
export function expectedType(
  registry: VisualizationRegistry,
  visualization: Pick<Visualization, "type">,
  columns: readonly QueryColumn[],
): string | null {
  if (visualization.type !== "auto") return visualization.type;
  return likelyType(registry, columns);
}
