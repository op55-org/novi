import { RemoteGrid } from "@herceg/react/grid/remote";
import type { ResultSet, ViewReading } from "@novi/core";
import {
  type GridDrawing,
  hercegTheme,
  ReadingRefused,
  type ReadingState,
  remoteCellClick,
  remoteGridModelOptions,
  type TableSource,
  tableSchema,
  tableSource,
  type WindowReader,
} from "@novi/viz";
import type { GroupKey, SortKey } from "herceg";
import type { GridEvents, GridSortRequest } from "herceg/grid";
import {
  createRemoteGridModel,
  type GridQuery,
  GridSourceError,
  type RemoteGridModel,
  type RemoteGridModelOptions,
  type RemotePivotModel,
} from "herceg/grid/remote";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { t } from "../../../i18n/index.ts";
import { LinkButton } from "../../../ui/index.ts";
import { phaseWords, type RunPhase } from "../../runs/index.ts";
import type {
  ColumnSort,
  HeaderSort,
  TableReads,
  TakesClick,
  VisualizationClickEvent,
} from "../contracts.ts";
import { type LeftView, orderKey, type ViewDrawer } from "../keptView.ts";
import { clickEvent } from "./clicks.ts";
import { keptColumns } from "./columnLayout.ts";
import { titleIfCut, useClickPlace } from "./GridView.tsx";
import { openGroups, reopen, useOpenGroups } from "./groups.ts";
import { noteHeadingFocus, useHeadingFocus } from "./headingFocus.ts";
import { gridMessages, readingLine } from "./readingWords.ts";

/** Grids take the charts' theme, so cells, headers, and charts share the page's colors. */
const THEME = hercegTheme();

/**
 * Rows a window asks for. The measures behind it: where a window's
 * statement sorts or scans the whole answer, 512 rows cost a few
 * milliseconds more than 128, and 2,000 tens more; a screen of scrolling
 * is then one statement, not four.
 */
const BLOCK_SIZE = 512;

interface RemoteGridViewProps {
  drawing: GridDrawing;
  /** The answer the row limit cut: its columns, and the zone its times are in. */
  result: ResultSet;
  reads: TableReads;
  /** A sort a header chose before the table read on: the reading's first order. */
  sort?: readonly ColumnSort[] | undefined;
  label: string | undefined;
  /** Hears a click on a cell: its row's values as its window gave them (`remoteCellClick`). */
  onClick?: ((event: VisualizationClickEvent) => void) | undefined;
  takesClick?: TakesClick | undefined;
  onRender: (() => void) | undefined;
  /** How the headers sort: with `onSort`, the page sorts by asking again; otherwise the reading does. */
  headerSort?: HeaderSort | undefined;
  description?: string | undefined;
}

/** What the line under the table follows: the model's state, and the reading's. */
interface LineState {
  reading: ViewReading | null;
  /** When the oldest of what it read was computed, where that was before it began. */
  oldest: string | null;
  stop: string | null;
  total: number | null;
  estimate: number | null;
  /** The latest failure, until Retry or a new query; an expired reading's until Refresh. */
  error: Error | null;
}

/** Models a view was unmounted from, let go of in the next microtask unless mounted again. */
const leaving = new Set<object>();

/**
 * A table cut by the row limit, read on in the database: Herceg's remote
 * grid over windows the page asks the server for. The answer that was
 * cut gives its columns, formats, and totals; its rows are read again a
 * window at a time, in the order the headers show, and a row not read
 * yet says it is loading. The line under it says how many rows, when
 * the table was opened, and Refresh. What went wrong is said once, by the
 * grid's notice under its rows, in Novi's words (`gridMessages`): a part
 * that failed and why, with Retry; a reading that ended, with Refresh (one
 * the server ended, as the person may no longer read it, is said by the
 * line under the table in the server's words); a window the data source
 * cannot reach, and how to get there. A cell clicked stands for what
 * the same cell of the bounded table does, read from its row as it is
 * when clicked, with its digits where its double is not them. The rows of
 * a reading that ended are out of date: they take no clicks, and the menu
 * a click opened closes (`VisualizationClickEvent.ends`). Where the page
 * keeps the table's view (`TableReads.view`), the grid starts as it was
 * left and draws it while it shows (`KeptView`).
 */
