import { Grid } from "@herceg/react/grid";
import { PivotGrid } from "@herceg/react/grid/pivot";
import type { ResultSet } from "@novi/core";
import {
  type GridDrawing,
  gridCellClick,
  gridModelOptions,
  hercegTheme,
  type PivotDrawing,
  pivotCellClick,
  pivotModelOptions,
  toHercegTable,
} from "@novi/viz";
import { rowView } from "herceg";
import { createGridModel, type GridEvents, type GridModelOptions } from "herceg/grid";
import { createPivotGridModel } from "herceg/grid/pivot";
import {
  type PointerEvent,
  type RefObject,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
} from "react";
import { t } from "../../../i18n/index.ts";
import type { ColumnSort, HeaderSort, ScreenRect, VisualizationClickEvent } from "../contracts.ts";
import { focusedRect, pointAt } from "./anchor.ts";
import { clickEvent } from "./clicks.ts";

/** Grids take the charts' theme, so cells, headers, and charts share the page's colors. */
const THEME = hercegTheme();

interface GridViewProps<D> {
  drawing: D;
  result: ResultSet;
  label: string | undefined;
  onClick: ((event: VisualizationClickEvent) => void) | undefined;
  onRender: (() => void) | undefined;
  /**
   * The id of the notice beside the drawing (what it does not show, and
   * settings drawn otherwise), which describes a drawing that writes no
   * description of its own.
   */
  describedBy?: string | undefined;
}

/**
 * Adds the notice beside the drawing to the description of the grid
 * Herceg draws in `box`, after the one it writes of its keys: a grid takes
 * a name from its options, but no description. Herceg sets its own once,
 * when the grid is made (for each `model`).
 */
function useNotice(
  box: RefObject<HTMLDivElement | null>,
  describedBy: string | undefined,
  model: object,
): void {
  useEffect(() => {
    const grid = box.current?.querySelector("[role=grid], [role=treegrid]");
    if (!grid || describedBy === undefined) return;
    const own = (grid.getAttribute("aria-describedby") ?? "").split(" ").filter(Boolean);
    if (own.includes(describedBy)) return;
    grid.setAttribute("aria-describedby", [...own, describedBy].join(" "));
    return () => grid.setAttribute("aria-describedby", own.join(" "));
  }, [box, describedBy, model]);
}

/**
 * Marks the totals row's cells under measures that do not add up
 * (`GridDrawing.untotalled`), and names each for assistive technology
 * ("Average is not totalled"); the style sheet shows a marked cell empty.
 * Herceg's grid writes "Total" in the first shown column without a total
 * and names no cell.
 *
 * The cells are Herceg's: it keeps the text node it writes each one's
 * text to, and uses a cell again for another column as columns scroll,
 * move, and hide. So nothing here writes or removes a cell's text (a text
 * node replaced is one Herceg writes to for good, unseen), and a mark is
 * taken off as soon as its cell is drawn for a column that has a total.
 * Returns the marking itself, to run after each of the grid's renders as
 * well as on every change to the row. The totals row is the last of the
 * grid's row groups.
 */
function useUntotalled(
  box: RefObject<HTMLDivElement | null>,
  model: ReturnType<typeof createGridModel>,
  untotalled: GridDrawing["untotalled"],
): () => void {
  const marking = useRef<() => void>(() => {});
  useEffect(() => {
    const element = box.current;
    if (!element || untotalled === undefined || untotalled.length === 0) return;
    const names = new Map(untotalled.map(({ column, name }) => [column, name]));
    const totalsCells = () => {
      const groups = element.querySelectorAll("[role=rowgroup]");
      return groups[groups.length - 1]?.querySelectorAll("[role=gridcell]") ?? [];
    };
    const unmark = (cell: Element) => {
      if (!cell.hasAttribute(UNTOTALLED)) return;
      cell.removeAttribute(UNTOTALLED);
      cell.removeAttribute("aria-label");
    };
    const mark = () => {
      if (model.totalsRow === null) return;
      for (const cell of totalsCells()) {
        const index = Number(cell.getAttribute("aria-colindex")) - 1;
        const name = names.get(model.columnLayout[index]?.field ?? "");
        if (name === undefined) {
          unmark(cell);
          continue;
        }
        if (!cell.hasAttribute(UNTOTALLED)) cell.setAttribute(UNTOTALLED, "");
        if (cell.getAttribute("aria-label") !== name) cell.setAttribute("aria-label", name);
      }
    };
    marking.current = mark;
    mark();
    const observer = new MutationObserver(mark);
    observer.observe(element, {
      childList: true,
      subtree: true,
      characterData: true,
      attributes: true,
      attributeFilter: ["aria-colindex"],
    });
    return () => {
      observer.disconnect();
      marking.current = () => {};
      for (const cell of totalsCells()) unmark(cell);
    };
  }, [box, model, untotalled]);
  return useCallback(() => marking.current(), []);
}

