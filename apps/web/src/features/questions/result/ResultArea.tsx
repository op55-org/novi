import type {
  ClickedValue,
  DownloadFormat,
  Query,
  ResultSet,
  Visualization as StoredVisualization,
  StructuredQuery,
} from "@novi/core";
import { isNoviError } from "@novi/core";
import {
  canDrill,
  type Drill,
  drills,
  type EditResult,
  onlyPeriod,
  removePart,
  resultSort,
  sentence,
  sortByColumns,
} from "@novi/query";
import type { StoredSettings } from "@novi/viz";
import { ChartColumnBig, Download, RotateCw, SlidersHorizontal, Table2, X } from "lucide-react";
import { type ReactNode, useCallback, useMemo, useRef, useState } from "react";
import { dataAsOf, formatRelative, someRowsText } from "../../../i18n/format.ts";
import { t } from "../../../i18n/index.ts";
import {
  Button,
  EmptyState,
  errorMessage,
  IconButton,
  LinkButton,
  Menu,
  NoAccess,
  SegmentedControl,
  useToast,
} from "../../../ui/index.ts";
import { DrillMenu, type MenuReturn, menuReturn } from "../../drills/index.ts";
import {
  DownloadNotices,
  type DownloadSort,
  type Downloads,
  downloadSortOf,
  formatDuration,
  queryTarget,
  RunStatus,
  tableReads,
  useDownloadLimitLabel,
} from "../../runs/index.ts";
import {
  type ColumnSort,
  type HeaderSort,
  keptView,
  pictureEntries,
  storedVisualization,
  type TableReads,
  Visualization,
  type VisualizationClickEvent,
  VisualizationPicker,
  VisualizationPickerButton,
  type VisualizationPicture,
  VisualizationSettings,
} from "../../visualization/index.ts";
import type { QuestionMetadata } from "../metadata.ts";
import { answersRequest, type QuestionRunner, type RunRequest, type RunSnapshot } from "../runs.ts";

/** What the library needs of the answer clicked: the zone its times were cut in, and its columns. */
const drillOptions = (result: ResultSet | null, { functions }: QuestionMetadata) => ({
  functions,
  timeZone: result?.timeZone,
  answer: result?.columns,
});

/** The place the page's downloads are started from, and what is said of them shows. */
export const ANSWER = "answer";

export interface ResultAreaProps {
  snapshot: RunSnapshot;
  runner: QuestionRunner;
  /** What the page asks now; an answer to anything else is out of date. */
  request: RunRequest | null;
  query: Query;
  /**
   * What the query library knows of a built question's data, for its
   * drills, header sorts, and the filters that left every row out. A
   * question written in SQL has none: its answer offers nothing that needs
   * to know which field a column came from.
   */
  metadata?: QuestionMetadata | undefined;
  /**
   * The table first, until a visualization is chosen: an answer to SQL,
   * whose columns are what the query wrote.
   */
  tableFirst?: boolean | undefined;
  /** The stored visualization. */
  visualization: StoredVisualization;
  /** Stores a visualization; absent when the person may not change it. `merge` joins a run of settings changes into one step. */
  onVisualizationChange?:
    | ((visualization: StoredVisualization, merge?: string) => void)
    | undefined;
  /** The question's name: the drawing's accessible name. */
  label: string;
  /**
   * Applies an edit to the question: removing a filter from "No rows
   * match", sorting a result cut short from its table. Absent when the
   * person may not build on the data, and then clicks open nothing.
   */
  onEdit?: ((edit: (query: StructuredQuery) => EditResult) => void) | undefined;
  /** Opens the question a drill leads to. */
  onDrill?: ((query: StructuredQuery) => void) | undefined;
  /**
   * Downloads every row, as a dashboard's card does, in the order the
   * table on screen reads on in where a person sorted it (`sort`); absent
   * when the question cannot run.
   */
  onDownload?: ((format: DownloadFormat, sort?: DownloadSort) => void) | undefined;
  /** The page's downloads: what is said of the answer's (`ANSWER`) shows under it. */
  downloads: Downloads;
  /** Shown instead of the answer: why the question cannot run yet. */
  notice?: ReactNode;
}

interface MenuState {
  drills: Drill[];
  anchor: VisualizationClickEvent["anchor"];
  returnTo: MenuReturn | null;
}