export function RemoteGridView({
  drawing,
  result,
  reads,
  sort,
  label,
  onClick,
  takesClick,
  onRender,
  headerSort,
  description,
}: RemoteGridViewProps) {
  const { timeZone, locale } = drawing;
  // The reading the source last heard of, kept with the source it is of.
  const [heard, setHeard] = useState<{ source: TableSource; state: ReadingState } | null>(null);
  // The page's order is the reading's own; the source asks for no sort while the headers show it.
  const sortedKey = orderKey(headerSort?.sorted ?? []);
  const pageSort = useMemo(() => (JSON.parse(sortedKey) as ColumnSort[]).map(toKey), [sortedKey]);
  // The page gives one `reads` per table (this view is keyed by it); the latest asks.
  const { latest: latestReads, read, phase } = useWindowReader(reads);
  // The source's schema holds a grouping column carried as digits as its digits' text (its
  // groups' keys carry no digits): a source is made anew when that changes, and only then.
  const grouped = drawing.groupBy ?? [];
  const groupedRef = useRef(grouped);
  groupedRef.current = grouped;
  const schema = tableSchema(result.columns, undefined, result.textEquality, grouped).version;
  // A new answer of the same shape (the page's answer read again: Refresh) keeps the source and
  // its grid, which read their rows again where they are; another shape (a field hidden) is
  // another table, read from its top.
  const shape = JSON.stringify([result.columns, result.textEquality ?? null, result.sealedColumns]);
  const latestResult = useRef(result);
  latestResult.current = result;
  const source = useMemo(() => {
    const result = latestResult.current;
    const made = tableSource({
      columns: result.columns,
      textEquality: result.textEquality,
      sealedColumns: result.sealedColumns,
      read,
      sorted: pageSort,
      grouped: groupedRef.current,
      onReading: (state) => setHeard({ source: made, state }),
      restart: () => latestReads.current.refresh(),
      fresh: !result.fromCache,
    });
    return made;
  }, [shape, pageSort, schema, read, latestReads]);
  const reading = heard?.source === source ? heard.state : null;
  // How a person left the table, where the page keeps it: a grid starts as it was left, and draws
  // it while it shows, so a grid that ends leaves it to the others and to the page.
  const kept = reads.view;
  const sortsItself = headerSort?.onSort === undefined;
  const columnNames = useMemo(
    () => new Set(result.columns.map((column) => column.name)),
    [result.columns],
  );
  const here = useRef<Here>({ over: sortedKey, sortsItself, columns: columnNames });
  here.current = { over: sortedKey, sortsItself, columns: columnNames };
  const options = useMemo(() => {
    const made = remoteGridModelOptions(drawing, source, {
      sort: sort === undefined ? pageSort : sort.map(toKey),
      blockSize: BLOCK_SIZE,
    });
    const left = kept?.current() ?? null;
    return left === null ? made : startedAs(made, left, here.current);
  }, [drawing, source, sort, pageSort, kept, sortsItself]);
  // Made once per source, zone, and locale; later options are applied below.
  const model = useMemo(() => {
    const made: RemoteGridModel = createRemoteGridModel({
      ...options,
      messages: gridMessages({
        estimate: () => (made.grouped ? made.estimatedRowCount : source.estimate()),
      }),
    });
    madeWith.set(made, options);
    return made;
  }, [source, timeZone, locale]);
  useReadingModel(model, source, result);
  useLayoutEffect(() => {
    const before = madeWith.get(model);
    if (before === options) return;
    madeWith.set(model, options);
    // Groups given anew read anew; the same grouping keeps its open groups and the person's order.
    const group = options.query?.group;
    const { group: held, ...query } = model.query;
    if (JSON.stringify(groupingOf(group)) !== JSON.stringify(groupingOf(held))) {
      model.setQuery(group === undefined ? query : { ...query, group });
    }
    // Each column the drawing gives as before keeps the place, width, and hiding the person gave it.
    model.setColumns(keptColumns(before?.columns, options.columns, model.columns));
    model.update({
      fields: options.fields,
      totals: options.totals ?? null,
      totalsLabel: options.totalsLabel,
    });
  }, [model, options]);

  useOpenGroups(model);
  // Drawn while it shows: it takes the groups open as the view was left, and a view another grid
  // leaves (the card opened large, closed); ended, it leaves the view as it looks.
  useLayoutEffect(() => {
    if (kept === undefined) return;
    const drawer: ViewDrawer = {
      look: () => lookOf(model, here.current.over),
      take: (view) => takeView(model, view, here.current),
    };
    const left = kept.current();
    if (left !== null) drawer.take(left);
    return kept.draw(drawer);
  }, [kept, model]);
  const { box, onPointerDownCapture, place } = useClickPlace();
  useHeadingFocus(model, box);

  const line = useLine(model, reading);
  const ended = readingEnded(line.error);
  const clicksEnd = useClicksEnd(source, result, ended);

  const onSortRequest = (request: GridSortRequest) => {
    // Asked of a grid that has changed since: not about what it shows now.
    if (request.revision !== model.revision) return;
    const onSort = headerSort?.onSort;
    if (onSort !== undefined) {
      noteHeadingFocus(model, box.current);
      onSort(request.sort.map(toColumnSort));
      return;
    }
    const { group } = model.query;
    if (group !== undefined && request.groupSort !== undefined) {
      model.setQuery({
        ...model.query,
        sort: request.sort,
        group: { ...group, sort: request.groupSort },
      });
    } else model.setSort(request.sort);
  };

  // The page reads the table again as opening it does: a new answer, and its columns.
  const refresh = () => latestReads.current.refresh();

  const handleCellClick = (event: GridEvents["cellClick"]) => {
    // Rows out of date stand for nothing the database now holds.
    if (onClick === undefined || ended) return;
    const click = remoteCellClick(model, event, result.columns);
    if (click === undefined) return;
    const reported = clickEvent(
      "cell",
      click,
      { result, drawing, takes: takesClick },
      () => place(event.cause),
      event.cause,
    );
    if (reported) onClick({ ...reported, ends: clicksEnd() });
  };

  return (
    <div className="viz-reading">
      <div className="viz-reading__grid">
        <div
          className="viz-grid"
          data-kind="reading"
          ref={box}
          onPointerDownCapture={onPointerDownCapture}
          onPointerOver={titleIfCut}
        >
          <RemoteGrid
            model={model}
            ariaLabel={label ?? t("Results")}
            ariaDescription={description}
            theme={THEME}
            style={{ width: "100%", height: "100%" }}
            onSortRequest={onSortRequest}
            onCellClick={onClick && !ended ? handleCellClick : undefined}
            onRender={onRender}
          />
        </div>
      </div>
      <ReadingFooter line={line} phase={phase} timeZone={result.timeZone} onRefresh={refresh} />
    </div>
  );
}