/**
 * Marks a totals cell under a measure that is not totalled: the style sheet
 * shows it empty, and the mark is what says its name is this page's to take off.
 */
const UNTOTALLED = "data-untotalled";

/**
 * Where a grid's click happened: the pointer's last press in the grid, or
 * for the keyboard the cell it is on.
 */
function useClickPlace() {
  const box = useRef<HTMLDivElement>(null);
  const pressed = useRef<ScreenRect | null>(null);
  const onPointerDownCapture = (event: PointerEvent) => {
    pressed.current = pointAt(event.clientX, event.clientY);
  };
  const place = (cause: "pointer" | "keyboard"): ScreenRect => {
    if (cause === "pointer" && pressed.current !== null) return pressed.current;
    return box.current ? focusedRect(box.current) : pointAt(0, 0);
  };
  return { box, onPointerDownCapture, place };
}

/**
 * A table drawing in Herceg's grid. The model is made once per result (and
 * zone and locale) and kept: new settings change its columns, fields, and
 * totals in place, so its sort and scroll stay. Rows are never rendered by
 * React; the grid mounts only those in view.
 */
export function GridView({
  drawing,
  result,
  label,
  onClick,
  onRender,
  headerSort,
  describedBy,
}: GridViewProps<GridDrawing> & { headerSort?: HeaderSort | undefined }) {
  const table = toHercegTable(result);
  const view = useMemo(() => rowView(table), [table]);
  const options = useMemo(() => gridModelOptions(drawing, table, view), [drawing, table, view]);
  const { timeZone, locale } = drawing;
  // Made once per view, zone, and locale; later options are applied below.
  // The page's sort is applied before the first draw, so rows never show
  // unsorted first.
  const model = useMemo(() => {
    const made = createGridModel(options);
    madeWith.set(made, options);
    if (headerSort !== undefined) applyHeaderSort(made, headerSort);
    return made;
  }, [view, timeZone, locale]);

  useLayoutEffect(() => {
    if (madeWith.get(model) === options) return;
    madeWith.set(model, options);
    model.setColumns(options.columns);
    model.update({ fields: options.fields, totals: options.totals ?? null });
  }, [model, options]);

  useHeaderSort(model, headerSort);

  const { box, onPointerDownCapture, place } = useClickPlace();
  useNotice(box, describedBy, model);
  const markUntotalled = useUntotalled(box, model, drawing.untotalled);
  const handleCellClick = (event: GridEvents["cellClick"]) => {
    if (onClick === undefined) return;
    const click = gridCellClick(model, event);
    if (click === undefined) return;
    const reported = clickEvent(
      "cell",
      click,
      { result, drawing },
      () => place(event.cause),
      event.cause,
    );
    if (reported) onClick(reported);
  };

  return (
    <div className="viz-grid" ref={box} onPointerDownCapture={onPointerDownCapture}>
      <Grid
        model={model}
        ariaLabel={label ?? t("Results")}
        theme={THEME}
        style={{ width: "100%", height: "100%" }}
        onCellClick={onClick ? handleCellClick : undefined}
        onRender={() => {
          markUntotalled();
          onRender?.();
        }}
      />
    </div>
  );
}

type SortableModel = Pick<
  ReturnType<typeof createGridModel>,
  "sort" | "setSort" | "cycleSort" | "columnLayout" | "columnIndex"
>;

