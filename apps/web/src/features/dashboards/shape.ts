import type { QueryColumn, Visualization } from "@novi/core";
import type { VisualizationRegistry } from "@novi/viz";
import { expectedType } from "../visualization/expected.ts";
import type { DraftCard } from "./document.ts";
import type { CardShape } from "./layout.ts";

/**
 * What a card will show, before it has an answer: from the visualization its
 * question will most likely be drawn as (`expectedType`), the shape of its
 * skeleton and the size a new card gets. Read from each visualization's declared skeleton,
 * so no chart is named here.
 */

/** The shape of a card, for its size when added and its height on a phone. */
export function cardShape(registry: VisualizationRegistry, card: DraftCard): CardShape {
  if (card.kind !== "question") return card.kind;
  if (!card.question.available) return "chart";
  const visualization = card.overrides.visualization ?? card.question.visualization;
  return drawingShape(registry, visualization, card.question.resultColumns);
}

/** The height and skeleton of a read-only drawing, also before the first result. */
export function drawingShape(
  registry: VisualizationRegistry,
  visualization: Visualization,
  columns: readonly QueryColumn[],
): CardShape {
  const type = expectedType(registry, visualization, columns);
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