/**
 * A window has its own progress and lifetime. Several windows can run
 * together, so one completing must not clear another's wait. An abandoned
 * window stops contributing as soon as its signal is aborted.
 */
export function useWindowReader(reads: TableReads) {
  const latest = useRef(reads);
  latest.current = reads;
  const [phase, setPhase] = useState<RunPhase | null>(null);
  const read = useMemo(() => windowReader(latest, setPhase), []);
  return { latest, read, phase };
}

/** One progress line for all live windows of a table or pivot. */
export function windowReader(
  latest: { current: TableReads },
  setPhase: (phase: RunPhase | null) => void,
): WindowReader {
  const active = new Map<symbol, RunPhase>();
  return async (ask, signal) => {
    const id = Symbol();
    const progress = (next: RunPhase | null) => {
      if (next && !signal.aborted) active.set(id, next);
      else if (!active.delete(id)) return;
      setPhase([...active.values()].includes("queued") ? "queued" : active.size ? "running" : null);
    };
    const clear = () => progress(null);
    signal.addEventListener("abort", clear, { once: true });
    try {
      return await latest.current.read(ask, signal, progress);
    } finally {
      signal.removeEventListener("abort", clear);
      clear();
    }
  };
}

/**
 * The line under the table: where the reading stands, and Refresh, except
 * while the grid's notice offers it for a reading that ended.
 */
export function ReadingFooter({
  line,
  phase,
  timeZone,
  onRefresh,
}: {
  line: LineState;
  phase: RunPhase | null;
  timeZone: string;
  onRefresh: () => void;
}) {
  const expired = readingEnded(line.error);
  const { rows, when } = readingLine(line, timeZone);
  // A reading the server ended (access taken away, the question gone) is said in its words alone:
  // the rows it counted and the time it was opened stand for nothing now.
  const said =
    line.error instanceof ReadingRefused
      ? [line.error.message]
      : [line.stop, phase && !expired ? phaseWords(phase) : null, rows, when].filter(
          (part): part is string => part !== null,
        );
  return (
    <div className="viz__footer" role="note">
      <span className="viz__notice" title={line.stop ?? undefined}>
        {said.join(" · ")}
      </span>
      {line.reading !== null && !expired ? (
        <LinkButton onClick={onRefresh}>{t("Refresh")}</LinkButton>
      ) : null}
    </div>
  );
}

