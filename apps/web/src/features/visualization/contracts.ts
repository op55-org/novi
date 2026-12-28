import type { ClickedValue, ResultSet, ViewWindowAnswer } from "@novi/core";
import type { WindowAsk } from "@novi/viz";
import type { RunPhase } from "../runs/index.ts";
import type { KeptView } from "./keptView.ts";

/**
 * What the page knows of a query's run, as a `Visualization` is given it.
 * The page runs queries; the visualization never fetches.
 *
 * - `waiting`: nothing is asked for yet (a dashboard's card before its
 *   turn): the skeleton of what will be drawn, and nothing busy.
 * - `running`: a run is under way. `result` is the last one, when there is
 *   one: it stays drawn, marked busy, so a dashboard that refreshes does
 *   not blank its cards.
 * - `failed`: the run failed; `error` says why (a `NoviError` from the server).
 * - `done`: the run's result.
 */
export type VisualizationRun =
  | { status: "waiting"; result?: undefined }
  | { status: "running"; result?: ResultSet | undefined }
  | { status: "failed"; error: unknown }
  | { status: "done"; result: ResultSet };

/** Where something is on screen, in the viewport's CSS pixels (as `getBoundingClientRect` gives). */
export interface ScreenRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

/**
 * A click on a visualization, as the page hears it: what was clicked, the
 * values of the result's columns it stands for, and where, so the page can
 * open a menu there. The visualization draws no menu itself.
 *
 * | `kind` | Made by | `values` |
 * | --- | --- | --- |
 * | `item` | A chart's bar, point, slice, cell, node | Its groupings (a range for a time bucket or a bin), then its measure where it is one row's |
 * | `cell` | A table's or a pivot table's cell | Its value, after its row's groupings in a summary |
 * | `tile` | A number, trend, or progress tile | The cell of the result it shows |
 * | `range` | Brushing across a time axis | The range of the periods brushed |
 *
 * Clicks on what stands for no values (the plot's background, a legend,
 * an "Other" slice) are not reported.
 */
export interface VisualizationClickEvent {
  kind: "item" | "cell" | "tile" | "range";
  values: ClickedValue[];
  /**
   * Where to open a menu: the pointer (a rect of no size) for a click, the
   * item or cell itself for the keyboard, the brushed range for a brush.
   */
  anchor: ScreenRect;
  cause: "pointer" | "keyboard";
  /**
   * Aborts once the values clicked stop standing for what is on screen (a
   * table's reading that ended): the page closes the menu it opened for
   * the click. Absent where they stand as long as the answer does.
   */
  ends?: AbortSignal | undefined;
}

/**
 * Whether a click standing for these values does anything where the
 * visualization is shown: the page asks what it offers for a kind of
 * target (`canDrill`), and what a filter wired to it takes. A click it
 * says no to is not reported, and its target shows no pointer.
 *
 * What it says yes to it says yes to with more beside: another grouping's
 * value, or the groups of a number that came without them (`of: []`). The
 * pointer is answered from an item's groups before its rows are read
 * (`takenItems`), and the rows can only add to them.
 */
export type TakesClick = (values: readonly ClickedValue[]) => boolean;

/** A picture's file: SVG, or PNG drawn from it. */
export type PictureFormat = "svg" | "png";

/**
 * The drawing on screen as a picture, which `Visualization` gives the page
 * (`onPicture`) while it shows a drawing that can be one: a chart, a tile,
 * or a self-drawn visualization whose renderer writes SVG. A table is not
 * one; its rows are downloaded instead.
 */
export interface VisualizationPicture {
  /** What the picture leaves out, said once beside the formats. */
  note?: string;
  /**
   * Writes the picture at a slide's size, in the mode on screen, with its
   * title and what the drawing says of itself, and hands it to the browser
   * to save under the drawing's name. Rejects with what went wrong.
   */
  save(format: PictureFormat): Promise<void>;
}

/** What a drawing became, once it is on screen. */
export interface VisualizationRendered {
  /** The visualization drawn: the one chosen, or the one "auto" chose. */
  type: string;
  kind: "chart" | "grid" | "pivot" | "tile" | "element";
}

/** A sort of a result's rows by one of its columns, as a table's header shows it. */
export interface ColumnSort {
  /** The result column's name. */
  column: string;
  direction: "asc" | "desc";
}

/**
 * How a table's headers sort, when the page has a say. `sorted` is the
 * order the rows arrived in, shown on the headers. With `onSort`, a
 * header click asks the page for an order instead of sorting the rows on
 * screen: a result cut short must be sorted by the database, since the
 * rows it left out may come first. Without it the table sorts the rows it
 * shows, at once.
 */
export interface HeaderSort {
  sorted: readonly ColumnSort[];
  onSort?: ((sorted: ColumnSort[]) => void) | undefined;
}

/**
 * How a table the row limit cut reads on: windows of the answer shown,
 * which the page asks the server for. `key` names what is read (the
 * question, card, or query, at what revision and with what values);
 * another key is another table, read from its start.
 */
export interface TableReads {
  key: string;
  read: (
    ask: WindowAsk,
    signal: AbortSignal,
    onPhase?: (phase: RunPhase | null) => void,
  ) => Promise<ViewWindowAnswer>;
  /**
   * Refresh: the page reads what the table shows again as opening it does
   * (the question or dashboard as it is now, run past the cache), and gives
   * the table the new answer, its columns included.
   */
  refresh: () => void;
  /**
   * How a person left the table, which the page keeps beyond one key (the
   * dashboard's filters' values) and shares between the grids that show
   * it (a card, and the card opened large); its download follows the order
   * on screen (`KeptView.downloadSort`). Without it, each table starts as
   * the page orders it.
   */
  view?: KeptView | undefined;
}

/** A table that reads on, as a drawing is given it: its windows, and a sort a header chose first. */
export interface TableReading {
  reads: TableReads;
  sort?: readonly ColumnSort[] | undefined;
}
