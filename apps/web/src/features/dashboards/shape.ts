import type { QueryColumn, Visualization } from "@novi/core";
import { autoVisualization, type VisualizationRegistry } from "@novi/viz";
import type { DraftCard } from "./document.ts";
import type { CardShape } from "./layout.ts";

/**
 * What a card will show, before it has an answer: the visualization its
 * question is drawn as (or what "automatic" will most likely choose from
 * the columns it returns), and from that the shape of its skeleton and the
 * size a new card gets. Read from each visualization's declared skeleton,
 * so no chart is named here.
 */

/** The visualization "automatic" will most likely draw a question's columns as, before any rows arrive. */
export function likelyType(
  registry: VisualizationRegistry,
  columns: readonly QueryColumn[],
): string | null {
  if (columns.length === 0) return null;
  const grouped = columns.some((column) => column.kind === "breakout");
  // Without groupings a summary is one row; with them, several.
  const type = autoVisualization(columns, {
    rowCount: grouped ? 2 : 1,
    truncated: false,
    columns: {},
  });
  return registry.get(type) ? type : null;
}

/** The visualization a card is drawn as before its answer arrives: its own, or the likely automatic one. */
export function expectedType(
  registry: VisualizationRegistry,
  visualization: Visualization,
  columns: readonly QueryColumn[],
): string | null {
  if (visualization.type !== "auto") return visualization.type;
  return likelyType(registry, columns);
}

/** The shape of a card, for its size when added and its height on a phone. */
export function cardShape(registry: VisualizationRegistry, card: DraftCard): CardShape {
  if (card.kind !== "question") return card.kind;
  if (!card.question.available) return "chart";
  const visualization = card.overrides.visualization ?? card.question.visualization;
  const type = expectedType(registry, visualization, card.question.resultColumns);
  const skeleton = type === null ? undefined : registry.get(type)?.skeleton;
  if (skeleton === "number") return "number";
  if (skeleton === "rows") return "table";
  return "chart";
}

/** How tall a card stands on a phone, where cards stack in one column. */
export function phoneHeight(shape: CardShape): "small" | "medium" | "large" | "auto" {
  switch (shape) {
    case "number":
      return "small";
    case "chart":
      return "medium";
    case "table":
      return "large";
    default:
      return "auto";
  }
}