/**
 * Whether a failure is the reading's end: Herceg's expired snapshot, which
 * Refresh mends by reading the question again, whether the reading grew old
 * or the server ended it (`ReadingRefused`).
 */
export function readingEnded(error: Error | null): boolean {
  return error instanceof GridSourceError && error.code === "snapshot-expired";
}

/**
 * The signal a click on a source's rows carries (`VisualizationClickEvent.ends`):
 * aborted when the reading ends, and when the view takes another source or
 * answer, or goes. A click after that carries a new one.
 */
export function useClicksEnd(
  source: TableSource,
  answer: ResultSet,
  ended: boolean,
): () => AbortSignal {
  const held = useRef<AbortController | null>(null);
  useEffect(() => {
    if (!ended) return;
    held.current?.abort();
    held.current = null;
  }, [ended]);
  useEffect(
    () => () => {
      held.current?.abort();
      held.current = null;
    },
    [source, answer],
  );
  return useCallback(() => {
    held.current ??= new AbortController();
    return held.current.signal;
  }, []);
}

/**
 * The model's state as the line reads it, one object per change: the
 * reading the source last heard of (the newest; a refresh starts
 * another), how many rows where the end was read, and the latest failure.
 */
export function useLine(
  model: RemoteGridModel | RemotePivotModel,
  reading: ReadingState | null,
): LineState {
  const [store] = useState(() => new LineStore());
  store.follow(model);
  const status = useSyncExternalStore(store.subscribe, store.read);
  return useMemo(
    () => ({
      reading: reading?.reading ?? null,
      oldest: reading?.oldest ?? null,
      stop: reading?.stop ?? null,
      total: status.total,
      estimate:
        model.grouped || model.query.pivot ? status.estimate : (reading?.reading.estimate ?? null),
      error: status.error,
    }),
    [reading, status, model],
  );
}

/** A model's status as one object while it says the same, for `useSyncExternalStore`. */
class LineStore {
  #model: RemoteGridModel | RemotePivotModel | null = null;
  #status: Pick<LineState, "total" | "estimate" | "error"> = {
    total: null,
    estimate: null,
    error: null,
  };
  #listeners = new Set<() => void>();
  #stop: (() => void) | null = null;

  follow(model: RemoteGridModel | RemotePivotModel): void {
    if (this.#model === model) return;
    this.#stop?.();
    this.#model = model;
    this.#take();
    if (this.#listeners.size > 0) this.#stop = model.subscribe(this.#changed);
  }

  subscribe = (listener: () => void): (() => void) => {
    this.#listeners.add(listener);
    if (this.#listeners.size === 1 && this.#model !== null) {
      this.#stop = this.#model.subscribe(this.#changed);
      // What changed between the render that followed the model and now: React reads it next.
      this.#take();
    }
    return () => {
      this.#listeners.delete(listener);
      if (this.#listeners.size === 0) {
        this.#stop?.();
        this.#stop = null;
      }
    };
  };

  read = () => this.#status;

  #changed = () => {
    if (this.#take()) for (const listener of this.#listeners) listener();
  };

  /** Reads the model's status; whether it says something new. */
  #take(): boolean {
    const model = this.#model;
    if (model === null) return false;
    // The query's total counts only top-level groups. The model counts their open lists too.
    const { exactRowCount: total, estimatedRowCount: estimate } = model;
    const { error } = model.status;
    const before = this.#status;
    if (before.total === total && before.estimate === estimate && before.error === error)
      return false;
    this.#status = { total, estimate, error };
    return true;
  }
}

const toKey = (sort: ColumnSort): SortKey => ({
  field: sort.column,
  order: sort.direction === "asc" ? "ascending" : "descending",
});

const toColumnSort = (key: SortKey): ColumnSort => ({
  column: key.field,
  direction: key.order === "descending" ? "desc" : "asc",
});

/** What a grouping groups by and totals, without the order a person gave its groups. */
const groupingOf = (group: GridQuery["group"]) =>
  group === undefined ? null : { by: group.by, aggregate: group.aggregate };

