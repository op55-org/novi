import { RemoteGrid } from "@herceg/react/grid/remote";
import type { ResultSet, ViewReading } from "@novi/core";
import {
  type GridDrawing,
  hercegTheme,
  type ReadingState,
  remoteCellClick,
  remoteGridModelOptions,
  type TableSource,
  tableSchema,
  tableSource,
} from "@novi/viz";
import type { SortKey } from "herceg";
import type { GridEvents, GridSortRequest } from "herceg/grid";
import {
  createRemoteGridModel,
  type GridQuery,
  GridSourceError,
  type RemoteGridModel,
  type RemoteGridModelOptions,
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
import { errorMessage, LinkButton } from "../../../ui/index.ts";
import type {
  ColumnSort,
  HeaderSort,
  TableReads,
  TakesClick,
  VisualizationClickEvent,
} from "../contracts.ts";
import { clickEvent } from "./clicks.ts";
import { useClickPlace } from "./GridView.tsx";
import { useOpenGroups } from "./groups.ts";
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
  stop: string | null;
  total: number | null;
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
 * that failed and why, with Retry; a reading that ended, with Refresh; a
 * window too far, and how to get there. A cell clicked stands for what
 * the same cell of the bounded table does, read from its row as it is
 * when clicked, with its digits where its double is not them. The rows of
 * a reading that ended are out of date: they take no clicks, and the menu
 * a click opened closes (`VisualizationClickEvent.ends`).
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
  const sortedKey = JSON.stringify(headerSort?.sorted ?? []);
  const pageSort = useMemo(() => (JSON.parse(sortedKey) as ColumnSort[]).map(toKey), [sortedKey]);
  // The page gives one `reads` per table (this view is keyed by it); the latest asks.
  const latestReads = useRef(reads);
  latestReads.current = reads;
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
      read: (ask, signal) => latestReads.current.read(ask, signal),
      sorted: pageSort,
      grouped: groupedRef.current,
      onReading: (state) => setHeard({ source: made, state }),
      restart: () => latestReads.current.refresh(),
      fresh: !result.fromCache,
    });
    return made;
  }, [shape, pageSort, schema]);
  const reading = heard?.source === source ? heard.state : null;
  const options = useMemo(
    () =>
      remoteGridModelOptions(drawing, source, {
        sort: sort === undefined ? pageSort : sort.map(toKey),
        blockSize: BLOCK_SIZE,
      }),
    [drawing, source, sort, pageSort],
  );
  // Made once per source, zone, and locale; later options and words are applied below.
  const model = useMemo(() => {
    const made = createRemoteGridModel({
      ...options,
      messages: gridMessages({ estimate: source.estimate }),
    });
    madeWith.set(made, options);
    failureSaid.set(made, "");
    return made;
  }, [source, timeZone, locale]);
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
    model.setColumns(options.columns);
    model.update({
      fields: options.fields,
      totals: options.totals ?? null,
      totalsLabel: options.totalsLabel,
    });
  }, [model, options]);

  useOpenGroups(model);
  const { box, onPointerDownCapture, place } = useClickPlace();
  useHeadingFocus(model, box);

  // The page's answer was read again into the same table: its rows are read again, past the cache.
  const shown = useRef({ source, result });
  useLayoutEffect(() => {
    const before = shown.current;
    shown.current = { source, result };
    if (before.source !== source || before.result === result) return;
    source.freshen();
    model.refresh();
  }, [source, result, model]);

  const line = useLine(model, reading);
  const ended = readingEnded(line.error);
  const clicksEnd = useClicksEnd(source, result, ended);
  // The notice says the latest failure's sentence, which Herceg's words for it do not take.
  const failure = line.error === null ? "" : errorMessage(line.error);
  useLayoutEffect(() => {
    if (failureSaid.get(model) === failure) return;
    failureSaid.set(model, failure);
    model.update({ messages: gridMessages({ failure, estimate: source.estimate }) });
  }, [model, failure, source]);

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
    const click = remoteCellClick(model, event, result.columns, source.exact);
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
      <ReadingFooter line={line} timeZone={result.timeZone} onRefresh={refresh} />
    </div>
  );
}

/**
 * The line under the table: where the reading stands, and Refresh, except
 * while the grid's notice offers it for a reading that ended.
 */
function ReadingFooter({
  line,
  timeZone,
  onRefresh,
}: {
  line: LineState;
  timeZone: string;
  onRefresh: () => void;
}) {
  const expired = readingEnded(line.error);
  const { rows, when } = readingLine(line.reading, line.total, timeZone);
  const said = [line.stop, rows, when].filter((part): part is string => part !== null);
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

/** Whether a failure is the reading's end: Herceg's expired snapshot, which Refresh mends. */
function readingEnded(error: Error | null): boolean {
  return error instanceof GridSourceError && error.code === "snapshot-expired";
}

/**
 * The signal a click on a source's rows carries (`VisualizationClickEvent.ends`):
 * aborted when the reading ends, and when the view takes another source or
 * answer, or goes. A click after that carries a new one.
 */
function useClicksEnd(source: TableSource, answer: ResultSet, ended: boolean): () => AbortSignal {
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
function useLine(model: RemoteGridModel, reading: ReadingState | null): LineState {
  const [store] = useState(() => new LineStore());
  store.follow(model);
  const status = useSyncExternalStore(store.subscribe, store.read);
  return useMemo(
    () => ({
      reading: reading?.reading ?? null,
      stop: reading?.stop ?? null,
      total: model.grouped ? null : status.total,
      error: status.error,
    }),
    [reading, status, model],
  );
}

/** A model's status as one object while it says the same, for `useSyncExternalStore`. */
class LineStore {
  #model: RemoteGridModel | null = null;
  #status: Pick<LineState, "total" | "error"> = { total: null, error: null };
  #listeners = new Set<() => void>();
  #stop: (() => void) | null = null;

  follow(model: RemoteGridModel): void {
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
    const { total, error } = model.status;
    const before = this.#status;
    if (before.total === total && before.error === error) return false;
    this.#status = { total, error };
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

/** The options a remote grid model was made with or last given. */
const madeWith = new WeakMap<object, RemoteGridModelOptions>();

/** The failure's sentence a remote grid model's words were last given (`gridMessages`). */
const failureSaid = new WeakMap<object, string>();