/**
 * The answer: the result drawn as the visualization that fits (or the one
 * chosen), a picker beside it, settings in a panel, a switch to its table,
 * what the run came to under it, and a menu where a click lands. A run
 * under way says what it waits on, for how long, and can be cancelled.
 */
export function ResultArea({
  snapshot,
  runner,
  request,
  query,
  metadata,
  visualization,
  onVisualizationChange,
  label,
  onEdit,
  onDrill,
  onDownload,
  downloads,
  notice,
  tableFirst = false,
}: ResultAreaProps) {
  const limitLabel = useDownloadLimitLabel();
  const [chosenView, setView] = useState<"chart" | "table" | null>(null);
  const view = chosenView ?? (tableFirst && visualization.type === "auto" ? "table" : "chart");
  const [panel, setPanel] = useState<"picker" | "settings" | null>(null);
  const [menu, setMenu] = useState<MenuState | null>(null);
  // The drawing on screen as a picture, while it can be one.
  const [picture, setPicture] = useState<VisualizationPicture | null>(null);
  const toast = useToast();
  const result = snapshot.result;
  // How a person left the answer's table as it reads on: its sort, its groups. Kept through a run
  // again, and followed by its download.
  const [tableView] = useState(keptView);

  // Callbacks read the latest values through refs, so the visualization keeps its props and does not draw again.
  const latest = useRef({
    query,
    metadata,
    onEdit,
    onDrill,
    onDownload,
    onVisualizationChange,
    visualization,
    result,
  });
  latest.current = {
    query,
    metadata,
    onEdit,
    onDrill,
    onDownload,
    onVisualizationChange,
    visualization,
    result,
  };

  // An answer takes clicks only while it answers the question as it stands; its drills are its own.
  const current = answersRequest(snapshot, request);
  if (menu && !current) setMenu(null);
  const answered = snapshot.answers?.query;
  const latestAnswer = useRef({ query: answered, result });
  latestAnswer.current = { query: answered, result };
  const onClick = useCallback((event: VisualizationClickEvent) => {
    const { metadata: known, onDrill: drill } = latest.current;
    const { query: asked, result: given } = latestAnswer.current;
    if (!drill || !known || asked?.type !== "structured") return;
    // A bucket is filtered as the zone the answer was cut in reads it, by the unit it was cut in.
    const found = drills(asked, event.values, known.provider, drillOptions(given, known));
    const returnTo = menuReturn(event.cause);
    const opened: MenuState = { drills: found, anchor: event.anchor, returnTo };
    setMenu(opened);
    // What was clicked stopped standing for the rows on screen: its menu goes with it.
    event.ends?.addEventListener("abort", () => setMenu((now) => (now === opened ? null : now)), {
      once: true,
    });
  }, []);
  // A target the question offers no drill for takes no click (`canDrill`, asked of a kind of target).
  const takesClick = useCallback((values: readonly ClickedValue[]) => {
    const { metadata: known } = latest.current;
    const { query: asked, result: given } = latestAnswer.current;
    return (
      asked !== undefined &&
      known !== undefined &&
      canDrill(asked, {
        clicked: values,
        metadata: known.provider,
        options: drillOptions(given, known),
      })
    );
  }, []);
  const onRetry = useCallback(() => runner.retry(), [runner]);
  // Every row, in the order the table on screen reads on in.
  const downloadAs = useCallback(
    (format: DownloadFormat) =>
      latest.current.onDownload?.(format, downloadSortOf(tableView, latest.current.result)),
    [tableView],
  );
  const downloadCsv = useCallback(() => downloadAs("csv"), [downloadAs]);
  const onTypeChange = useCallback((type: string) => {
    const { onVisualizationChange: change, visualization: current } = latest.current;
    change?.(storedVisualization(type, current.settings, current.version));
  }, []);
  // Settings come back at the version they are stored at, which is kept with them.
  const onSettings = useCallback((settings: StoredSettings, version: number | undefined) => {
    const { onVisualizationChange: change, visualization: current } = latest.current;
    change?.(storedVisualization(current.type, settings, version), "settings");
  }, []);

  // The table's headers show the order its rows arrived in: the question's, or while the answer
  // is out of date, that of the question it answers. A result cut short is sorted by the question.
  // SQL says its own order, which the headers cannot change.
  const drawn = current || answered === undefined ? query : answered;
  const sorted = useMemo(
    () =>
      drawn.type === "structured" && metadata
        ? resultSort(drawn, metadata.provider, { functions: metadata.functions })
        : [],
    [drawn, metadata],
  );
  const truncated = result?.truncated === true;
  const canSort = onEdit !== undefined && query.type === "structured";
  // A table the row limit cut reads on: windows of the answer shown, of what its request asked.
  const answers = snapshot.answers;
  const reads = useMemo((): TableReads | undefined => {
    if (answers === null || result === null || !result.truncated) return undefined;
    return tableReads(
      answers.kind === "question"
        ? {
            kind: "question",
            questionId: answers.questionId,
            revision: answers.revision,
            ...(answers.parameters === undefined ? {} : { parameters: answers.parameters }),
          }
        : queryTarget(answers.query, answers.parameters),
      // Run again past the cache: a saved question answers as it is now, and the page reads it.
      () => runner.retry(true),
      tableView,
      (error) => runner.failedRead(answers, error),
      answers.answerKey,
    );
  }, [answers, result, runner, tableView]);
  // Whether the table on screen reads on: its own line then says what the footer would.
  const [reading, setReading] = useState(false);
  const headerSort = useMemo<HeaderSort>(() => {
    // An answer that is out of date takes no clicks: a header neither changes the question
    // as it stands now nor sorts rows that answer another one. Rows cut short are sorted by
    // the database or not at all, never on screen, where the rows left out would be missed:
    // by the question where the page edits it, else by the table as it reads on.
    if (!current) return { sorted, onSort: () => {} };
    if (truncated && !canSort) return reads ? { sorted } : { sorted, onSort: () => {} };
    return truncated
      ? {
          sorted,
          onSort: (next: ColumnSort[]) => {
            const known = latest.current.metadata;
            if (known) {
              latest.current.onEdit?.((edited) =>
                sortByColumns(edited, next, {
                  metadata: known.provider,
                  functions: known.functions,
                }),
              );
            }
          },
        }
      : { sorted };
  }, [sorted, truncated, canSort, current, reads]);

  // A table's recent period alone (the one a large table opens on, or the person's own) left the
  // rows out: the state names it, and offers every date.
  const period = useMemo(
    () =>
      drawn.type === "structured" && metadata ? onlyPeriod(drawn, metadata.provider) : undefined,
    [drawn, metadata],
  );
  const allDates = useMemo(
    () =>
      period && current && onEdit && metadata ? (
        <Button
          onClick={() =>
            onEdit((edited) =>
              removePart(edited, period.ref, {
                metadata: metadata.provider,
                functions: metadata.functions,
              }),
            )
          }
        >
          {t("Show all dates")}
        </Button>
      ) : undefined,
    [period, current, onEdit, metadata],
  );
  // "No rows match", with the filters that left every row out; nothing more when there are none.
  const emptyDescription = useMemo(
    () =>
      period === undefined &&
      query.type === "structured" &&
      metadata &&
      sentence(query, metadata.provider, { functions: metadata.functions }).some(
        (part) => part.kind === "filter",
      ) ? (
        <EmptyFilters
          query={query}
          metadata={metadata}
          onEdit={onEdit}
          timeZone={result?.timeZone}
        />
      ) : undefined,
    [period, query, metadata, onEdit, result?.timeZone],
  );

  const run = snapshot.run;
  const failure = run?.status === "failed" ? run.error : undefined;
  // Runs the question as the page asks it now: a run the person stopped, or one never asked.
  const runNow = () => {
    if (request) runner.run(request);
  };
  // An answer to what the page asked before is out of date: drawn quieter and taking no clicks.
  // It is busy only while a run is on its way; stopped, it says so and offers Run; a run that
  // failed says so, whatever answered before it.
  const stale = !current && result !== null && run?.status !== "failed";
  let stage: ReactNode;
  if (notice) {
    stage = <div className="viz-state">{notice}</div>;
  } else if (isNoviError(failure) && failure.code === "forbidden") {
    stage = (
      <div className="viz-state">
        <NoAccess
          size="compact"
          what={t("the data this question reads")}
          who={`${failure.message} ${t("An administrator can give you access.")}`}
        />
      </div>
    );
  } else if (run === null) {
    stage = snapshot.cancelled ? (
      <div className="viz-state">
        <EmptyState
          size="compact"
          title={t("The run was stopped")}
          action={
            <Button icon={<RotateCw />} onClick={runNow}>
              {t("Run")}
            </Button>
          }
        />
      </div>
    ) : null;
  } else {
    stage = (
      <Visualization
        run={run}
        type={visualization.type}
        settings={visualization.settings}
        version={visualization.version}
        showTable={view === "table"}
        label={label}
        onClick={onDrill && current && answered && canDrill(answered) ? onClick : undefined}
        takesClick={takesClick}
        onRetry={onRetry}
        onDownload={onDownload && current ? downloadCsv : undefined}
        onTypeChange={onVisualizationChange ? onTypeChange : undefined}
        onEditSettings={onVisualizationChange ? () => setPanel("settings") : undefined}
        headerSort={headerSort}
        reads={
          answers?.answerKey === request?.answerKey || (answers && runner.refused(answers))
            ? reads
            : undefined
        }
        onReading={setReading}
        emptyTitle={period ? t("No rows from {period}", { period: period.text }) : undefined}
        emptyDescription={emptyDescription}
        emptyAction={allDates}
        onPicture={setPicture}
      />
    );
  }

  const picker = panel === "picker" && onVisualizationChange;
  const settings = panel === "settings" && onVisualizationChange;
  return (
    <section className="question-result" aria-label={t("Answer")}>
      <div className="question-result__bar">
        <SegmentedControl
          label={t("Show as")}
          size="compact"
          value={view}
          onValueChange={(value) => setView(value === "table" ? "table" : "chart")}
          options={[
            { value: "chart", label: t("Chart"), icon: <ChartColumnBig aria-hidden /> },
            { value: "table", label: t("Table"), icon: <Table2 aria-hidden /> },
          ]}
        />
        {onVisualizationChange ? (
          <>
            <VisualizationPickerButton
              value={visualization.type}
              result={result ?? undefined}
              pressed={panel === "picker"}
              onClick={() => setPanel(panel === "picker" ? null : "picker")}
            />
            <Button
              size="compact"
              variant={panel === "settings" ? "secondary" : "quiet"}
              icon={<SlidersHorizontal />}
              aria-pressed={panel === "settings"}
              aria-expanded={panel === "settings"}
              onClick={() => setPanel(panel === "settings" ? null : "settings")}
            >
              {t("Settings")}
            </Button>
          </>
        ) : null}
        {onDownload ? (
          <Menu
            align="end"
            trigger={
              <Button size="compact" variant="quiet" icon={<Download />}>
                {t("Download")}
              </Button>
            }
            entries={[
              ...(limitLabel === null ? [] : [{ kind: "label" as const, label: limitLabel }]),
              {
                label: t("CSV"),
                icon: <Download aria-hidden />,
                onSelect: () => downloadAs("csv"),
              },
              {
                label: t("JSON lines"),
                icon: <Download aria-hidden />,
                onSelect: () => downloadAs("jsonl"),
              },
              // A picture of what is drawn, while it answers the question as it stands.
              ...pictureEntries(current && !notice ? picture : null, (error) =>
                toast({
                  title: t("Novi could not make the picture"),
                  description: errorMessage(error),
                  tone: "error",
                }),
              ),
            ]}
          />
        ) : null}
        <div className="question-result__status">
          {snapshot.busy && snapshot.startedAt !== null ? (
            <RunStatus
              startedAt={snapshot.startedAt}
              phase={snapshot.phase}
              onCancel={() => runner.cancel()}
            />
          ) : null}
        </div>
      </div>
      <div className="question-result__body" data-panel={panel ?? undefined}>
        {picker ? (
          <aside
            className="question-result__panel question-result__panel--picker"
            aria-label={t("Visualizations")}
          >
            <PanelHeader title={t("Visualization")} onClose={() => setPanel(null)} />
            <VisualizationPicker
              result={result ?? undefined}
              value={visualization.type}
              onValueChange={onTypeChange}
            />
          </aside>
        ) : null}
        <div className="question-result__stage" data-stale={stale && !notice ? "" : undefined}>
          {stage}
        </div>
        {settings ? (
          <aside
            className="question-result__panel question-result__panel--settings"
            aria-label={t("Settings")}
          >
            <PanelHeader title={t("Settings")} onClose={() => setPanel(null)} />
            <VisualizationSettings
              result={result ?? undefined}
              type={visualization.type}
              settings={visualization.settings}
              version={visualization.version}
              onChange={onSettings}
            />
          </aside>
        ) : null}
      </div>
      <DownloadNotices downloads={downloads} place={ANSWER} />
      {result && !notice && run?.status !== "failed" ? (
        current ? (
          reading ? null : (
            <ResultFooter
              result={result}
              onRefresh={snapshot.busy ? undefined : () => runner.retry(true)}
            />
          )
        ) : stale && snapshot.cancelled && request ? (
          <StoppedFooter onRun={runNow} />
        ) : null
      ) : null}
      <DrillMenu
        drills={menu?.drills ?? null}
        anchor={menu?.anchor ?? null}
        returnTo={menu?.returnTo ?? null}
        onClose={() => setMenu(null)}
        onDrill={(next) => {
          setMenu(null);
          latest.current.onDrill?.(next);
        }}
      />
    </section>
  );
}

