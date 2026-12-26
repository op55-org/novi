import "./sql.css";
import {
  type DatasourceSummary,
  type DownloadFormat,
  isNoviError,
  type NativeQuery,
  type Parameter,
  type ParameterValue,
  type ParameterValues,
  type ResultSet,
  type Visualization as StoredVisualization,
  storedName,
  type TemplateTag,
} from "@novi/core";
import { textPlace } from "@novi/query";
import { Play, TableProperties, X } from "lucide-react";
import {
  lazy,
  type ReactNode,
  Suspense,
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from "react";
import { PHONE, useMediaQuery } from "../../../app/media.ts";
import { t } from "../../../i18n/index.ts";
import { upperLayer, watchCoverage } from "../../../ui/floating.tsx";
import {
  Button,
  Dialog,
  IconButton,
  isMac,
  LinkButton,
  Loading,
  Select,
  Skeleton,
} from "../../../ui/index.ts";
import { FilterBar } from "../../dashboards/filterbar/FilterBar.tsx";
import { fieldValuesSource, type ValuesSource } from "../../filters/index.ts";
import type { DownloadSort, Downloads } from "../../runs/index.ts";
import { ResultArea } from "../result/ResultArea.tsx";
import { answersRequest, type QuestionRunner, type RunRequest, type RunSnapshot } from "../runs.ts";
import type { EditorHandle } from "./CodeEditor.tsx";
import { TableList } from "./Reference.tsx";
import { type NamedField, useNamedFields, useSqlCatalog } from "./source.ts";
import {
  firstLanguageOf,
  inLanguage,
  languageOf,
  languagesOf,
  nameInSql,
  tableInSql,
  tagsInText,
} from "./syntax.ts";
import { TagSettings } from "./TagSettings.tsx";
import { followText, neededTags, tagParameter, tagsFor, valuesFor } from "./tags.ts";

/** CodeMirror and what it needs load when a SQL query is first opened. */
const CodeEditor = lazy(() => import("./CodeEditor.tsx"));

/**
 * Writing SQL: the data source, the editor, Run, the tags beside the
 * editor, their controls above the answer, and the answer. Nothing runs
 * until Run (or Ctrl or Cmd and Enter) asks, but a saved question opened
 * as saved, which runs as it does for anyone. With text selected, the
 * selection runs.
 *
 * The editor holds the text as it is typed, with the tags found in it; the
 * draft takes the text when typing rests, when it runs, and when the
 * editor is left, so a reload, Undo, and the address follow it.
 */
export interface SqlWorkspaceProps {
  /** The draft's query. */
  query: NativeQuery;
  /** Changes the draft's query; `merge` joins it to the step before of the same kind. */
  onQuery: (query: NativeQuery, merge?: string) => void;
  /** Whether the person may change the SQL and its tags here. */
  editable: boolean;
  /** The query's data source, as the person sees it. */
  source: DatasourceSummary;
  /** The sources the person may write SQL on, for a query to move to. */
  writable: readonly DatasourceSummary[];
  runner: QuestionRunner;
  snapshot: RunSnapshot;
  /** The saved question's run as saved, while the draft is the saved question: the page runs it. */
  savedRequest: RunRequest | null;
  /** The saved question the draft is over: its answers name their columns as that one will. */
  draftOf?: string | undefined;
  answerKey: number;
  values: ParameterValues;
  onValues: (values: ParameterValues) => void;
  visualization: StoredVisualization;
  onVisualizationChange?:
    | ((visualization: StoredVisualization, merge?: string) => void)
    | undefined;
  /** The question's name: the answer's accessible name. */
  label: string;
  onDownload: (
    request: RunRequest,
    format: DownloadFormat,
    sort: DownloadSort | undefined,
    answer: ResultSet | null,
  ) => void;
  /** The page's downloads, for what is said of them under the answer. */
  downloads: Downloads;
  /** The report's zone, the one answers are in. */
  timeZone: string;
}

/**
 * How long typing rests before the draft takes the text, in milliseconds.
 * The first change after a rest as long reaches the draft at once.
 */
const TEXT_REST_MS = 300;
/** A pause in typing this long starts a new step of the page's Undo, in milliseconds. */
const NEW_STEP_MS = 2000;

/** What the page holds for a run, as one key: the text, its tags, and their values. */
const pageKey = (text: string, tags: readonly TemplateTag[], values: ParameterValues) =>
  JSON.stringify([text, tags, values]);

/** A run the person asked for, and the page it was asked from. */
interface Ran {
  key: string;
  request: RunRequest;
  /** Where the text it ran starts in the editor: a selection's start, or 0. */
  from: number;
}

export function SqlWorkspace({
  query,
  onQuery,
  editable,
  source,
  writable,
  runner,
  snapshot,
  savedRequest,
  draftOf,
  answerKey,
  values,
  onValues,
  visualization,
  onVisualizationChange,
  label,
  onDownload,
  downloads,
  timeZone,
}: SqlWorkspaceProps) {
  const phone = useMediaQuery(PHONE);
  const languages = languagesOf(source);
  const language = languageOf(source, query);
  const syntax = language?.syntax;
  const catalog = useSqlCatalog(source.id);
  const editor = useRef<EditorHandle | null>(null);
  const descriptionId = useId();
  const [reference, setReference] = useState(false);
  const [selected, setSelected] = useState(false);

  // -- The text as typed, and the draft following it --
  const [text, setText] = useState(query.text);
  const held = useRef({ text: query.text, sent: query.text });
  // The draft's text changed by the page (Undo, back, another source): the editor takes it.
  if (query.text !== held.current.sent) {
    held.current = { text: query.text, sent: query.text };
    if (text !== query.text) setText(query.text);
  }
  const found = useMemo(() => (syntax ? tagsInText(text, syntax) : null), [text, syntax]);
  // Every variable as the draft last had it, for as long as the question is being changed: one
  // renamed and named back, or taken out and typed again, is what it was.
  const settled = useRef(new Map<string, TemplateTag>());
  for (const tag of query.tags) settled.current.set(tag.name, tag);
  const tags = useMemo(() => {
    if (!found || !syntax) return query.tags;
    // One set as a field filter comes back as a value in a language that takes none.
    const before = tagsFor([...settled.current.values()], syntax);
    return followText(query.tags, found.names, new Map(before.map((tag) => [tag.name, tag])));
  }, [found, syntax, query.tags]);
  const latest = useRef({ query, tags, onQuery });
  latest.current = { query, tags, onQuery };
  const step = useRef({ at: 0, count: 0 });
  /** Gives the draft the text as typed, with the tags it holds. */
  const flush = useCallback(() => {
    const { query: drafted, tags: found, onQuery: change } = latest.current;
    const now = held.current.text;
    if (now === drafted.text && found === drafted.tags) return;
    held.current.sent = now;
    const at = Date.now();
    if (at - step.current.at > NEW_STEP_MS) step.current.count += 1;
    step.current.at = at;
    change({ ...drafted, text: now, tags: found }, `text:${step.current.count}`);
  }, []);
  useEffect(() => {
    if (text === query.text && tags === query.tags) return;
    // The first change after a rest reaches the draft at once, so the page says it has changes
    // (and lays itself out for them) while typing, not as a click lands on Run.
    if (Date.now() - step.current.at >= TEXT_REST_MS) {
      flush();
      return;
    }
    const timer = window.setTimeout(flush, TEXT_REST_MS);
    return () => window.clearTimeout(timer);
  }, [text, tags, query.text, query.tags, flush]);
  // Leaving the page, or the tab, keeps what was typed; so does leaving the editor (`onLeave`),
  // which a click or Tab elsewhere does before it acts, so Save saves every keystroke.
  useEffect(() => {
    window.addEventListener("pagehide", flush);
    return () => {
      window.removeEventListener("pagehide", flush);
      flush();
    };
  }, [flush]);
  const onText = useCallback((next: string) => {
    held.current.text = next;
    setText(next);
  }, []);
  const onTag = (tag: TemplateTag) => {
    held.current.sent = held.current.text;
    onQuery({
      ...query,
      text: held.current.text,
      tags: tags.map((each) => (each.name === tag.name ? tag : each)),
    });
  };

  // -- Running --
  const live: NativeQuery = useMemo(() => ({ ...query, text, tags }), [query, text, tags]);
  const key = pageKey(text, tags, values);
  // The saved question as saved, while the text as typed is still its text: typing it has not
  // reached the draft yet when a click comes straight after it.
  const asSaved =
    savedRequest !== null && text === query.text && tags === query.tags ? savedRequest : null;
  const [ran, setRan] = useState<Ran | null>(null);
  // What the page asks now: the saved question as saved, the last run while nothing has
  // changed since (a selection's included), or the text as it stands.
  const request: RunRequest | null =
    ran !== null && ran.key === key && ran.request.answerKey === answerKey
      ? ran.request
      : (asSaved ??
        (editable
          ? { kind: "query", answerKey, draftOf, query: live, parameters: valuesFor(live, values) }
          : null));
  // A draft only reruns text the person already ran, including a selection.
  // An access change while editing cannot submit the text being typed.
  useEffect(() => {
    if (!ran || ran.key !== key || ran.request.answerKey === answerKey || asSaved) return;
    runner.abandon();
    if (!editable) return;
    const next = { ...ran.request, answerKey };
    setRan({ ...ran, request: next });
    runner.run(next);
  }, [answerKey]);
  const canRun = text.trim() !== "";
  const run = (withValues: ParameterValues = values) => {
    if (!editable) return;
    const chosen = editor.current?.selection();
    flush();
    if (chosen === null || chosen === undefined) {
      if (text.trim() === "") return;
      const next: RunRequest =
        asSaved && withValues === values
          ? asSaved
          : {
              kind: "query",
              answerKey,
              draftOf,
              query: live,
              parameters: valuesFor(live, withValues),
            };
      setRan({ key: pageKey(text, tags, withValues), request: next, from: 0 });
      runner.run(next);
      return;
    }
    if (!syntax) return;
    const names = new Set(tagsInText(chosen.text, syntax).names);
    const part: NativeQuery = {
      ...live,
      text: chosen.text,
      tags: tags.filter((tag) => names.has(tag.name)),
    };
    const next: RunRequest = {
      kind: "query",
      answerKey,
      draftOf,
      query: part,
      parameters: valuesFor(part, withValues),
    };
    setRan({ key: pageKey(text, tags, withValues), request: next, from: chosen.from });
    runner.run(next);
  };
  const runLatest = useRef(run);
  runLatest.current = run;
  const onRun = useCallback(() => runLatest.current(), []);

  // A tag's value applied runs the query with it; the saved question as saved runs by itself.
  const applyValue = (parameter: Parameter, value: ParameterValue | undefined) => {
    const next: ParameterValues = { ...values };
    if (value === undefined) delete next[parameter.id];
    else next[parameter.id] = value;
    onValues(next);
    if (!asSaved && ran !== null) run(next);
  };

  // -- An error, and the place it names --
  const failure = snapshot.run?.status === "failed" ? snapshot.run.error : undefined;
  const place = useMemo(() => {
    if (!isNoviError(failure)) return null;
    const details = failure.details ?? {};
    const position = typeof details.position === "number" ? details.position : undefined;
    const diagnostics = Array.isArray(details.diagnostics) ? details.diagnostics : [];
    const path = diagnostics
      .map((each) =>
        typeof each === "object" && each !== null && "path" in each ? String(each.path) : "",
      )
      .map(textPlace)
      .find((at) => at !== undefined);
    const at = position ?? path;
    if (at === undefined) return null;
    // A place in what ran: in the editor, from where that text starts.
    return { at: at + (ran?.from ?? 0) };
  }, [failure, ran]);
  // Problems Novi finds in the template, once typing rests: marked in the text and said under
  // it, as the formula field says its own.
  const textProblems = useMemo(
    () =>
      syntax
        ? tagsInText(query.text, syntax).diagnostics.filter(
            (problem) => problem.severity === "error",
          )
        : [],
    [query.text, syntax],
  );
  const problemsId = useId();
  const marked = useMemo(() => {
    const places = textProblems
      .map((problem) => textPlace(problem.path))
      .filter((at): at is number => at !== undefined);
    return place ? [place.at, ...places] : places;
  }, [textProblems, place]);
  const errorView =
    failure !== undefined && editable ? (
      <RunError
        error={failure}
        onGoTo={place && editable ? () => editor.current?.goTo(place.at) : undefined}
      />
    ) : undefined;

  // -- The controls of the tags --
  const parameters = useMemo(() => {
    const needed = neededTags(tags, found?.uses ?? []);
    return tags.map((tag) => tagParameter(tag, needed.has(tag.name)));
  }, [tags, found]);
  // A run refused for a tag's value opens that tag's control: a required tag the request
  // left without one (`details.tag`), or a tag the text cannot run without (a diagnostic). It
  // takes focus, so it waits until nothing lies over the page: opened under a dialog or the
  // search, it would take the rest of what is being typed there.
  const [opened, setOpened] = useState<{ id: string; nonce: number } | null>(null);
  const root = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!isNoviError(failure)) return;
    const details = failure.details ?? {};
    const diagnostics = Array.isArray(details.diagnostics) ? details.diagnostics : [];
    const named = [
      typeof details.tag === "string" ? details.tag : undefined,
      ...diagnostics.map((each) => {
        const path =
          typeof each === "object" && each !== null && "path" in each ? String(each.path) : "";
        return /^tags\.([A-Za-z_][A-Za-z0-9_]*)$/.exec(path)?.[1];
      }),
    ];
    const tag = named.find((name) => tags.some((candidate) => candidate.name === name));
    if (tag === undefined || !root.current) return;
    let waits = true;
    const open = () => {
      waits = false;
      setOpened((before) => ({ id: tag, nonce: (before?.nonce ?? 0) + 1 }));
    };
    // On a phone the controls are a sheet over the page: it goes on to the tag by itself.
    if (upperLayer(document)?.querySelector(".dash-sheet")) {
      open();
      return;
    }
    return watchCoverage(root.current, (covered) => {
      if (waits && !covered) open();
    });
  }, [failure]);
  const sourceFor = useValuesSources(source.id, tags);
  const current = answersRequest(snapshot, request);

  const describedBy =
    textProblems.length > 0 && editable ? `${descriptionId} ${problemsId}` : descriptionId;
  const editorView = syntax ? (
    <Suspense
      fallback={
        <Loading label={t("Loading the editor")}>
          <Skeleton height={200} />
        </Loading>
      }
    >
      <CodeEditor
        text={text}
        onText={onText}
        onSelected={setSelected}
        onRun={onRun}
        onLeave={flush}
        syntax={syntax}
        catalog={catalog}
        label={language?.displayName ?? t("SQL")}
        describedBy={describedBy}
        placeholder={t("Write a query, then {keys} to run it", {
          keys: isMac() ? "⌘ Enter" : "Ctrl Enter",
        })}
        readOnly={!editable}
        problems={marked}
        handle={editor}
      />
    </Suspense>
  ) : (
    <pre className="sql-editor__text">{text}</pre>
  );

  const referenceList = (
    <TableList
      datasourceId={source.id}
      label={t("Tables")}
      onTable={(table) => {
        if (syntax) editor.current?.insert(tableInSql(table, syntax));
        if (phone) setReference(false);
      }}
      onField={(_table, field) => {
        if (syntax) editor.current?.insert(nameInSql(storedName(field), syntax));
        if (phone) setReference(false);
      }}
    />
  );
  let side: ReactNode = null;
  if (reference && !phone) {
    side = (
      <aside className="sql-workspace__side" aria-label={t("Tables")}>
        <div className="sql-workspace__side-header">
          <h2>{t("Tables")}</h2>
          <IconButton
            size="compact"
            variant="quiet"
            label={t("Close {panel}", { panel: t("Tables") })}
            icon={<X />}
            onClick={() => setReference(false)}
          />
        </div>
        {referenceList}
      </aside>
    );
  } else if (tags.length > 0 && language !== undefined && language.syntax.tagKinds.length > 0) {
    // A language that takes no tags has none to set: the text's problems say so.
    side = (
      <aside className="sql-workspace__side" aria-label={t("Variables")}>
        <TagSettings
          datasourceId={source.id}
          tags={tags}
          onChange={onTag}
          timeZone={timeZone}
          editable={editable}
          fieldFilters={language.syntax.tagKinds.includes("field-filter")}
        />
      </aside>
    );
  }

  const filterBar = (
    <FilterBar
      parameters={parameters}
      values={values}
      onChange={applyValue}
      onReset={() => {
        onValues({});
        if (!asSaved && ran !== null) run({});
      }}
      sourceFor={sourceFor}
      opened={opened}
      editing={false}
      timeZone={timeZone}
    />
  );
  // Before anything has run, one line; afterwards, the question page's answer.
  const answer =
    snapshot.run === null && !snapshot.cancelled && !asSaved ? (
      <NotRun />
    ) : (
      <ResultArea
        snapshot={snapshot}
        runner={runner}
        request={request}
        query={live}
        visualization={visualization}
        onVisualizationChange={onVisualizationChange}
        label={label}
        tableFirst
        onDownload={
          current && snapshot.answers
            ? (format, sort, answer) => {
                if (snapshot.answers) onDownload(snapshot.answers, format, sort, answer);
              }
            : undefined
        }
        downloads={downloads}
        notice={errorView}
      />
    );
  // A question in a language its source does not take (one its engine no longer lists, or a
  // source whose engine was changed under it): it runs nothing, its text is shown as it is, and
  // someone who may write queries on the source chooses one of its languages, an edit like any
  // other, saved as they choose.
  if (language === undefined && languages.length > 0) {
    const mayChoose = source.access.canWriteNative;
    return (
      <div className="sql-workspace" ref={root}>
        <p className="sql-workspace__notice">
          {mayChoose
            ? t(
                "{source} does not take questions written in “{language}”. Choose a language it takes to edit and run this one.",
                { source: source.name, language: query.language },
              )
            : t(
                "{source} does not take questions written in “{language}”, so this one does not run.",
                {
                  source: source.name,
                  language: query.language,
                },
              )}
        </p>
        {mayChoose ? (
          <div className="sql-workspace__bar">
            <Select
              size="compact"
              className="sql-workspace__choice"
              value={null}
              placeholder={t("Choose a language")}
              aria-label={t("Language")}
              onValueChange={(id) => {
                const next = languages.find((each) => each.id === id);
                if (!next) return;
                held.current.sent = held.current.text;
                onQuery(
                  inLanguage(
                    { ...query, text: held.current.text, tags: tagsFor(tags, next.syntax) },
                    next,
                  ),
                );
              }}
              options={languages.map((each) => ({ value: each.id, label: each.displayName }))}
            />
          </div>
        ) : null}
        <pre className="sql-editor__text">{text}</pre>
      </div>
    );
  }

  // Someone who may see the question and not write its SQL: its controls and its answer.
  if (!editable) {
    return (
      <div className="sql-workspace" ref={root}>
        {filterBar}
        {asSaved ? (
          answer
        ) : (
          <p role="status">{t("You do not have access to run this SQL draft.")}</p>
        )}
      </div>
    );
  }

  return (
    <div className="sql-workspace" ref={root}>
      <div className="sql-workspace__bar">
        {writable.length > 1 ? (
          <Select
            size="compact"
            className="sql-workspace__choice"
            value={source.id}
            aria-label={t("Data source")}
            onValueChange={(id) => {
              const next = writable.find((each) => each.id === id);
              if (!next || next.id === source.id) return;
              // In the language of the same id there, or the new source's first.
              const written = languageOf(next, query) ?? firstLanguageOf(next);
              if (!written) return;
              held.current.sent = held.current.text;
              onQuery(
                inLanguage(
                  {
                    ...query,
                    datasourceId: id,
                    text: held.current.text,
                    tags: tagsFor(tags, written.syntax),
                  },
                  written,
                ),
              );
            }}
            options={writable.map((each) => ({ value: each.id, label: each.name }))}
          />
        ) : (
          <span className="sql-workspace__source">{source.name}</span>
        )}
        {languages.length > 1 && language ? (
          <Select
            size="compact"
            className="sql-workspace__choice"
            value={language.id}
            aria-label={t("Language")}
            onValueChange={(id) => {
              const next = languages.find((each) => each.id === id);
              if (!next || next.id === language.id) return;
              held.current.sent = held.current.text;
              // A language that takes no field filters makes each a value.
              onQuery(
                inLanguage(
                  {
                    ...query,
                    text: held.current.text,
                    tags: tagsFor(tags, next.syntax),
                  },
                  next,
                ),
              );
            }}
            options={languages.map((each) => ({ value: each.id, label: each.displayName }))}
          />
        ) : null}
        <span className="sql-workspace__grow" />
        <Button
          size="compact"
          variant={reference ? "secondary" : "quiet"}
          icon={<TableProperties aria-hidden />}
          aria-pressed={phone ? undefined : reference}
          aria-haspopup={phone ? "dialog" : undefined}
          onClick={() => setReference(!reference)}
        >
          {t("Tables")}
        </Button>
        <Button
          size="compact"
          variant="primary"
          icon={<Play aria-hidden />}
          disabled={!canRun}
          aria-keyshortcuts={isMac() ? "Meta+Enter" : "Control+Enter"}
          onClick={() => run()}
        >
          {selected ? t("Run selection") : t("Run")}
        </Button>
      </div>
      <p className="visually-hidden" id={descriptionId}>
        {t(
          "Tab indents. To leave the editor, press Escape and then Tab. {keys} runs the query, or the text selected.",
          { keys: isMac() ? "Command Enter" : "Control Enter" },
        )}
      </p>
      <div className="sql-workspace__body" data-side={side ? "" : undefined}>
        <div className="sql-workspace__main">
          <div className="sql-workspace__editor">{editorView}</div>
          {textProblems.length > 0 ? (
            <ul
              className="question-problems sql-workspace__problems"
              id={problemsId}
              aria-label={t("Problems")}
            >
              {textProblems.map((problem, index) => (
                <li key={`${problem.path}-${index}`} data-severity="error">
                  <span className="question-problems__kind">{t("Error:")}</span> {problem.message}
                </li>
              ))}
            </ul>
          ) : null}
        </div>
        {side}
      </div>
      {phone ? (
        <Dialog open={reference} onOpenChange={setReference} title={t("Tables")}>
          {referenceList}
        </Dialog>
      ) : null}
      {filterBar}
      {answer}
    </div>
  );
}

