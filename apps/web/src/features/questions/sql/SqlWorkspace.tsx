import "./sql.css";
import {
  type DatasourceSummary,
  type DownloadFormat,
  isNoviError,
  type NativeQuery,
  type NoviError,
  type Parameter,
  type ParameterValue,
  type ParameterValues,
  type Query,
  type ResultSet,
  type SourceLanguage,
  type Visualization as StoredVisualization,
  storedName,
  type TemplateTag,
} from "@novi/core";
import { hasValue, sameExpr, textPlace } from "@novi/query";
import { Play, TableProperties, X } from "lucide-react";
import {
  lazy,
  type ReactNode,
  type Ref,
  Suspense,
  useCallback,
  useEffect,
  useId,
  useImperativeHandle,
  useMemo,
  useRef,
  useState,
} from "react";
import { PHONE, useMediaQuery } from "../../../app/media.ts";
import { locale, t } from "../../../i18n/index.ts";
import { upperLayer, watchCoverage } from "../../../ui/floating.tsx";
import {
  Button,
  Dialog,
  EmptyState,
  IconButton,
  isMac,
  LinkButton,
  Loading,
  Select,
  Skeleton,
} from "../../../ui/index.ts";
import { useLatest } from "../../../ui/refs.ts";
import { FilterBar, type OpenFilter, TAKES_VALUES } from "../../dashboards/filterbar/FilterBar.tsx";
import { fieldValuesSource, type ValuesSource } from "../../filters/index.ts";
import type { DownloadSort, Downloads } from "../../runs/index.ts";
import { ResultArea } from "../result/ResultArea.tsx";
import {
  answersRequest,
  askedOf,
  type QuestionRunner,
  type RunRequest,
  type RunSnapshot,
} from "../runs.ts";
import type { EditorHandle } from "./CodeEditor.tsx";
import { TableList } from "./Reference.tsx";
import { type NamedField, useNamedFields, useSqlCatalog } from "./source.ts";
import { takesDefault } from "./starts.tsx";
import {
  firstLanguageOf,
  languageOf,
  languagesOf,
  nameInSql,
  tableInSql,
  tagsInText,
} from "./syntax.ts";
import { TagSettings } from "./TagSettings.tsx";
import { followText, neededTags, tagParameter, tagsFor, valuesFor, waitingTags } from "./tags.ts";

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
  /** The question as last saved, which the draft is over. */
  savedQuery?: Query | undefined;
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
  /** Given while the workspace is shown: the values, for the page's own actions. */
  acting?: Ref<ValuesHeld> | undefined;
}

/** What an action that uses the variables' values goes on with. */
export interface ValuesHeld {
  /**
   * The values as the person has them in front of them: a value typed in
   * the open control is applied and counts. Null where that is none yet:
   * the control then says so and has the keyboard, and the action stops.
   */
  take: () => ParameterValues | null;
}

/**
 * How long typing rests before the draft takes the text, in milliseconds.
 * The first change after a rest as long reaches the draft at once.
 */
const TEXT_REST_MS = 300;
/** A pause in typing this long starts a new step of the page's Undo, in milliseconds. */
const NEW_STEP_MS = 2000;

/** What the page holds for a run, as one key: the text, its tags, and what each is run with. */
const pageKey = (query: NativeQuery, text: string, tags: TemplateTag[], values: ParameterValues) =>
  JSON.stringify(askedOf({ query: { ...query, text, tags }, parameters: values }));

