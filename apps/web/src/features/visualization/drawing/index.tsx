import { isNoviError, type ResultSet } from "@novi/core";
import {
  type Drawn,
  drawWith,
  type ResultStats,
  type StoredSettings,
  type VisualizationImplementation,
  type VizContext,
} from "@novi/viz";
import type { VisualizationClickEvent } from "../contracts.ts";
import { ChartView } from "./ChartView.tsx";
import { DrawBoundary } from "./DrawFailure.tsx";
import { GridView, PivotView } from "./GridView.tsx";
import { TileView } from "./TileView.tsx";

/**
 * The module that draws, loaded when a result is first drawn: Herceg, its
 * React chart and grids, and Novi's views over them. Nothing here is in the
 * app's first bundle.
 */

/** What drawing a result came to. */
export type DrawOutcome =
  | { status: "drawn"; drawn: Drawn }
  /** The visualization cannot draw this result (a `NoviError` "unsupported"): why, in words. */
  | { status: "unsupported"; reason: string }
  | { status: "failed"; error: unknown };

/**
 * Draws a result with a loaded implementation, synchronously, so a change
 * of settings or size draws in the frame it happens. The result's Herceg
 * table is made once per run and shared (`toHercegTable`); `stats` are the
 * result's, computed once.
 */
export function draw(
  implementation: VisualizationImplementation,
  type: string,
  result: ResultSet,
  settings: StoredSettings,
  context: VizContext,
  stats: ResultStats,
): DrawOutcome {
  try {
    return {
      status: "drawn",
      drawn: drawWith(implementation, type, result, settings, context, stats),
    };
  } catch (error) {
    if (isNoviError(error) && error.code === "unsupported") {
      return { status: "unsupported", reason: error.message };
    }
    return { status: "failed", error };
  }
}

export interface DrawingViewProps {
  drawn: Drawn;
  result: ResultSet;
  label: string | undefined;
  onClick: ((event: VisualizationClickEvent) => void) | undefined;
  onRender: (() => void) | undefined;
}

/** A drawing on screen: a chart, a grid, a pivot, or a tile. */
export function DrawingView({ drawn, result, label, onClick, onRender }: DrawingViewProps) {
  const { drawing } = drawn;
  const common = { result, label, onClick, onRender };
  return (
    <DrawBoundary guarding={drawing}>
      {drawing.kind === "chart" ? (
        <ChartView drawing={drawing} {...common} />
      ) : drawing.kind === "grid" ? (
        <GridView drawing={drawing} {...common} />
      ) : drawing.kind === "pivot" ? (
        <PivotView drawing={drawing} {...common} />
      ) : (
        <TileView drawing={drawing} {...common} />
      )}
    </DrawBoundary>
  );
}
