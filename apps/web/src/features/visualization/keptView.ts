import type { PivotDrawing } from "@novi/viz";
import type { GroupKey, SortKey } from "herceg";
import type { GridPivotSort } from "herceg/grid/remote";
import type { ColumnSort } from "./contracts.ts";
import type { PivotSession } from "./drawing/pivotSession.ts";

/**
 * How a person left a table that reads on: its sort, the order of its
 * groups, and the groups open. A page keeps one for each table it shows
 * (a card, a question's answer), beyond the grids that draw it: the card
 * opened large, the card back from it, and the card under other values of
 * the dashboard's filters show the table as it was left, and its download
 * follows the order on screen.
 */
export interface LeftView {
  /**
   * The page's own order the view was set over (`orderKey` of
   * `HeaderSort.sorted`): where the page shows another, the question was
   * sorted otherwise and the view does not hold.
   */
  over: string;
  /** The order of the rows, the page's own where the person gave none. */
  sort: readonly ColumnSort[];
  /**
   * The order of the groups, with what they group by (as JSON) when it was
   * set; null for a table without groups. Another grouping does not take it.
   */
  groups: { grouping: string; sort: readonly SortKey[] } | null;
  /** The groups open, by their keys, of that grouping. */
  open: readonly GroupKey[];
  /** A pivot sorts over these two axes and measures. Downloads still follow the question. */
  pivot?: { shape: string; sort: readonly GridPivotSort[] };
}

/** A grid drawing a kept view: how it looks now, and how it takes a view another left. */
export interface ViewDrawer {
  look(): LeftView;
  take(view: LeftView): void;
}

/**
 * Why a pivot stays the rows its answer holds: a statement of it is larger
 * than the engine takes, in the server's words, or two readings in a row
 * lost records under its headings.
 */
export type Bounded = { why: "too-large"; message: string } | { why: "headings" };

/**
 * A table's view as the page keeps it (`TableReads.view`). The grids that
 * read the table on draw it: the last one to start is on top (the card
 * opened large over the card), and says how the table looks; when one
 * ends, how it looked is kept, and the others take it.
 */
export interface KeptView {
  /** The pivot on screen, shared until its last grid leaves. */
  pivot?: PivotSession;
  /**
   * A reading of this answer (`runId`) of these axes (`key`) lost records
   * under its headings: once for an answer, however many views show it.
   */
  lost(key: string, runId: string): void;
  /**
   * A reading of this answer drew what its view asks for. What a reading
   * of an earlier answer lost was a change in the data, now behind it.
   */
  drew(key: string, runId: string): void;
  /**
   * A window of these axes needs a statement larger than the engine takes,
   * which `message` says. Every answer's is as large, so none is read on
   * again, except where a person's own sort was in it (`sorted`): the next
   * answer is read without.
   */
  tooLarge(key: string, runId: string, message: string, sorted: boolean): void;
  /**
   * Why the pivot stays the rows this answer holds, or null while it reads
   * on: it is too large, or the reading that retried a loss lost records in
   * its turn, none between the two having drawn. Data that changed twice
   * and a key the database does not find again look the same from here.
   */
  bounded(key: string, runId: string): Bounded | null;
  /** The view as the grid on top draws it now, or as the last one left it; null before either. */
  current(): LeftView | null;
  /**
   * The order a download of the table follows: the sort the grid on top
   * reads in, where a person gave one; undefined for the question's own,
   * and while no grid reads the table on.
   */
  downloadSort(): ColumnSort[] | undefined;
  /**
   * A sort a person chose before any grid reads the table on (a header of
   * rows in no particular order, which the table then reads on in).
   */
  choose(over: string, sort: readonly ColumnSort[]): void;
  /** A grid draws the view, and the call returned ends it: how it looked is kept, and the others take it. */
  draw(drawer: ViewDrawer): () => void;
  /** Hears the view kept or chosen, not each change a grid makes while it draws it. */
  subscribe(listener: () => void): () => void;
  /** Counts each view kept or chosen: what `subscribe` hears, for `useSyncExternalStore`. */
  version(): number;
}

/** The sort survives a change of filters, but only on these axes and measures. */
export function pivotViewShape(drawing: PivotDrawing): string {
  return JSON.stringify([
    drawing.rows,
    drawing.pivot,
    drawing.measures.map((m) => m.column),
    drawing.apart,
    drawing.totals,
  ]);
}

/** A page's order as a view's `over` is written: the same order is the same text. */
export function orderKey(sorted: readonly ColumnSort[]): string {
  return JSON.stringify(sorted.map(({ column, direction }) => ({ column, direction })));
}

/** A view for one table, kept by the page that shows it. */
export function keptView(): KeptView {
  let left: LeftView | null = null;
  let count = 0;
  let loss: { key: string; runId: string; repeated: boolean } | undefined;
  let refused: { key: string; runId: string | null; message: string } | undefined;
  const drawers: ViewDrawer[] = [];
  const listeners = new Set<() => void>();
  const changed = () => {
    count += 1;
    for (const listener of [...listeners]) listener();
  };
  const current = (): LeftView | null => drawers.at(-1)?.look() ?? left;
  const bounded = (key: string, runId: string): Bounded | null => {
    if (refused?.key === key && (refused.runId ?? runId) === runId)
      return { why: "too-large", message: refused.message };
    const lost = loss?.key === key && loss.runId === runId && loss.repeated;
    return lost ? { why: "headings" } : null;
  };
  return {
    current,
    lost(key, runId) {
      const again = loss?.key === key;
      if (again && loss?.runId === runId) return;
      loss = { key, runId, repeated: again };
      changed();
    },
    drew(key, runId) {
      if (loss?.key === key && loss.runId !== runId) loss = undefined;
    },
    tooLarge(key, runId, message, sorted) {
      if (bounded(key, runId)?.why === "too-large") return;
      refused = { key, runId: sorted ? runId : null, message };
      changed();
    },
    bounded,
    downloadSort() {
      const top = drawers.at(-1);
      if (top === undefined) return undefined;
      const view = top.look();
      return view.sort.length === 0 || orderKey(view.sort) === view.over
        ? undefined
        : [...view.sort];
    },
    choose(over, sort) {
      left = { ...(current() ?? { groups: null, open: [] }), over, sort: [...sort] };
      for (const drawer of drawers) drawer.take(left);
      changed();
    },
    draw(drawer) {
      drawers.push(drawer);
      let ended = false;
      return () => {
        if (ended) return;
        ended = true;
        const at = drawers.indexOf(drawer);
        if (at === -1) return;
        left = drawer.look();
        drawers.splice(at, 1);
        for (const other of drawers) other.take(left);
        changed();
      };
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    version: () => count,
  };
}