/** A run the person asked for, and the page it was asked from. */
interface Ran {
  key: string;
  request: RunRequest;
  /** Where the text it ran starts in the editor, where it ran a selection. */
  from: number | undefined;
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
  savedQuery,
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
  acting,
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
  // Those whose default changed while the page is open, though it is back to what it was: what
  // the draft last had is what they are.
  const redefined = useRef(new Set<string>());
  for (const tag of query.tags) {
    const before = settled.current.get(tag.name);
    if (before && !sameExpr(before.default ?? null, tag.default ?? null))
      redefined.current.add(tag.name);
    settled.current.set(tag.name, tag);
  }
  // One taken out while a save was on its way, and typed again after, has the default the save
  // gave it (`withStarts`), as it would have had it stayed.
  const known = useRef(savedQuery);
  if (known.current !== savedQuery) {
    known.current = savedQuery;
    for (const { default: usual, ...tag } of savedQuery?.type === "native" ? savedQuery.tags : []) {
      const isThere = query.tags.some(({ name }) => name === tag.name);
      if (isThere || redefined.current.has(tag.name)) continue;
      const held = settled.current.get(tag.name);
      if (held && hasValue(usual) && takesDefault(held, tag))
        settled.current.set(tag.name, { ...held, default: usual });
    }
  }
  const tags = useMemo(() => {
    if (!found || !syntax) return query.tags;
    // One set as a field filter comes back as a value in a language that takes none.
    const before = tagsFor([...settled.current.values()], syntax);
    return followText(query.tags, found.names, new Map(before.map((tag) => [tag.name, tag])));
  }, [found, syntax, query.tags]);
  const latest = useLatest({ query, tags, onQuery });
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
  /** Changes the draft's query, giving it the text as typed too. */
  const change = (changed: Partial<NativeQuery>) => {
    held.current.sent = held.current.text;
    onQuery({ ...query, text: held.current.text, ...changed });
  };
  const onTag = (tag: TemplateTag) =>
    change({ tags: tags.map((each) => (each.name === tag.name ? tag : each)) });
  // A language that takes no field filters makes each a value.
  const write = (next: SourceLanguage, datasourceId = query.datasourceId) =>
    change({ datasourceId, language: next.id, tags: tagsFor(tags, next.syntax) });

  // -- Running --
  const live: NativeQuery = useMemo(() => ({ ...query, text, tags }), [query, text, tags]);
  const key = pageKey(query, text, tags, values);
  const asking = (asked: NativeQuery, withValues: ParameterValues): RunRequest => ({
    kind: "query",
    answerKey,
    draftOf,
    query: asked,
    parameters: valuesFor(asked, withValues),
  });
  // The saved question as saved, while the text as typed is still its text: typing it has not
  // reached the draft yet when a click comes straight after it.
  const asSaved =
    savedRequest !== null && text === query.text && tags === query.tags ? savedRequest : null;
  const [ran, setRan] = useState<Ran | null>(null);
  // What the page asks now: a selection run while nothing has changed since, the saved question as
  // saved, the last run while nothing has changed since, or the text as it stands.
  const request: RunRequest | null =
    ran !== null &&
    ran.key === key &&
    ran.request.answerKey === answerKey &&
    (asSaved === null || ran.from !== undefined)
      ? ran.request
      : (asSaved ?? (editable ? asking(live, values) : null));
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

  // -- The controls of the variables --
  // The one asked for, with a count that changes per ask.
  const [opened, setOpened] = useState<{ id: string; nonce: number } | null>(null);
  const openControl = (id: string) =>
    setOpened((before) => ({ id, nonce: (before?.nonce ?? 0) + 1 }));
  const openFilter = useRef<OpenFilter | null>(null);
  // The variables the text as typed cannot run without, which have no value.
  const uses = found?.uses ?? [];
  const waiting = waitingTags(tags, uses, values);
  // What the page asked when a run was wanted that a variable stopped: nothing is sent for it.
  const [stopped, setStopped] = useState<string | null>(null);

