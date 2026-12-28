import type { ClickedValue } from "@novi/core";
import {
  clickedValues,
  type DrawingContext,
  namedValues,
  type VisualizationClick,
} from "@novi/viz";
import type { ClickablePredicate } from "herceg";
import type { ScreenRect, TakesClick, VisualizationClickEvent } from "../contracts.ts";

/** What a click is read in: the drawing and its result, and what the page takes. */
export interface ClickContext extends DrawingContext {
  /** Every click standing for values is taken when absent. */
  takes?: TakesClick | undefined;
}

/**
 * The values a click stands for where the page takes it; null where it
 * stands for none (the plot, a legend, an "Other" slice) or the page
 * offers nothing for them. A target it is null for shows no pointer.
 */
export function takenValues(
  click: VisualizationClick,
  context: ClickContext,
): ClickedValue[] | null {
  const values = clickedValues(click, context);
  if (values.length === 0) return null;
  return context.takes === undefined || context.takes(values) ? values : null;
}

/**
 * Whether a click on a chart's item would be taken (`takenValues`), asked
 * at each move of the pointer. An item's rows can take a pass over the
 * table to find, so the page is asked first of what its groups name, and
 * where that is not enough (all rows' total, a period), of all it stands
 * for, read once while the pointer stays on it.
 */
export function takenItems(context: ClickContext): ClickablePredicate {
  const { takes } = context;
  const taken = (values: readonly ClickedValue[]) =>
    values.length > 0 && (takes === undefined || takes(values));
  let last: { key: string; values: ClickedValue[] } | undefined;
  return (target) => {
    if (taken(namedValues(target, context))) return true;
    const key = JSON.stringify([target.markId, target.item, target.panel]);
    if (last?.key !== key) last = { key, values: clickedValues({ target }, context) };
    return taken(last.values);
  };
}

/**
 * A click as the page hears it, or null where it is not taken
 * (`takenValues`): those are not reported. `anchor` is read only for a
 * click that is reported.
 */
export function clickEvent(
  kind: VisualizationClickEvent["kind"],
  click: VisualizationClick,
  context: ClickContext,
  anchor: () => ScreenRect,
  cause: "pointer" | "keyboard",
): VisualizationClickEvent | null {
  const values = takenValues(click, context);
  if (values === null) return null;
  return { kind, values, anchor: anchor(), cause };
}

/** A Herceg input's cause as a click's: the keyboard's, or the pointer's for anything else. */
export function causeOf(cause: string): "pointer" | "keyboard" {
  return cause === "keyboard" ? "keyboard" : "pointer";
}