function PanelHeader({ title, onClose }: { title: string; onClose: () => void }) {
  return (
    <div className="question-result__panel-header">
      <h2>{title}</h2>
      <IconButton
        size="compact"
        variant="quiet"
        label={t("Close {panel}", { panel: title })}
        icon={<X />}
        onClick={onClose}
      />
    </div>
  );
}

/** "No rows match": the filters that left every row out, each removable there. */
function EmptyFilters({
  query,
  metadata,
  onEdit,
  timeZone,
}: {
  query: StructuredQuery;
  metadata: QuestionMetadata;
  onEdit: ResultAreaProps["onEdit"];
  /** The zone the answer was given in: the report's, where its days start. */
  timeZone: string | undefined;
}) {
  const { provider, functions } = metadata;
  const filters = sentence(query, provider, { functions, timeZone }).filter(
    (part) => part.kind === "filter",
  );
  return (
    <>
      {t("These filters leave every row out:")}{" "}
      {/* biome-ignore lint/a11y/useSemanticElements: the empty state's description is a paragraph, which cannot hold a list element. */}
      <span className="question-empty__filters" role="list">
        {filters.map((part, index) => {
          const ref = part.ref;
          return (
            // biome-ignore lint/a11y/useSemanticElements: an item of the list above, inside a paragraph.
            <span key={part.path ?? index} role="listitem" className="question-empty__filter">
              <span>{part.text}</span>
              {onEdit && ref ? (
                <button
                  type="button"
                  aria-label={t("Remove the filter {filter}", { filter: part.text })}
                  onClick={() =>
                    onEdit((current) =>
                      removePart(current, ref, { metadata: provider, functions, timeZone }),
                    )
                  }
                >
                  <X aria-hidden />
                </button>
              ) : null}
            </span>
          );
        })}
      </span>
    </>
  );
}