  /**
   * Runs the text, or the part selected, with these values. Pressed by hand
   * it reads the data source (`fresh`), as Refresh does; a value set may be
   * answered from the cache, as a change of the question is. Where a
   * variable it needs has no value it runs nothing, and `lead` takes the
   * person to that variable's control. The saved question runs as itself,
   * and once: the page asks for it too as its values change.
   */
  const run = (withValues: ParameterValues, fresh: boolean, lead: boolean) => {
    if (!editable) return;
    const chosen = editor.current?.selection() ?? null;
    flush();
    let part = tags;
    let partUses = uses;
    const saved = asSaved && { ...asSaved, parameters: valuesFor(query, withValues) };
    let next: RunRequest;
    if (chosen === null) {
      if (text.trim() === "") return;
      next = saved ?? asking(live, withValues);
    } else {
      if (!syntax) return;
      const read = tagsInText(chosen.text, syntax);
      const names = new Set(read.names);
      part = tags.filter((tag) => names.has(tag.name));
      partUses = read.uses;
      next = asking({ ...live, text: chosen.text, tags: part }, withValues);
    }
    const asked = pageKey(query, text, tags, withValues);
    const [lacking] = waitingTags(part, partUses, withValues);
    if (lacking) {
      runner.abandon();
      setStopped(asked);
      if (lead) openControl(lacking.id);
      return;
    }
    setStopped(null);
    setRan({ key: asked, request: next, from: chosen?.from });
    runner.run(next, fresh, saved ?? next);
  };

  /** Values the person gave: they run the query, once it ran or was meant to; the saved question as saved runs by itself. */
  const giveValues = (next: ParameterValues, lead: boolean) => {
    onValues(next);
    if (asSaved) {
      const [lacking] = waitingTags(tags, uses, next);
      if (lead && lacking) openControl(lacking.id);
    } else if (ran !== null || stopped !== null) run(next, false, lead);
  };
  const valuesWith = (parameter: Parameter, value: ParameterValue | undefined) => {
    const next: ParameterValues = { ...values };
    if (value === undefined) delete next[parameter.id];
    else next[parameter.id] = value;
    return next;
  };
  const applyValue = (parameter: Parameter, value: ParameterValue | undefined) =>
    giveValues(valuesWith(parameter, value), hasValue(value));

  // One way for every action that uses the values, Run and the page's: what an open control holds
  // counts, and is not lost for having no Apply pressed; one that holds no value yet keeps the
  // keyboard, and the action stops (null). `stays` names what an empty control may stay open for.
  const takeOpen = (stays?: (parameter: Parameter) => boolean) => {
    const open = openFilter.current;
    const held = open?.take() ?? "nothing";
    if (held === "unfinished") return null;
    if (open === null || held === "nothing") {
      if (open && !stays?.(open.parameter)) open.close();
      return { values, taken: false };
    }
    open.close();
    return { values: valuesWith(open.parameter, held.value), taken: true };
  };
  const takeLatest = useLatest(() => {
    const held = takeOpen();
    if (held?.taken) giveValues(held.values, false);
    return held?.values ?? null;
  });
  useImperativeHandle(acting, () => ({ take: () => takeLatest.current() }), []);
  // Run, by its button or its keys: past the cache, with the values taken.
  const runLatest = useLatest(() => {
    const held = takeOpen(({ id }) => waiting.some((needed) => needed.id === id));
    if (held === null) return;
    if (held.taken) onValues(held.values);
    run(held.values, true, true);
  });
  const onRun = useCallback(() => runLatest.current(), []);

