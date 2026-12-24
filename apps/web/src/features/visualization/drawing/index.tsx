import { isNoviError, type ResultSet } from "@novi/core";
import {
  type Drawn,
  drawWith,
  type Notice,
  noticeTexts,
  type ResultStats,
  type StaleSetting,
  type StoredSettings,
  staleSettings,
  type VisualizationImplementation,
  type VizContext,
} from "@novi/viz";
import type {
  HeaderSort,
  TableReading,
  TakesClick,
  VisualizationClickEvent,
} from "../contracts.ts";
import { ChartView } from "./ChartView.tsx";
import { DrawBoundary } from "./DrawBoundary.tsx";
import { ElementView } from "./ElementView.tsx";
import { GridView, PivotView } from "./GridView.tsx";
import { RemoteGridView } from "./RemoteGridView.tsx";
import { RemotePivotView } from "./RemotePivotView.tsx";
import { TileView } from "./TileView.tsx";

export { drawsAsPicture } from "@novi/viz";
export { savePicture } from "./picture.ts";

/**
 * The module that draws, loaded when a result is first drawn: Herceg, its
 * React chart and grids, and Novi's views over them. Nothing here is in the
 * app's first bundle.
 */

/** What drawing a result came to. */
export type DrawOutcome =
  | { status: "drawn"; drawn: Drawn }
  /**
   * A column it was saved with for a part of it is gone (or no longer
   * fits there): it is not drawn as something it was not saved as.
   */
  | { status: "stale"; stale: StaleSetting[]; reason: string }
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
    const stale = staleSettings(error);
    if (stale !== undefined && isNoviError(error)) {
      return { status: "stale", stale, reason: error.message };
    }
    if (isNoviError(error) && error.code === "unsupported") {
      return { status: "unsupported", reason: error.message };
    }
    return { status: "failed", error };
  }
}

export interface DrawingViewProps {
  drawn: Drawn;
  notices?: readonly Notice[];
  result: ResultSet;
  onBaseMapFailure: (reason: "load" | "layout") => void;
  /** The box's size, which the drawing was made for. */
  size: { width: number; height: number };
  label: string | undefined;
  /** Someone reading a published page; see `Visualization`. */
  visitor: boolean | undefined;
  onClick: ((event: VisualizationClickEvent) => void) | undefined;
  /** Which clicks `onClick` hears; see `Visualization`. */
  takesClick?: TakesClick | undefined;
  onRender: ((omissions?: Notice[]) => void) | undefined;
  /** How a table's headers sort; tables only. */
  headerSort?: HeaderSort | undefined;
  /** Windows for a drawing that reads on from the database. */
  reading?: TableReading | undefined;
  /**
   * The id of the notice beside the drawing, which describes a tile and a
   * drawing that draws itself. A chart's own description says what it does
   * not show, and a grid takes the notices' words as its description.
   */
  describedBy?: string | undefined;
}

/** A drawing on screen: a chart, a grid, a pivot, a tile, or an element the visualization draws. */
export function DrawingView({
  drawn,
  notices = drawn.notices,
  onBaseMapFailure,
  result,
  size,
  label,
  visitor,
  onClick,
  takesClick,
  onRender,
  headerSort,
  reading,
  describedBy,
}: DrawingViewProps) {
  const { drawing } = drawn;
  const common = { result, label, onClick, takesClick, onRender };
  const described = { describedBy };
  // A grid's description is Herceg's to write, from words: the notices', where the page shows any.
  const said = describedBy === undefined ? "" : noticeTexts(notices).join(" ");
  const description = said === "" ? undefined : said;
  return (
    <DrawBoundary guarding={drawing} visitor={visitor}>
      {(onFailure) =>
        drawing.kind === "chart" ? (
          <ChartView
            drawing={drawing}
            onBaseMapFailure={onBaseMapFailure}
            onFailure={onFailure}
            {...common}
          />
        ) : drawing.kind === "grid" && reading !== undefined ? (
          <RemoteGridView
            key={reading.reads.key}
            drawing={drawing}
            result={result}
            reads={reading.reads}
            sort={reading.sort}
            label={label}
            onClick={onClick}
            takesClick={takesClick}
            onRender={onRender}
            headerSort={headerSort}
            description={description}
          />
        ) : drawing.kind === "grid" ? (
          <GridView
            drawing={drawing}
            headerSort={headerSort}
            description={description}
            {...common}
          />
        ) : drawing.kind === "pivot" && reading !== undefined ? (
          <RemotePivotView
            key={reading.reads.key}
            drawing={drawing}
            reads={reading.reads}
            description={description}
            {...common}
          />
        ) : drawing.kind === "pivot" ? (
          <PivotView drawing={drawing} description={description} {...common} />
        ) : drawing.kind === "tile" ? (
          <TileView drawing={drawing} visitor={visitor} {...common} {...described} />
        ) : (
          <ElementView
            key={drawn.type}
            drawing={drawing}
            settings={drawn.settings}
            size={size}
            onFailure={onFailure}
            {...common}
            {...described}
          />
        )
      }
    </DrawBoundary>
  );
}
