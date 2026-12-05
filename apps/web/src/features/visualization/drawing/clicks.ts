import { clickedValues, type DrawingContext, type VisualizationClick } from "@novi/viz";
import type { ScreenRect, VisualizationClickEvent } from "../contracts.ts";

/**
 * A click as the page hears it, or null where it stands for no values (the
 * plot, a legend, an "Other" slice): those are not reported. `anchor` is
 * read only for a click that is reported.
 */
export function clickEvent(
  kind: VisualizationClickEvent["kind"],
  click: VisualizationClick,
  context: DrawingContext,
  anchor: () => ScreenRect,
  cause: "pointer" | "keyboard",
): VisualizationClickEvent | null {
  const values = clickedValues(click, context);
  if (values.length === 0) return null;
  return { kind, values, anchor: anchor(), cause };
}

/** A Herceg input's cause as a click's: the keyboard's, or the pointer's for anything else. */
export function causeOf(cause: string): "pointer" | "keyboard" {
  return cause === "keyboard" ? "keyboard" : "pointer";
}