  // -- An error, and the place it names --
  const failure = snapshot.run?.status === "failed" ? snapshot.run.error : undefined;
  const place = useMemo(() => {
    if (!isNoviError(failure)) return null;
    const position = failure.details?.position;
    const path = pathsOf(failure)
      .map(textPlace)
      .find((at) => at !== undefined);
    const at = typeof position === "number" ? position : path;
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

  const parameters = useMemo(() => {
    const needed = neededTags(tags, found?.uses ?? []);
    return tags.map((tag) => tagParameter(tag, needed.has(tag.name)));
  }, [tags, found]);
  // A run the server refused for a tag's value opens that tag's control: a value it could not use
  // (`details.tag`, or a diagnostic). It takes focus, so it waits until nothing lies over the
  // page: opened under a dialog or the search, it would take the rest of what is being typed there.
  const root = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!isNoviError(failure)) return;
    const named = [
      typeof failure.details?.tag === "string" ? failure.details.tag : undefined,
      ...pathsOf(failure).map((path) => /^tags\.([A-Za-z_][A-Za-z0-9_]*)$/.exec(path)?.[1]),
    ];
    const tag = named.find((name) => tags.some((candidate) => candidate.name === name));
    if (tag === undefined || !root.current) return;
    let waits = true;
    const open = () => {
      waits = false;
      openControl(tag);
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
        label={language.displayName}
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
      onReset={() => giveValues({}, false)}
      sourceFor={sourceFor}
      opened={opened}
      taking={openFilter}
      editing={false}
      timeZone={timeZone}
    />
  );
  // A variable without a value is no failure: the answer's place says it waits for one, where the
  // question would run by itself, a run was wanted, or nothing has run yet.
  const [first] = waiting;
  const waits =
    first &&
    (asSaved !== null || stopped === key || (snapshot.run === null && !snapshot.cancelled)) ? (
      <EmptyState
        size="compact"
        title={waitingWords(waiting)}
        action={
          <Button size="compact" onClick={() => openControl(first.id)}>
            {t("Choose a value")}
          </Button>
        }
      />
    ) : undefined;
  // Before anything has run, one line; afterwards, the question page's answer.
  const answer =
    snapshot.run === null && !snapshot.cancelled && !asSaved ? (
      (waits ?? <NotRun />)
    ) : (
      <ResultArea
        snapshot={snapshot}
        runner={runner}
        request={request}
        query={live}
        visualization={visualization}
        onVisualizationChange={onVisualizationChange}
        label={label}
        onDownload={
          current && snapshot.answers
            ? (format, sort, answer) => {
                if (snapshot.answers) onDownload(snapshot.answers, format, sort, answer);
              }
            : undefined
        }
        downloads={downloads}
        notice={waits ?? errorView}
      />
    );
  const languageChoice = (
    <Select
      size="compact"
      className="sql-workspace__choice"
      value={language?.id ?? null}
      placeholder={t("Choose a language")}
      aria-label={t("Language")}
      onValueChange={(id) => {
        const next = languages.find((each) => each.id === id);
        if (next && next.id !== language?.id) write(next);
      }}
      options={languages.map((each) => ({ value: each.id, label: each.displayName }))}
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
        {mayChoose ? <div className="sql-workspace__bar">{languageChoice}</div> : null}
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
              if (written) write(written, id);
            }}
            options={writable.map((each) => ({ value: each.id, label: each.name }))}
          />
        ) : (
          <span className="sql-workspace__source">{source.name}</span>
        )}
        {languages.length > 1 && language ? languageChoice : null}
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
          {...TAKES_VALUES}
          size="compact"
          variant="primary"
          icon={<Play aria-hidden />}
          disabled={!canRun}
          aria-keyshortcuts={isMac() ? "Meta+Enter" : "Control+Enter"}
          onClick={onRun}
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

/** The places in the query a refusal names. */
function pathsOf(error: NoviError): string[] {
  const diagnostics = error.details?.diagnostics;
  return (Array.isArray(diagnostics) ? diagnostics : []).flatMap((each: unknown) =>
    typeof each === "object" && each !== null && "path" in each ? [String(each.path)] : [],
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

/** What a query waits for: "Status needs a value", "Status and State need a value". */
function waitingWords(waiting: readonly Parameter[]): string {
  const names = waiting.map(({ name }) => name);
  const [only, ...more] = names;
  if (only !== undefined && more.length === 0) return t("{filter} needs a value", { filter: only });
  return t("{filters} need a value", {
    filters: new Intl.ListFormat(locale(), { type: "conjunction" }).format(names),
  });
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
