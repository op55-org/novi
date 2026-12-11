import { RemoteGrid } from "@herceg/react/grid/remote";
import type { ResultSet, ViewReading } from "@novi/core";
import {
  type GridDrawing,
  hercegTheme,
  type ReadingState,
  remoteCellClick,
  remoteGridModelOptions,
  type TableSource,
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
import { useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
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
import { failedText, outOfDateText, readingLine } from "./readingWords.ts";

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
  error: Error | null;
  failed: number;
}

/** Models a view was unmounted from, let go of in the next microtask unless mounted again. */
const leaving = new Set<object>();

/**
 * A table cut by the row limit, read on in the database: Herceg's remote
 * grid over windows the page asks the server for. The answer that was
 * cut gives its columns, formats, and totals; its rows are read again a
 * window at a time, in the order the headers show, and a row not read
 * yet says it is loading. The line under it says how many rows, since
 * when they are read, and Refresh; a part that failed says why, with
 * Retry; a reading that ended says so, with Refresh. A cell clicked stands
 * for what the same cell of the bounded table does, read from its row as
 * it is when clicked.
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
  const source = useMemo(() => {
    const made = tableSource({
      columns: result.columns,
      textEquality: result.textEquality,
      read: (ask, signal) => latestReads.current.read(ask, signal),
      sorted: pageSort,
      onReading: (state) => setHeard({ source: made, state }),
    });
    return made;
  }, [result, pageSort]);
  const reading = heard?.source === source ? heard.state : null;
  const options = useMemo(
    () =>
      remoteGridModelOptions(drawing, source, {
        sort: sort === undefined ? pageSort : sort.map(toKey),
        blockSize: BLOCK_SIZE,
      }),
    [drawing, source, sort, pageSort],
  );
  // Made once per source, zone, and locale; later options are applied below.
  const model = useMemo(() => {
    const made = createRemoteGridModel(options);
    madeWith.set(made, options);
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

  const line = useLine(model, reading);

  const onSortRequest = (request: GridSortRequest) => {
    // Asked of a grid that has changed since: not about what it shows now.
    if (request.revision !== model.revision) return;
    const onSort = headerSort?.onSort;
    if (onSort !== undefined) {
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

  const refresh = () => {
    source.freshen();
    model.refresh();
  };

  const { box, onPointerDownCapture, place } = useClickPlace();
  const handleCellClick = (event: GridEvents["cellClick"]) => {
    if (onClick === undefined) return;
    const click = remoteCellClick(model, event, result.columns);
    if (click === undefined) return;
    const reported = clickEvent(
      "cell",
      click,
      { result, drawing, takes: takesClick },
      () => place(event.cause),
      event.cause,
    );
    if (reported) onClick(reported);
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
            onCellClick={onClick ? handleCellClick : undefined}
            onRender={onRender}
          />
        </div>
      </div>
      <ReadingFooter
        line={line}
        timeZone={result.timeZone}
        onRefresh={refresh}
        onRetry={() => model.retry()}
      />
    </div>
  );
}

/** The line under the table: where the reading stands, or what went wrong, and its one action. */
function ReadingFooter({
  line,
  timeZone,
  onRefresh,
  onRetry,
}: {
  line: LineState;
  timeZone: string;
  onRefresh: () => void;
  onRetry: () => void;
}) {
  const expired = line.error instanceof GridSourceError && line.error.code === "snapshot-expired";
  if (expired) {
    return (
      <div className="viz__footer" role="note">
        <span className="viz__notice">{outOfDateText()}</span>
        <LinkButton onClick={onRefresh}>{t("Refresh")}</LinkButton>
      </div>
    );
  }
  if (line.error !== null || line.failed > 0) {
    const reason = line.error === null ? "" : errorMessage(line.error);
    return (
      <div className="viz__footer" role="note">
        <span className="viz__notice" title={reason || undefined}>
          {failedText(reason)}
        </span>
        <LinkButton onClick={onRetry}>{t("Retry")}</LinkButton>
      </div>
    );
  }
  const { rows, when } = readingLine(line.reading, line.total, timeZone);
  const said = [line.stop, rows, when].filter((part): part is string => part !== null);
  return (
    <div className="viz__footer" role="note">
      <span className="viz__notice" title={line.stop ?? undefined}>
        {said.join(" · ")}
      </span>
      {line.reading !== null ? <LinkButton onClick={onRefresh}>{t("Refresh")}</LinkButton> : null}
    </div>
  );
}

/**
 * The model's state as the line reads it, one object per change: the
 * reading the source last heard of (the newest; a refresh starts
 * another), how many rows where the end was read, and failures.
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
      failed: status.failed,
    }),
    [reading, status, model],
  );
}

/** A model's status as one object while it says the same, for `useSyncExternalStore`. */
class LineStore {
  #model: RemoteGridModel | null = null;
  #status: Pick<LineState, "total" | "error" | "failed"> = { total: null, error: null, failed: 0 };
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
    const { total, error, failed } = model.status;
    const before = this.#status;
    if (before.total === total && before.error === error && before.failed === failed) return false;
    this.#status = { total, error, failed };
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
