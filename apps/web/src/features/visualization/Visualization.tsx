import "./visualization.css";
import type { Json, ResultSet } from "@novi/core";
import {
  isNewerThan,
  type Notice,
  type StoredSettings,
  TABLE_VISUALIZATION,
  upgradeSettings,
  type VisualizationDefinition,
  type VisualizationImplementation,
  type VizContext,
} from "@novi/viz";
import {
  memo,
  type ReactNode,
  type RefObject,
  useCallback,
  useContext,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { TOUCH, useMediaQuery } from "../../app/media.ts";
import { locale, t } from "../../i18n/index.ts";
import {
  Button,
  cx,
  EmptyState,
  LinkButton,
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "../../ui/index.ts";
import type {
  HeaderSort,
  TableReading,
  TableReads,
  TakesClick,
  VisualizationClickEvent,
  VisualizationPicture,
  VisualizationRendered,
  VisualizationRun,
} from "./contracts.ts";
import { DrawBoundary } from "./drawing/DrawBoundary.tsx";
import type { DrawOutcome } from "./drawing/index.tsx";
import { Failure } from "./Failure.tsx";
import { VisualizationIcon } from "./icons.tsx";
import { keptView, orderKey, pivotViewShape } from "./keptView.ts";
import { type Loaded, useDrawingModule, useImplementation } from "./loading.ts";
import { useVisualizationRegistry, VizResourcesContext } from "./registry.tsx";
import { VisualizationSkeleton } from "./Skeleton.tsx";
import { useSignedIn } from "./signedIn.tsx";
import { drawnType as drawnTypeOf, visualizationState } from "./state.ts";

export interface VisualizationProps {
  /** The state of the query's run, as the page knows it. The visualization never fetches. */
  run: VisualizationRun;
  /** The stored visualization: a registered id, or "auto" to choose from the result. */
  type: string;
  /** The stored settings: sparse, only what someone changed. */
  settings: StoredSettings;
  /**
   * The version the settings were stored at (`Visualization.version`): 1
   * where left out. Older settings are brought up to what the
   * visualization reads; newer ones are not drawn, and the table view
   * draws without them.
   */
  version?: number | undefined;
  /** Shows the result as its table instead, with the settings' column titles and formats. */
  showTable?: boolean;
  /** The question's name: the drawing's accessible name. */
  label?: string;
  /**
   * A click on a chart's item, a table's or pivot's cell, or a tile, or a
   * brush across a time axis: what it stands for and where. Without it,
   * nothing is clickable and time axes do not brush.
   */
  onClick?: (event: VisualizationClickEvent) => void;
  /**
   * Which clicks `onClick` hears: one standing for values the page offers
   * nothing for is not reported, and shows no pointer. Every click standing
   * for values is heard when absent.
   */
  takesClick?: TakesClick | undefined;
  /** Runs the query again, offered where the run failed. */
  onRetry?: () => void;
  /**
   * Stores another visualization, offered where the one chosen does not fit
   * the result. Without it the way out changes only what this view shows.
   */
  onTypeChange?: (type: string) => void;
  /** Downloads every row, offered where the result was cut short. */
  onDownload?: () => void;
  /**
   * Opens the settings, offered where a column the visualization was saved
   * with is gone, to choose again. Without it the state only says which.
   */
  onEditSettings?: () => void;
  /**
   * How a table's headers sort: the order shown, and whether a click asks
   * the page (see `HeaderSort`). Without it a table sorts what it shows.
   * Give one object per change.
   */
  headerSort?: HeaderSort | undefined;
  /**
   * Windows of the answer shown, where the page can ask for them. A
   * drawing that reads on declares which cuts allow its own order. A
   * drawing with no order can start a reading when a header sorts it.
   */
  reads?: TableReads | undefined;
  /**
   * Hears when a drawing begins or ends a reading. Its
   * own line then says how many rows and since when, and the page's line
   * about the answer that was cut gives way to it.
   */
  onReading?: ((reading: boolean) => void) | undefined;
  /** What a result without rows says, where the page knows why it has none: "No rows match" otherwise. */
  emptyTitle?: string | undefined;
  /** What the "No rows match" state says under its title: the filters that caused it. */
  emptyDescription?: ReactNode;
  /** What brings rows back, offered under it. */
  emptyAction?: ReactNode;
  /** The drawing is on screen: each frame Herceg draws, and each tile drawn. */
  onRender?: (rendered: VisualizationRendered) => void;
  /**
   * The drawing on screen as a picture to save, each time it changes, or
   * null while what is shown is not one (a table, a state, a drawing being
   * made): the page offers it beside the rows. The picture is named by
   * `label`.
   */
  onPicture?: (picture: VisualizationPicture | null) => void;
  className?: string;
}

/**
 * A result, drawn. Resolves the stored settings against the result with
 * the registry, loads the visualization's implementation and the drawing
 * code when first needed, and draws a chart, a table, a pivot table, or a
 * tile filling its container at any size. Every state of docs/design.md
 * ("States") is its own: loading, failed, no rows, cut short, rows not
 * shown (what the drawing leaves out of the result, and why), and a
 * visualization that does not fit the result.
 *
 * Results stay out of React state: the Herceg table is made once per run
 * and shared, and a change of layout around this component (same props)
 * does not draw again.
 */
export const Visualization = memo(function Visualization(props: VisualizationProps) {
  const registry = useVisualizationRegistry();
  const { run, type, settings, version, showTable, className } = props;
  const result = run.status === "failed" ? undefined : run.result;
  // What a failure is of: with another answer, type, or settings it is tried again.
  const asked = useMemo(
    () => ({}),
    [registry, run.status, result, type, settings, version, showTable],
  );
  return (
    <DrawBoundary
      guarding={asked}
      frame={(failure) => (
        <div className={cx("viz", className)}>
          <div className="viz__body">{failure}</div>
        </div>
      )}
    >
      {() => <Chosen {...props} />}
    </DrawBoundary>
  );
});

/** The visualization inside its guard: a definition is code that can throw as it is asked whether it fits. */
function Chosen({
  run,
  type,
  settings,
  version,
  showTable = false,
  label,
  onClick,
  takesClick,
  onRetry,
  onTypeChange,
  onDownload,
  onEditSettings,
  headerSort,
  reads,
  onReading,
  emptyTitle,
  emptyDescription,
  emptyAction,
  onRender,
  onPicture,
  className,
}: VisualizationProps) {
  const registry = useVisualizationRegistry();
  const signedIn = useSignedIn();
  const noticeId = useId();
  const resources = useContext(VizResourcesContext);
  const address = resources.baseMap?.tiles;
  // A load failure belongs to one address for this view, even across
  // refreshes and trips through another theme.
  const [failedMaps, setFailedMaps] = useState<readonly string[]>([]);
  const [noRoom, setNoRoom] = useState(false);
  // Shown from the misfit state when the page gives no way to store a type: this view only.
  const [shown, setShown] = useState<{ instead: string; type: string } | null>(null);
  const chosen = shown !== null && shown.instead === type ? shown.type : type;
  // The run's parts, so a page passing a new object for the same run draws nothing again.
  const runResult = run.status === "failed" ? undefined : run.result;
  const runError = run.status === "failed" ? run.error : undefined;
  const status = run.status;
  // The run is read by its parts: a page may make a new run object with the same parts.
  const state = useMemo(
    () => visualizationState({ run, type: chosen, registry, showTable }),
    [status, runResult, runError, chosen, registry, showTable],
  );

  const body = useRef<HTMLDivElement>(null);
  const size = useBoxSize(body);
  // The notice itself shrinks the body. Retry only when the outside box
  // changes, or the notice and the map can keep replacing one another.
  useLayoutEffect(() => {
    const box = body.current?.parentElement;
    if (!box || !noRoom || typeof ResizeObserver === "undefined") return;
    const { clientWidth, clientHeight } = box;
    const observer = new ResizeObserver(() => {
      if (clientWidth !== box.clientWidth || clientHeight !== box.clientHeight) setNoRoom(false);
    });
    observer.observe(box);
    return () => observer.disconnect();
  }, [noRoom]);
  const baseMapFailure =
    resources.baseMapBlocked || (address && failedMaps.includes(address))
      ? "load"
      : noRoom
        ? "layout"
        : undefined;
  const mapFailed = (reason: "load" | "layout") => {
    if (reason === "layout") setNoRoom(true);
    else if (address)
      setFailedMaps((previous) => (previous.includes(address) ? previous : [...previous, address]));
  };
  const module = useDrawingModule();
  // Loaded as soon as the type is known, while the query may still run.
  const wanted =
    state.kind === "draw" || state.kind === "loading" || state.kind === "waiting"
      ? state.type
      : null;
  const implementation = useImplementation(registry, wanted);
  // The visualization the settings were stored for (the stored type, or what "auto" draws),
  // which says how to read them.
  const ownType =
    runResult !== undefined && runResult.rowCount > 0
      ? drawnTypeOf(registry, type, runResult)
      : type === "auto"
        ? null
        : type;
  const own = useImplementation(registry, ownType);
  const read = useMemo(
    () => readStored(own, ownType, settings, version),
    [own, ownType, settings, version],
  );
  // Settings from a newer version are not drawn: the state says so, and the table draws without them.
  const newer = read !== null && "newer" in read && read.newer && !showTable && chosen === type;
  const drawnSettings = useMemo(
    () =>
      read === null || "error" in read
        ? EMPTY
        : showTable
          ? tableSettings(read.settings)
          : read.settings,
    [showTable, read],
  );

  const result =
    state.kind === "loading" || state.kind === "waiting" || state.kind === "error"
      ? null
      : state.result;
  const timeZone = result?.timeZone;
  const touch = useMediaQuery(TOUCH);
  const outcome = useMemo((): DrawOutcome | null => {
    if (state.kind !== "draw" || module.status !== "ready" || implementation.status !== "ready") {
      return null;
    }
    if (read === null || newer) return null;
    if ("error" in read) return { status: "failed", error: read.error };
    if (size === null || timeZone === undefined) return null;
    const context: VizContext = {
      ...resources,
      baseMapFailure,
      timeZone,
      locale: locale(),
      width: size.width,
      height: size.height,
      touch,
      mode: "interactive",
      theme: "auto",
      // The words a drawing writes itself ("(empty)", "Other", rows left
      // out) are the app's to translate.
      translate: t,
    };
    return module.value.draw(
      implementation.value,
      state.type,
      state.result,
      drawnSettings,
      context,
      state.stats,
    );
  }, [
    state,
    module,
    implementation,
    drawnSettings,
    size,
    touch,
    timeZone,
    read,
    newer,
    resources,
    baseMapFailure,
  ]);

  // A drawing can order its own groups even if the answer had no order.
  // The sort chosen so is the table's view, which the page keeps (`TableReads.view`), or else
  // this drawing does.
  const [ownView] = useState(keptView);
  const kept = reads?.view ?? ownView;
  const keptVersion = useSyncExternalStore(kept.subscribe, kept.version);
  const pageOrder = orderKey(headerSort?.sorted ?? []);
  // What would read on, which can be another drawing than the one of the answer's own rows.
  const drawn =
    outcome?.status === "drawn" ? (outcome.drawn.readingDrawing ?? outcome.drawn.drawing) : null;
  const cutDrawing =
    reads !== undefined &&
    state.kind === "draw" &&
    drawn !== null &&
    "reading" in drawn &&
    drawn.reading &&
    drawn.truncated
      ? drawn.reading
      : null;
  const cutResult = cutDrawing && state.kind === "draw" ? state.result : null;
  const bounded =
    cutDrawing?.allowed === true && reads && drawn?.kind === "pivot" && cutResult
      ? kept.bounded(JSON.stringify([reads.key, pivotViewShape(drawn)]), cutResult.runId)
      : null;
  const readsOn = bounded
    ? {
        code: bounded.why,
        message:
          bounded.why === "too-large"
            ? bounded.message
            : t("The other rows could not be read this time."),
      }
    : cutDrawing?.allowed;
  // As the view was last kept or chosen, over the page's order, of columns the answer has.
  const sortedFirst = useMemo(() => {
    const view = cutDrawing === null ? null : kept.current();
    if (cutDrawing === null || view === null || view.over !== pageOrder) return undefined;
    if (view.sort.length === 0) return undefined;
    const names = new Set(cutResult?.columns.map((column) => column.name));
    return view.sort.every((each) => names.has(each.column)) ? view.sort : undefined;
  }, [cutDrawing, cutResult, kept, keptVersion, pageOrder]);
  const reading = useMemo((): TableReading | undefined => {
    if (cutDrawing === null || reads === undefined) return undefined;
    if (readsOn === true) return { reads: reads.view ? reads : { ...reads, view: kept } };
    if (sortedFirst !== undefined && readsOn?.code === NO_ORDER)
      return { reads, sort: sortedFirst };
    return undefined;
  }, [cutDrawing, reads, readsOn, sortedFirst, kept]);
  // Rows in no particular order, under headers that are the table's own: a header sorts them
  // in the database, which is when the table reads on.
  const drawnHeaderSort = useMemo((): HeaderSort | undefined => {
    if (
      cutDrawing === null ||
      reads === undefined ||
      reading !== undefined ||
      readsOn === undefined ||
      readsOn === true ||
      readsOn.code !== NO_ORDER ||
      headerSort?.onSort !== undefined
    ) {
      return headerSort;
    }
    return {
      sorted: headerSort?.sorted ?? [],
      onSort: (sort) => kept.choose(pageOrder, sort),
    };
  }, [cutDrawing, reads, reading, readsOn, headerSort, kept, pageOrder]);
  const isReading = reading !== undefined;
  const latestOnReading = useRef(onReading);
  latestOnReading.current = onReading;
  useEffect(() => {
    latestOnReading.current?.(isReading);
  }, [isReading]);

  const drawnKind =
    outcome?.status === "drawn" ? (isReading ? drawn : outcome.drawn.drawing)?.kind : undefined;
  const drawnType = state.kind === "draw" ? state.type : undefined;
  const latestOnRender = useRef(onRender);
  latestOnRender.current = onRender;
  // Width, fonts and legend visibility can change what fits after layout.
  const [omissions, setOmissions] = useState<{
    result: typeof result;
    settings: typeof drawnSettings;
    notices: Notice[];
  }>();
  const rendered = useCallback(
    (reported?: Notice[]) => {
      if (reported)
        setOmissions((before) => {
          if (!reported.length) return undefined;
          if (
            before?.result === result &&
            before.settings === drawnSettings &&
            before.notices.length === reported.length &&
            before.notices.every((notice, i) => notice.text === reported[i]?.text)
          )
            return before;
          return { result, settings: drawnSettings, notices: reported };
        });
      if (drawnKind !== undefined && drawnType !== undefined) {
        latestOnRender.current?.({ type: drawnType, kind: drawnKind });
      }
    },
    [drawnKind, drawnType, result, drawnSettings],
  );

  // The drawing on screen as a picture: made again only when what is drawn changes, not its size.
  const pictured =
    outcome?.status === "drawn" &&
    module.status === "ready" &&
    module.value.drawsAsPicture(outcome.drawn.drawing);
  const pictureNote =
    outcome?.status === "drawn" && outcome.drawn.drawing.kind === "chart"
      ? outcome.drawn.drawing.pictureNote
      : undefined;
  const picture = useMemo((): VisualizationPicture | null => {
    if (!pictured || state.kind !== "draw") return null;
    if (module.status !== "ready" || implementation.status !== "ready") return null;
    const drawing = {
      implementation: implementation.value,
      type: state.type,
      result: state.result,
      settings: drawnSettings,
      stats: state.stats,
      name: label ?? "",
    };
    const { savePicture } = module.value;
    return { note: pictureNote, save: (format) => savePicture(drawing, format) };
  }, [pictured, pictureNote, state, module, implementation, drawnSettings, label]);
  const latestOnPicture = useRef(onPicture);
  latestOnPicture.current = onPicture;
  useEffect(() => {
    latestOnPicture.current?.(picture);
  }, [picture]);
  useEffect(
    () => () => {
      latestOnPicture.current?.(null);
    },
    [],
  );

  // Too small a box for a failure's full state: its title and Retry on a line, why on demand.
  const small = size !== null && (size.height < SMALL.height || size.width < SMALL.width);
  const errorSize = small ? "small" : "compact";

  const skeletonOf = (drawn: string | null) =>
    (drawn === null ? undefined : registry.get(drawn)?.skeleton) ?? "bars";

  const showInstead = (next: string) => {
    if (onTypeChange) onTypeChange(next);
    else setShown({ instead: type, type: next });
  };

  let content: ReactNode;
  let notices: readonly Notice[] = [];
  switch (state.kind) {
    case "waiting":
    case "loading":
      // One skeleton for both, so a card asked for at last does not draw it again.
      content = (
        <VisualizationSkeleton shape={skeletonOf(state.type)} busy={state.kind === "loading"} />
      );
      break;
    case "error":
      content = (
        <Failure
          size={errorSize}
          title={small ? t("Could not run") : t("This question could not run")}
          advice={t("Try refreshing the page.")}
          error={state.error}
          ownMessage
          onRetry={onRetry}
        />
      );
      break;
    case "empty":
      content = (
        <div className="viz-state">
          <EmptyState
            size="compact"
            title={emptyTitle ?? t("No rows match")}
            description={emptyDescription}
            action={emptyAction}
          />
        </div>
      );
      break;
    case "misfit":
      content = (
        <Misfit
          name={state.name}
          reason={state.reason}
          alternative={state.alternative}
          stored={onTypeChange !== undefined}
          onChoose={showInstead}
        />
      );
      break;
    case "draw": {
      const failed =
        module.status === "failed"
          ? module
          : implementation.status === "failed"
            ? implementation
            : null;
      if (failed !== null) {
        content = (
          <Failure
            size={errorSize}
            title={small ? t("Could not load") : t("Novi could not load this visualization")}
            advice={t("Try loading the chart again.")}
            error={failed.error}
            onRetry={failed.retry}
          />
        );
      } else if (newer) {
        content = (
          <div className="viz-state">
            <EmptyState
              size="compact"
              title={t("This chart was made by a newer version of Novi")}
              description={t("Update Novi to draw it.")}
              action={
                <Button onClick={() => setShown({ instead: type, type: TABLE_VISUALIZATION })}>
                  {t("Show as table")}
                </Button>
              }
            />
          </div>
        );
      } else if (outcome === null) {
        content = <VisualizationSkeleton shape={skeletonOf(state.type)} />;
      } else if (outcome.status === "stale") {
        content = (
          <div className="viz-state">
            <EmptyState
              size="compact"
              title={
                signedIn ? outcome.reason : t("This chart cannot be drawn from the latest results")
              }
              action={
                onEditSettings ? (
                  <Button onClick={onEditSettings}>{t("Choose again")}</Button>
                ) : null
              }
            />
          </div>
        );
      } else if (outcome.status === "unsupported") {
        const definition = registry.get(state.type);
        content = (
          <Misfit
            name={definition?.name ?? state.type}
            reason={outcome.reason}
            alternative={null}
            stored={onTypeChange !== undefined}
            onChoose={showInstead}
          />
        );
      } else if (outcome.status === "failed") {
        content = (
          <Failure
            size={errorSize}
            title={small ? t("Could not draw") : t("Novi could not draw this visualization")}
            advice={t("Try refreshing the page.")}
            error={outcome.error}
          />
        );
      } else if (module.status === "ready") {
        const { DrawingView } = module.value;
        notices =
          reading && outcome.drawn.readingNotices
            ? outcome.drawn.readingNotices
            : readingNotices(outcome.drawn.notices, readsOn);
        if (
          drawnKind === "chart" &&
          omissions?.result === result &&
          omissions.settings === drawnSettings
        ) {
          notices = [...notices, ...omissions.notices];
        }
        content = (
          <DrawingView
            describedBy={notices.length > 0 ? noticeId : undefined}
            drawn={outcome.drawn}
            notices={notices}
            result={state.result}
            label={label}
            size={size ?? { width: 0, height: 0 }}
            onClick={onClick}
            takesClick={takesClick}
            headerSort={drawnHeaderSort}
            reading={reading}
            onRender={rendered}
            onBaseMapFailure={mapFailed}
          />
        );
      }
      break;
    }
  }

  const busy =
    state.kind !== "loading" && state.kind !== "waiting" && state.kind !== "error" && state.busy;
  return (
    <div
      className={cx("viz", className)}
      data-state={state.kind}
      data-busy={busy ? "" : undefined}
      aria-busy={busy || state.kind === "loading" || undefined}
    >
      <div className="viz__body" ref={body}>
        {content}
      </div>
      <Notices id={noticeId} notices={notices} onDownload={onDownload} />
    </div>
  );
}

const EMPTY: StoredSettings = {};

/** The server's code for rows that came in no particular order: sorting them reads on. */
const NO_ORDER = "no-order";

/**
 * A drawing that cannot read on says why after saying it is cut short.
 */
function readingNotices(
  notices: readonly Notice[],
  readsOn: ResultSet["readsOn"],
): readonly Notice[] {
  if (readsOn === undefined || readsOn === true) return notices;
  return notices.map((notice) =>
    notice.kind === "truncated" ? { ...notice, text: `${notice.text} ${readsOn.message}` } : notice,
  );
}

/**
 * The stored settings as the visualization they were stored for reads
 * them: brought up from an older version through its steps, or, from a
 * newer version, none (`newer`); the stored ones as they are where that
 * visualization is not known (its state says so). Null while it loads.
 */
function readStored(
  own: Loaded<VisualizationImplementation>,
  ownType: string | null,
  settings: StoredSettings,
  version: number | undefined,
): { settings: StoredSettings; newer: boolean } | { error: unknown } | null {
  if (own.status === "loading") return ownType === null ? { settings, newer: false } : null;
  if (own.status === "failed") return { settings, newer: false };
  if (isNewerThan(own.value, version)) return { settings: EMPTY, newer: true };
  try {
    return { settings: upgradeSettings(own.value, settings, version), newer: false };
  } catch (error) {
    return { error };
  }
}

/** Below this size, in CSS pixels, a failure shows its small form. */
const SMALL = { width: 240, height: 150 };

/** The settings a table view of any visualization keeps: its columns' titles and formats. */
function tableSettings(settings: StoredSettings): StoredSettings {
  const columns: Json | undefined = settings.columns;
  return columns === undefined ? {} : { columns };
}

/**
 * What the drawing says of itself (`Drawn.notices`), in its words: rows
 * cut short ("Showing the first 2,000 rows.", with a way to download them
 * all where the page has one), rows not drawn and rows drawn otherwise
 * ("3 rows have no Created at and are not shown."), then the stored
 * settings it could not draw as they were set, several of the wrong kind
 * as one line that opens to each. A chart never leaves part of an answer
 * out, or draws otherwise than it was set, without saying so: here, in its
 * description, and in its exports, from the one list.
 *
 * Beside the drawing it is one line, so a small card keeps its room: the
 * first notice, by what changes the reading most, and a button that opens
 * them all with their actions: a count where there are more, "More" where
 * the one notice is cut short or opens to several, so that nothing is left
 * to a pointer's hover to read. The first's action stands in the line only
 * where the line opens nothing, so the button is never pushed out. Every
 * drawing but a chart is described by all of them (`id`); a chart's own
 * description says them.
 */
function Notices({
  id,
  notices,
  onDownload,
}: {
  id: string;
  notices: readonly Notice[];
  onDownload: (() => void) | undefined;
}) {
  const actionOf = (notice: Notice) =>
    notice.kind === "truncated" && onDownload ? (
      <LinkButton onClick={onDownload}>{t("Download all rows")}</LinkButton>
    ) : undefined;
  const [first, ...rest] = notices;
  const footer = useRef<HTMLDivElement>(null);
  const line = useRef<HTMLSpanElement>(null);
  const cut = useCutShort(line, footer, first?.text ?? "");
  if (first === undefined) return null;
  const described = notices.flatMap((notice) => [
    notice.text,
    ...(notice.each ?? []).map((each) => each.text),
  ]);
  const opens = rest.length > 0 || cut || first.each !== undefined;
  return (
    <>
      <div className="viz__footer" role="note" ref={footer}>
        <span className="viz__notice" ref={line}>
          {first.text}
        </span>
        {opens ? null : actionOf(first)}
        {opens ? (
          <Popover>
            <PopoverTrigger asChild>
              <LinkButton className="viz__more">
                {rest.length > 0 ? t("{count} more", { count: rest.length }) : t("More")}
              </LinkButton>
            </PopoverTrigger>
            <PopoverContent aria-label={t("What the drawing does not show")}>
              <ul className="viz__notices">
                {notices.map((notice, index) => (
                  <li key={`${notice.kind}-${index}`}>
                    {notice.text}
                    {actionOf(notice)}
                    {notice.each ? (
                      <ul>
                        {notice.each.map((each, at) => (
                          <li key={`${index}-${at}`}>{each.text}</li>
                        ))}
                      </ul>
                    ) : null}
                  </li>
                ))}
              </ul>
            </PopoverContent>
          </Popover>
        ) : null}
      </div>
      {described.length > 0 ? (
        <span id={id} hidden>
          {described.join(" ")}
        </span>
      ) : null}
    </>
  );
}

/**
 * A visualization that cannot draw this result: why, in its definition's
 * words, for whoever is signed in and can change it, and one click to one
 * that can.
 */
function Misfit({
  name,
  reason,
  alternative,
  stored,
  onChoose,
}: {
  name: string;
  reason: string;
  alternative: Pick<VisualizationDefinition, "id" | "name" | "icon"> | null;
  /** Whether choosing stores the visualization (the page can), or only shows it here. */
  stored: boolean;
  onChoose: (type: string) => void;
}) {
  const signedIn = useSignedIn();
  return (
    <div className="viz-state">
      <EmptyState
        size="compact"
        title={t("{name} does not fit these results", { name: t(name) })}
        description={signedIn ? t(reason) : undefined}
        action={
          alternative ? (
            <Button
              icon={<VisualizationIcon icon={alternative.icon} />}
              onClick={() => onChoose(alternative.id)}
            >
              {stored
                ? t("Use {name}", { name: t(alternative.name) })
                : t("Show as {name}", { name: t(alternative.name) })}
            </Button>
          ) : null
        }
      />
    </div>
  );
}

/**
 * Whether a line cuts `words` short in `text`, read before the paint. Once
 * cut it stays so until the words change or `box`, the line's own box,
 * changes width: what stands in the line beside the words depends on the
 * answer, so an answer taken again at every draw would go back and forth.
 */
function useCutShort(
  text: RefObject<HTMLElement | null>,
  box: RefObject<HTMLElement | null>,
  words: string,
): boolean {
  const [cut, setCut] = useState(false);
  const [width, setWidth] = useState(0);
  // New words or a new width: the line starts over as one that cuts nothing.
  useLayoutEffect(() => setCut(false), [words, width]);
  useLayoutEffect(() => {
    const element = text.current;
    if (element !== null && element.scrollWidth > element.clientWidth) setCut(true);
  });
  useLayoutEffect(() => {
    const element = box.current;
    if (element === null || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => setWidth(element.clientWidth));
    observer.observe(element);
    return () => observer.disconnect();
  }, [box]);
  return cut;
}

/**
 * The size of a box in CSS pixels, read before the first paint and
 * followed as it changes; null until known (a box not in the page).
 */
function useBoxSize(ref: RefObject<HTMLElement | null>): { width: number; height: number } | null {
  const [size, setSize] = useState<{ width: number; height: number } | null>(null);
  useLayoutEffect(() => {
    const element = ref.current;
    if (element === null) return;
    const read = (width: number, height: number) => {
      const next = { width: Math.round(width), height: Math.round(height) };
      if (next.width <= 0 || next.height <= 0) return;
      setSize((current) =>
        current !== null && current.width === next.width && current.height === next.height
          ? current
          : next,
      );
    };
    const rect = element.getBoundingClientRect();
    read(rect.width, rect.height);
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver((entries) => {
      const box = entries[0]?.contentRect;
      if (box) read(box.width, box.height);
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, [ref]);
  return size;
}