/** How long a run takes before the line under its answer says how long: a second. */
const WORTH_SAYING_MS = 1000;

/**
 * What the run of the answer shown came to: its rows (unless cut short,
 * which the drawing says), how long it took when that was a second or
 * more, and when its data source answered (`computedAt`); and Refresh
 * for an answer from the cache. Shown only under an answer to the question
 * as it stands: one that is out of date says nothing of its own run.
 */
function ResultFooter({
  result,
  onRefresh,
}: {
  result: ResultSet;
  onRefresh: (() => void) | undefined;
}) {
  const cached = result.fromCache;
  const when = result.computedAt;
  const someRows = someRowsText(result);
  return (
    <p className="question-result__footer">
      {/* A result cut short says so under its drawing ("Showing the first 2,000 rows"), once;
          rows in no particular order say here which they are. */}
      {someRows !== null ? (
        <span>{someRows}</span>
      ) : result.truncated ? null : (
        <span>{t("{count} rows", { count: result.rowCount })}</span>
      )}
      {/* How long it took is worth saying only when someone waited for it. */}
      {result.durationMs >= WORTH_SAYING_MS ? (
        <span>{t("Took {duration}", { duration: formatDuration(result.durationMs) })}</span>
      ) : null}
      {/* A source Novi copies: how old its copy is, in the zone the result's times are in. */}
      {result.asOf ? <span>{dataAsOf(result)}</span> : null}
      <span>
        {cached
          ? t("From the cache, computed {when}", { when: formatRelative(when) })
          : t("Ran {when}", { when: formatRelative(when) })}
      </span>
      {cached && onRefresh ? <LinkButton onClick={onRefresh}>{t("Refresh")}</LinkButton> : null}
    </p>
  );
}

/** Under an answer from before a run of the question as it stands that the person stopped. */
function StoppedFooter({ onRun }: { onRun: () => void }) {
  return (
    <p className="question-result__footer">
      <span>{t("Stopped: this answer is from before your last change.")}</span>
      <LinkButton onClick={onRun}>{t("Run")}</LinkButton>
    </p>
  );
}
