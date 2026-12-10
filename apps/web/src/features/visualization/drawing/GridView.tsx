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
   * What the notice beside the drawing says (what it does not show, and
   * settings drawn otherwise), which the grid takes as its description.
   */
  description?: string | undefined;
}

type TableModel = ReturnType<typeof createGridModel>;

/**
 * Names the totals row's cells under measures that do not add up
 * (`GridDrawing.untotalled`, "Average is not totalled") for assistive
 * technology. Herceg leaves such a cell empty and names only the row, with
 * no way to name one of its cells.
 *
 * The cells are Herceg's, and it uses one again for another column as
 * columns scroll, move, and hide; it writes every change in a frame that
 * ends with its render. So after each render, the cell drawn for such a
 * measure is named, and a cell this named that is now drawn for another
 * column loses the name. Nothing else of a cell is touched. Returns the
 * naming, to run after each of the grid's renders. The totals row is the
 * last of the grid's row groups.
 */
function useUntotalledNames(
  box: RefObject<HTMLDivElement | null>,
  model: TableModel,
  untotalled: GridDrawing["untotalled"],
): () => void {
  /** The cells this has named, so that only those are ever unnamed. */
  const named = useRef(new WeakSet<Element>());
  const naming = useCallback(() => {
    const element = box.current;
    if (!element) return;
    const names = new Map((untotalled ?? []).map(({ column, name }) => [column, name]));
    const groups = element.querySelectorAll("[role=rowgroup]");
    const cells = groups[groups.length - 1]?.querySelectorAll("[role=gridcell]") ?? [];
    for (const cell of cells) {
      const index = Number(cell.getAttribute("aria-colindex")) - 1;
      const name =
        model.totalsRow === null ? undefined : names.get(model.columnLayout[index]?.field ?? "");
      if (name !== undefined) {
        if (cell.getAttribute("aria-label") !== name) cell.setAttribute("aria-label", name);
        named.current.add(cell);
      } else if (named.current.has(cell)) {
        cell.removeAttribute("aria-label");
        named.current.delete(cell);
      }
    }
  }, [box, model, untotalled]);
  // New names without a new frame (a measure's title changed) apply at once.
  useLayoutEffect(naming, [naming]);
  return naming;
}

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
 * zone and locale) and kept: new settings change its columns, fields,
 * totals, and totals label in place, so its sort and scroll stay. Rows are
 * never rendered by React; the grid mounts only those in view.
 */
export function GridView({
  drawing,
  result,
  label,
  onClick,
  onRender,
  headerSort,
  description,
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
    const before = madeWith.get(model);
    if (before === options) return;
    madeWith.set(model, options);
    applyOptions(model, before, options);
  }, [model, options]);

  useHeaderSort(model, headerSort);

  const { box, onPointerDownCapture, place } = useClickPlace();
  const nameUntotalled = useUntotalledNames(box, model, drawing.untotalled);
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
        ariaDescription={description}
        theme={THEME}
        style={{ width: "100%", height: "100%" }}
        onCellClick={onClick ? handleCellClick : undefined}
        onRender={() => {
          nameUntotalled();
          onRender?.();
        }}
      />
    </div>
  );
}

/**
 * Gives a model new options in place: columns, fields, totals, and the
 * totals label. The model refuses columns naming an aggregate its totals
 * lack, so where the new columns name one the totals in place lack (a
 * column that adds up, shown again), those totals go first, and the new
 * ones come with the rest. Totals replaced stop following the view.
 */
function applyOptions(
  model: TableModel,
  before: GridModelOptions | undefined,
  options: GridModelOptions,
): void {
  const had = new Set(before?.totals?.aggregates.map((aggregate) => aggregate.name));
  const lacking = options.columns.some(
    (column) => column.aggregate !== undefined && !had.has(column.aggregate),
  );
  if (lacking) model.update({ totals: null });
  model.setColumns(options.columns);
  model.update({
    fields: options.fields,
    totals: options.totals ?? null,
    totalsLabel: options.totalsLabel,
  });
  if (before?.totals && before.totals !== options.totals) before.totals.dispose();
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
  description,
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
        ariaDescription={description}
        theme={THEME}
        style={{ width: "100%", height: "100%" }}
        onCellClick={onClick ? handleCellClick : undefined}
        onRender={onRender ? () => onRender() : undefined}
      />
    </div>
  );
}