const toKey = (sort: ColumnSort) => ({
  field: sort.column,
  order: sort.direction === "asc" ? ("ascending" as const) : ("descending" as const),
});

/**
 * Shows the page's order on the headers, and with `onSort` hands header
 * clicks to the page. Herceg's grid sorts the rows on a header click
 * itself and has no way to ask the application first, so the model's
 * `cycleSort` (what a header click calls) is replaced while the page
 * decides, and put back after.
 */
function useHeaderSort(model: SortableModel, headerSort: HeaderSort | undefined): void {
  useLayoutEffect(() => {
    if (headerSort !== undefined) applyHeaderSort(model, headerSort);
  }, [model, headerSort]);

  useLayoutEffect(() => {
    const onSort = headerSort?.onSort;
    if (onSort === undefined) return;
    const target = model as { cycleSort?: SortableModel["cycleSort"] };
    target.cycleSort = (column, options) => {
      const field = model.columnLayout[model.columnIndex(column)]?.field;
      if (field == null) return;
      const current = headerSort?.sorted ?? [];
      const own = current.find((sort) => sort.column === field);
      // Ascending, then descending, then not sorted by it, as Herceg's own headers go.
      const next: ColumnSort | null =
        own === undefined
          ? { column: field, direction: "asc" }
          : own.direction === "asc"
            ? { column: field, direction: "desc" }
            : null;
      const others = options?.additive ? current.filter((sort) => sort.column !== field) : [];
      onSort(next ? [...others, next] : others);
    };
    return () => {
      delete target.cycleSort;
    };
  }, [model, headerSort]);
}

/** Sorts the model as the page says, on the columns it has; nothing when it is already so. */
function applyHeaderSort(model: SortableModel, headerSort: HeaderSort): void {
  const fields = new Set(model.columnLayout.map((column) => column.field));
  const keys = headerSort.sorted.filter((sort) => fields.has(sort.column)).map(toKey);
  const same =
    keys.length === model.sort.length &&
    keys.every(
      (key, index) =>
        model.sort[index]?.field === key.field &&
        (model.sort[index]?.order ?? "ascending") === key.order,
    );
  if (!same) model.setSort(keys);
}

/** The options a grid model was made with or last given. */
const madeWith = new WeakMap<object, GridModelOptions>();

/** Pivots a view was unmounted from, let go of in the next microtask unless mounted again. */
const leaving = new Set<object>();

/**
 * A pivot drawing in Herceg's pivot grid: one grouping down, one across,
 * the measures in the cells. The pivot follows a view of the result, and
 * is let go of when the drawing changes or the grid leaves the page.
 */
export function PivotView({
  drawing,
  result,
  label,
  onClick,
  onRender,
  describedBy,
}: GridViewProps<PivotDrawing>) {
  const table = toHercegTable(result);
  const options = useMemo(() => pivotModelOptions(drawing, table), [drawing, table]);
  const model = useMemo(() => createPivotGridModel(options), [options]);
  useEffect(() => {
    // React's strict mode unmounts and mounts again at once: keep the pivot then.
    leaving.delete(options);
    return () => {
      leaving.add(options);
      queueMicrotask(() => {
        if (!leaving.delete(options)) return;
        options.data.dispose();
      });
    };
  }, [options]);

  const { box, onPointerDownCapture, place } = useClickPlace();
  useNotice(box, describedBy, model);
  const handleCellClick = (event: GridEvents["cellClick"]) => {
    if (onClick === undefined) return;
    const click = pivotCellClick(options.data, model, event);
    if (click === undefined) return;
    const reported = clickEvent(
      "cell",
      click,
      { result, drawing },
      () => place(event.cause),
      event.cause,
    );
    if (reported) onClick(reported);
  };

  return (
    <div
      className="viz-grid"
      data-kind="pivot"
      ref={box}
      onPointerDownCapture={onPointerDownCapture}
    >
      <PivotGrid
        model={model}
        ariaLabel={label ?? t("Results")}
        theme={THEME}
        style={{ width: "100%", height: "100%" }}
        onCellClick={onClick ? handleCellClick : undefined}
        onRender={onRender ? () => onRender() : undefined}
      />
    </div>
  );
}