/** Where the values of each field filter's control come from: its field's values. */
function useValuesSources(
  datasourceId: string,
  tags: readonly TemplateTag[],
): (parameter: Parameter) => ValuesSource | null {
  const filters = tags.filter(
    (tag): tag is TemplateTag & { field: NonNullable<TemplateTag["field"]> } =>
      tag.kind === "field-filter" && tag.field !== undefined,
  );
  const named: NamedField[] = filters.map(({ field }) => ({
    schema: field.schema,
    table: field.table,
    column: field.column,
  }));
  const found = useNamedFields(datasourceId, named);
  const sources = new Map(
    filters.map((tag, index) => [tag.name, fieldValuesSource(found[index]?.field)]),
  );
  const key = filters.map((tag, index) => `${tag.name}:${found[index]?.field?.id ?? ""}`).join(",");
  return useCallback((parameter: Parameter) => sources.get(parameter.id) ?? null, [key]);
}

/** Before the first run: one line. */
function NotRun() {
  return <p className="sql-workspace__idle">{t("Run the query to see its answer.")}</p>;
}

/**
 * A run that failed, in the server's words: Novi's message, and, for
 * someone who may write SQL here, the database's own, as text. Where the
 * error names a place, a link goes there.
 */
function RunError({ error, onGoTo }: { error: unknown; onGoTo: (() => void) | undefined }) {
  const message = error instanceof Error ? error.message : String(error);
  const database =
    isNoviError(error) && typeof error.details?.databaseMessage === "string"
      ? error.details.databaseMessage
      : undefined;
  return (
    <div className="sql-error" role="alert">
      <p className="sql-error__message">{message}</p>
      {database ? <pre className="sql-error__database">{database}</pre> : null}
      {onGoTo ? <LinkButton onClick={onGoTo}>{t("Go to the place in the SQL")}</LinkButton> : null}
    </div>
  );
}