/** What a grid is, for what of a view left it takes (`fitted`). */
interface Here {
  /** The page's own order (`orderKey`). */
  over: string;
  /** Whether the grid sorts its rows itself; where the page sorts, its order is the page's. */
  sortsItself: boolean;
  /** The answer's columns, by name. */
  columns: ReadonlySet<string>;
}

/** Sort keys as one text, to compare. */
const keysText = (keys: readonly SortKey[]) =>
  JSON.stringify(keys.map(({ field, order }) => ({ field, order })));

/**
 * What of a view left a grid takes: the sort, where the grid sorts itself
 * over the same order of the page's and has its columns; the groups' order
 * and the groups open, under the same grouping (`grouping`, as JSON).
 */
function fitted(
  view: LeftView,
  here: Here,
  grouping: string | null,
): { sort?: SortKey[]; groupSort?: SortKey[]; open?: readonly GroupKey[] } {
  const sorts =
    here.sortsItself &&
    view.over === here.over &&
    view.sort.every((each) => here.columns.has(each.column));
  const grouped = view.groups !== null && grouping !== null && view.groups.grouping === grouping;
  return {
    ...(sorts ? { sort: view.sort.map(toKey) } : {}),
    ...(grouped && view.groups !== null
      ? { groupSort: [...view.groups.sort], open: view.open }
      : {}),
  };
}

/** A grid's options as a view left it starts them: its sort, and its groups' order. */
function startedAs(
  options: RemoteGridModelOptions,
  view: LeftView,
  here: Here,
): RemoteGridModelOptions {
  const query = options.query ?? {};
  const group = query.group;
  const fit = fitted(view, here, group === undefined ? null : JSON.stringify(groupingOf(group)));
  if (fit.sort === undefined && fit.groupSort === undefined) return options;
  const sort = fit.sort ?? query.sort ?? [];
  return {
    ...options,
    query: {
      ...query,
      ...(sort.length > 0 ? { sort } : {}),
      ...(group !== undefined && fit.groupSort !== undefined
        ? { group: { ...group, sort: fit.groupSort } }
        : {}),
    },
  };
}

/** How a grid looks, as a view is left: over the page's order `over`. */
function lookOf(model: RemoteGridModel, over: string): LeftView {
  const { sort = [], group } = model.query;
  return {
    over,
    sort: sort.map(toColumnSort),
    groups:
      group === undefined
        ? null
        : { grouping: JSON.stringify(groupingOf(group)), sort: [...(group.sort ?? [])] },
    open: group === undefined ? [] : openGroups(model),
  };
}

/** A grid takes a view another left: its sort, its groups' order, and exactly its groups open. */
function takeView(model: RemoteGridModel, view: LeftView, here: Here): void {
  const { sort = [], group } = model.query;
  const fit = fitted(view, here, group === undefined ? null : JSON.stringify(groupingOf(group)));
  let query = model.query;
  if (fit.sort !== undefined && keysText(fit.sort) !== keysText(sort)) {
    query = { ...query, sort: fit.sort };
  }
  if (
    group !== undefined &&
    fit.groupSort !== undefined &&
    keysText(fit.groupSort) !== keysText(group.sort ?? [])
  ) {
    query = { ...query, group: { ...group, sort: fit.groupSort } };
  }
  if (query !== model.query) model.setQuery(query);
  if (fit.open === undefined) return;
  const wanted = new Set(fit.open.map((key) => JSON.stringify(key)));
  for (const key of openGroups(model)) {
    if (!wanted.has(JSON.stringify(key))) model.setExpanded(key, false);
  }
  reopen(model, fit.open);
}

/** The options a remote grid model was made with or last given. */
const madeWith = new WeakMap<object, RemoteGridModelOptions>();

/** Release an abandoned reading, and read a refreshed answer again at the same place. */
export function useReadingModel(
  model: RemoteGridModel | RemotePivotModel,
  source: TableSource,
  result: ResultSet,
) {
  useEffect(() => {
    // React's strict mode unmounts and mounts again at once: keep the model then.
    leaving.delete(model);
    return () => {
      leaving.add(model);
      queueMicrotask(() => {
        if (leaving.delete(model)) model.dispose();
      });
    };
  }, [model]);
  // The page's answer was read again into the same table: its rows are read again, past the cache.
  const shown = useRef({ source, result });
  useLayoutEffect(() => {
    const before = shown.current;
    shown.current = { source, result };
    if (before.source !== source || before.result === result) return;
    source.freshen();
    model.refresh();
  }, [source, result, model]);
}
