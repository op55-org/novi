import type { QueryColumn, StructuredQuery, WeekStart } from "@novi/core";
import {
  type EditContext,
  type EditResult,
  removePart,
  removeStage,
  type SentencePart,
  sentence,
  setLimit,
  useDefaultFields,
} from "@novi/query";
import { useQueryClient } from "@tanstack/react-query";
import {
  Fragment,
  type ReactNode,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { useMediaQuery } from "../../../app/media.ts";
import { t } from "../../../i18n/index.ts";
import { Button, cx, Phrase, PhraseAdd, Sentence } from "../../../ui/index.ts";
import type { QuestionEdit } from "../history.ts";
import {
  planTables,
  type QuestionMetadata,
  readQuestionTables,
  withReadQuestions,
  withTables,
} from "../metadata.ts";
import { type Choice, ChoiceList } from "./ChoiceList.tsx";
import {
  type EditorProps,
  GroupingEditor,
  LimitEditor,
  MeasureEditor,
  Problems,
  SortEditor,
  SourceEditor,
  StepHeader,
  StepNesting,
} from "./editors.tsx";
import {
  type SentenceEnvironment,
  SentenceEnvironmentProvider,
  useSentenceEnvironment,
} from "./environment.tsx";
import { FilterEditor } from "./FilterEditor.tsx";
import { FieldsEditor, ResultFilterEditor } from "./fields.tsx";
import { CustomColumnEditor } from "./formulas.tsx";
import { JoinEditor } from "./joins.tsx";

export interface QuestionSentenceProps {
  query: StructuredQuery;
  metadata: QuestionMetadata;
  /** Whether the question is untouched since it opened (`QuestionDraft.asOpened`). */
  asOpened?: boolean | undefined;
  /** Applies one of the query library's edits; absent when the person may not change the question. */
  onEdit?: ((edit: QuestionEdit) => void) | undefined;
  /** The sentence names the page: a heading. */
  as?: "h1" | "p";
  className?: string;
  /** The report's zone, the one its answers are in: dates and times are edited in it. */
  timeZone: string;
  /** The day the report's weeks start on; Monday where absent. */
  weekStart?: WeekStart | undefined;
  /**
   * The columns of the answer on screen, while it answers the question as
   * it stands: a grouping whose unit is left to Novi says the one it took.
   */
  answer?: readonly QueryColumn[] | undefined;
  /**
   * The id of the line that says why the question cannot run, where its
   * answer would be: each part with a problem is described by it.
   */
  problemId?: string | undefined;
}

/**
 * Where the sentence is set smaller, its prompts fold into Add, and a long
 * one shows its first lines: a window this narrow (a phone) or this short
 * (a laptop's at 200% zoom, 640 by 400 CSS pixels). Two queries rather
 * than one list, which not every place the app is tested reads.
 */
export const COMPACT_SENTENCE = ["(max-width: 719px)", "(max-height: 479px)"] as const;

type Kind = Exclude<SentencePart["kind"], "text">;

/** What each kind of part is called, as the editor's title and in its accessible name. */
function kindWords(kind: Kind): string {
  switch (kind) {
    case "measure":
      return t("Measure");
    case "source":
      return t("Data");
    case "join":
      return t("Data from another table");
    case "custom":
      return t("Column of your own");
    case "grouping":
      return t("Grouping");
    case "filter":
      return t("Filter");
    case "sort":
      return t("Sort");
    case "fields":
      return t("Columns");
    case "limit":
      return t("Row limit");
  }
}

/** A quiet prompt where the grammar allows another part. */
interface Prompt {
  key: string;
  /** The kind of phrase it adds. */
  kind: Kind;
  /** Words shown beside the plus when there is no such part yet; the plus alone otherwise. */
  words?: string | undefined;
  label: string;
  title: string;
  editor: (props: EditorProps) => ReactNode;
  stage: number;
}

/** Something Add offers, in the person's words. */
interface Addition {
  key: string;
  /** The kind of phrase it adds, which has focus once it is added. */
  kind: Kind;
  label: string;
  /** More words that find it: what an analyst would call it. */
  keywords?: string;
  editor: (props: { close: () => void }) => ReactNode;
}

/**
 * The question as a sentence, from `sentence()`: each part a phrase that
 * opens its editor in place, the words between them plain, quiet prompts
 * where the most common parts may go ("pick what to measure", "group by",
 * "filter", "sort", "limit"), and one Add at the end that offers all that
 * may be added. At a phone's width and at 200% zoom the prompts fold into
 * Add, and a sentence longer than a few lines shows its first lines with a
 * way to see it all. A part with a problem is marked and says what is
 * wrong in its editor; it can be removed from there or with Delete.
 * Without `onEdit`, the sentence only reads.
 */
export function QuestionSentence({
  query,
  metadata,
  asOpened,
  onEdit,
  as = "p",
  className,
  timeZone,
  weekStart,
  answer,
  problemId,
}: QuestionSentenceProps) {
  const parts = useMemo(
    () => sentence(query, metadata.provider, { ...metadata.calls, timeZone, answer }),
    [query, metadata, timeZone, answer],
  );
  const root = useRef<HTMLDivElement>(null);
  const narrow = useMediaQuery(COMPACT_SENTENCE[0]);
  const short = useMediaQuery(COMPACT_SENTENCE[1]);
  const compact = narrow || short;
  // The kind of phrase to focus once an edit has been drawn, when the one that had focus is gone.
  const focusAfter = useRef<string | null>(null);

  const queryClient = useQueryClient();
  const environment = useMemo<SentenceEnvironment | null>(() => {
    if (!onEdit) return null;
    // What is offered and accepted is what the person may build on, so a choice never makes a
    // draft they may not run; and what the engine that runs each part of it can compute.
    const context: EditContext = {
      metadata: metadata.provider,
      buildableOnly: true,
      ...metadata.calls,
      asOpened,
      timeZone,
      weekStart,
    };
    const questions = (given: EditContext) => (id: string) => given.metadata.question(id);
    return {
      query,
      metadata,
      context,
      prepare: async (next, signal) => {
        const known = withReadQuestions(queryClient, context);
        const plan = await readQuestionTables(
          queryClient,
          next,
          questions(known),
          signal,
          metadata.tables,
        );
        return withTables(known, plan.held, next.datasourceId);
      },
      // One gate for every edit: it is applied when the question it makes reads nothing the
      // page does not hold, made again with each round of tables read until then.
      apply: async (edit, signal) => {
        let given = withReadQuestions(queryClient, context);
        for (;;) {
          const result = edit(query, given);
          if (result.refused !== undefined) return result;
          const plan = planTables(queryClient, result.query, questions(given), metadata.tables);
          if (plan.missing.length === 0) {
            const ready = withTables(given, plan.held, result.query.datasourceId);
            focusAfter.current ??= "any";
            onEdit((current, now) => edit(current, { ...ready, ...now }));
            return result;
          }
          try {
            const read = await readQuestionTables(
              queryClient,
              result.query,
              questions(given),
              signal,
              metadata.tables,
            );
            given = withTables(given, read.held, result.query.datasourceId);
          } catch (error) {
            if (signal?.aborted) return undefined;
            throw error;
          }
        }
      },
      timeZone,
      answer,
    };
  }, [query, metadata, asOpened, onEdit, timeZone, weekStart, answer, queryClient]);

  // After an edit, a phrase that had focus may be gone (removed, or a prompt
  // that became a phrase): focus the phrase of the kind changed, so the
  // keyboard carries on in the sentence.
  useEffect(() => {
    const kind = focusAfter.current;
    if (kind === null) return;
    focusAfter.current = null;
    const frame = requestAnimationFrame(() => {
      const active = document.activeElement;
      if (active instanceof HTMLElement && active !== document.body && active.isConnected) return;
      const phrases = [
        ...(root.current?.querySelectorAll<HTMLElement>(
          kind === "any" ? ".ui-phrase" : `.question-phrase--${kind}`,
        ) ?? []),
      ];
      (
        phrases[phrases.length - 1] ?? root.current?.querySelector<HTMLElement>(".ui-phrase")
      )?.focus();
    });
    return () => cancelAnimationFrame(frame);
  });

  if (!environment) {
    return (
      <div className={cx("question-sentence", className)} ref={root}>
        <Folded compact={compact} parts={parts.length}>
          <Sentence as={as} size={compact ? "title" : "display"}>
            {parts.map((part, index) =>
              part.kind === "text" ? (
                <span key={index}>{words(part.text)}</span>
              ) : (
                <span
                  key={index}
                  className="question-sentence__read"
                  data-severity={part.severity}
                  aria-describedby={part.severity === "error" ? problemId : undefined}
                >
                  {part.text}
                </span>
              ),
            )}
          </Sentence>
        </Folded>
      </div>
    );
  }

  // At compact sizes the prompts fold into Add.
  const prompts = compact ? new Map<number, Prompt[]>() : promptsFor(query, parts);
  const focusKind = (kind: string) => {
    focusAfter.current = kind;
  };
  const add = <AddButton additions={additionsFor(query)} onApply={focusKind} />;
  return (
    <SentenceEnvironmentProvider value={environment}>
      <div className={cx("question-sentence", className)} ref={root}>
        <Folded compact={compact} parts={parts.length} after={compact ? add : null}>
          <Sentence as={as} size={compact ? "title" : "display"}>
            {(prompts.get(-1) ?? []).map((prompt) => (
              <PromptButton key={prompt.key} prompt={prompt} onApply={focusKind} />
            ))}
            {parts.map((part, index) => (
              <Fragment key={`${part.path ?? "text"}-${index}`}>
                {part.kind === "text" ? (
                  words(part.text)
                ) : (
                  <PartPhrase
                    part={part}
                    describedBy={part.severity === "error" ? problemId : undefined}
                  />
                )}
                {(prompts.get(index) ?? []).map((prompt, at, all) => (
                  <PromptButton
                    key={prompt.key}
                    prompt={prompt}
                    onApply={focusKind}
                    glued={at === all.length - 1 && startsWithStop(parts[index + 1])}
                  />
                ))}
              </Fragment>
            ))}
            {compact ? null : add}
          </Sentence>
        </Folded>
      </div>
    </SentenceEnvironmentProvider>
  );
}

/** How many lines a long sentence shows at compact sizes until it is opened (`questions.css`). */
const FOLDED_LINES = 3;

/** Joining words with the spaces around them; a comma keeps to the word before it. */
const words = (text: string): string => (/^[,.]/.test(text) ? `${text} ` : ` ${text} `);

/** Whether a part is words that start with a comma or a stop, which keep to what is before. */
const startsWithStop = (part: SentencePart | undefined): boolean =>
  part?.kind === "text" && /^[,.]/.test(part.text);

/**
 * The sentence, and at compact sizes, a sentence longer than a few lines
 * shown by its first lines with a way to see it all (a phrase focused
 * further down shows it all too), and `after` in a row under it.
 */
function Folded({
  compact,
  parts,
  after,
  children,
}: {
  compact: boolean;
  /** How many parts the sentence has, so its length is measured again as it changes. */
  parts: number;
  after?: ReactNode;
  children: ReactNode;
}) {
  const box = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);
  const [long, setLong] = useState(false);
  const id = useId();

  useLayoutEffect(() => {
    const element = box.current;
    if (!compact || !element) {
      setLong(false);
      return;
    }
    const measure = () => {
      // Whether its lines pass the ones the fold shows, measured in the sentence's own lines.
      const text = element.firstElementChild ?? element;
      const line = Number.parseFloat(getComputedStyle(text).lineHeight) || 0;
      setLong(line > 0 && text.scrollHeight > FOLDED_LINES * line + 1);
    };
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, [compact, parts]);

  const folded = long && !open;
  // A phrase reached by Tab below the fold shows the whole sentence.
  useEffect(() => {
    const element = box.current;
    if (!folded || !element) return;
    const onFocus = (event: FocusEvent) => {
      const target = event.target as HTMLElement;
      if (target.getBoundingClientRect().bottom > element.getBoundingClientRect().bottom) {
        setOpen(true);
      }
    };
    element.addEventListener("focusin", onFocus);
    return () => element.removeEventListener("focusin", onFocus);
  }, [folded]);

  if (!compact) return <>{children}</>;
  return (
    <>
      <div
        ref={box}
        id={id}
        className="question-sentence__fold"
        data-folded={folded ? "" : undefined}
      >
        {children}
      </div>
      {after || long ? (
        <div className="question-sentence__row">
          {after}
          {long ? (
            <Button
              size="compact"
              variant="quiet"
              aria-expanded={open}
              aria-controls={id}
              onClick={() => setOpen(!open)}
            >
              {open ? t("Show less") : t("Show all")}
            </Button>
          ) : null}
        </div>
      ) : null}
    </>
  );
}

function PromptButton({
  prompt,
  onApply,
  glued = false,
}: {
  prompt: Prompt;
  onApply: (kind: string) => void;
  /** Whether a comma follows, which keeps to the prompt with no space between. */
  glued?: boolean;
}) {
  const environment = useSentenceEnvironment();
  const Editor = prompt.editor;
  // The editor applies through this, so focus goes to the phrase it adds.
  const scoped = useMemo<SentenceEnvironment>(
    () => ({
      ...environment,
      apply: (edit, signal) => {
        onApply(prompt.kind);
        return environment.apply(edit, signal);
      },
    }),
    [environment, onApply, prompt.kind],
  );
  return (
    <>
      {" "}
      <PhraseAdd
        label={prompt.label}
        title={prompt.title}
        className="question-sentence__prompt"
        editor={({ close }) => (
          <SentenceEnvironmentProvider value={scoped}>
            <Editor stage={prompt.stage} close={close} />
          </SentenceEnvironmentProvider>
        )}
      >
        {prompt.words === undefined ? undefined : <span>{prompt.words}</span>}
      </PhraseAdd>
      {glued ? null : " "}
    </>
  );
}

/** Add, at the end of the sentence: every kind of part the question may take, then its editor. */
function AddButton({
  additions,
  onApply,
}: {
  additions: readonly Addition[];
  onApply: (kind: string) => void;
}) {
  const environment = useSentenceEnvironment();
  const chosen = useRef<Kind | null>(null);
  const scoped = useMemo<SentenceEnvironment>(
    () => ({
      ...environment,
      apply: (edit, signal) => {
        onApply(chosen.current ?? "any");
        return environment.apply(edit, signal);
      },
    }),
    [environment, onApply],
  );
  return (
    <>
      {" "}
      <PhraseAdd
        label={t("Add to the question")}
        title={t("Add")}
        className="question-sentence__add"
        editor={({ close }) => (
          <SentenceEnvironmentProvider value={scoped}>
            <AddEditor
              additions={additions}
              close={close}
              onChoose={(kind) => {
                chosen.current = kind;
              }}
            />
          </SentenceEnvironmentProvider>
        )}
      >
        {t("add")}
      </PhraseAdd>
    </>
  );
}

function AddEditor({
  additions,
  close,
  onChoose,
}: {
  additions: readonly Addition[];
  close: () => void;
  onChoose: (kind: Kind | null) => void;
}) {
  const [chosen, setChosen] = useState<Addition | null>(null);
  // While the chosen editor shows a step header of its own, it stands in for this one.
  const [inner, setInner] = useState(0);
  const nesting = useMemo(
    () => ({
      claim: () => {
        setInner((count) => count + 1);
        return () => setInner((count) => count - 1);
      },
    }),
    [],
  );
  if (chosen === null) {
    const choices: Choice[] = additions.map((addition) => ({
      id: addition.key,
      label: addition.label,
      keywords: addition.keywords,
    }));
    return (
      <ChoiceList
        choices={choices}
        label={t("What to add")}
        searchLabel={t("Search")}
        onChoose={(choice) => {
          const addition = additions.find((candidate) => candidate.key === choice.id);
          if (!addition) return;
          onChoose(addition.kind);
          setChosen(addition);
        }}
      />
    );
  }
  return (
    <>
      {inner === 0 ? (
        <StepHeader
          title={chosen.label}
          onBack={() => {
            onChoose(null);
            setChosen(null);
          }}
        />
      ) : null}
      <StepNesting.Provider value={nesting}>{chosen.editor({ close })}</StepNesting.Provider>
    </>
  );
}

/**
 * What Add offers, in the order people reach for them: a filter, a
 * summary, a grouping, a sort, a limit (while there is none), data from
 * another table, a column of one's own, which columns to show (for a
 * question that neither summarizes nor lists them yet), and, once there is
 * a summary, a filter on its result.
 */
function additionsFor(query: StructuredQuery): Addition[] {
  const first = query.stages[0] ?? {};
  const lastStage = query.stages.length - 1;
  const last = query.stages[lastStage] ?? {};
  const summarized = (first.aggregations?.length ?? 0) > 0 || (first.breakouts?.length ?? 0) > 0;
  const additions: Addition[] = [
    {
      key: "filter",
      kind: "filter",
      label: t("Filter"),
      keywords: t("where"),
      editor: ({ close }) => <FilterEditor stage={0} close={close} />,
    },
    {
      key: "measure",
      kind: "measure",
      label: t("Summary"),
      keywords: t("measure count sum average"),
      editor: ({ close }) => <MeasureEditor stage={0} close={close} />,
    },
    {
      key: "grouping",
      kind: "grouping",
      label: t("Grouping"),
      keywords: t("group by"),
      editor: ({ close }) => <GroupingEditor stage={0} close={close} />,
    },
    {
      key: "sort",
      kind: "sort",
      label: t("Sort"),
      keywords: t("order"),
      editor: ({ close }) => <SortEditor stage={lastStage} close={close} />,
    },
  ];
  if (last.limit === undefined) {
    additions.push({
      key: "limit",
      kind: "limit",
      label: t("Row limit"),
      keywords: t("limit first rows"),
      editor: ({ close }) => <LimitEditor stage={lastStage} close={close} />,
    });
  }
  additions.push(
    {
      key: "join",
      kind: "join",
      label: t("Data from another table"),
      keywords: t("join table saved question combine"),
      editor: ({ close }) => <JoinEditor stage={0} close={close} />,
    },
    {
      key: "custom",
      kind: "custom",
      label: t("Column of your own"),
      keywords: t("custom column formula calculated expression"),
      editor: ({ close }) => <CustomColumnEditor stage={0} close={close} />,
    },
  );
  if (!summarized && query.stages.length === 1 && first.fields === undefined) {
    additions.push({
      key: "fields",
      kind: "fields",
      label: t("Which columns to show"),
      keywords: t("fields hide columns order"),
      editor: ({ close }) => <FieldsEditor stage={0} close={close} />,
    });
  }
  if (summarized) {
    additions.push({
      key: "result-filter",
      kind: "filter",
      label: t("Filter on the result"),
      keywords: t("having summary"),
      editor: ({ close }) => <ResultFilterEditor close={close} />,
    });
  }
  return additions;
}

/** One part of the sentence as a phrase, with its editor and its removal. */
function PartPhrase({
  part,
  describedBy,
}: {
  part: SentencePart;
  /** The id of the line that says what is wrong with it. */
  describedBy: string | undefined;
}) {
  const environment = useSentenceEnvironment();
  const kind = part.kind as Kind;
  const stage = part.stage ?? 0;
  const ref = part.ref;
  const words = kindWords(kind);
  const label =
    part.severity === "error"
      ? t("{kind}: {text}, has a problem", { kind: words, text: part.text })
      : part.severity === "warning"
        ? t("{kind}: {text}, has a warning", { kind: words, text: part.text })
        : t("{kind}: {text}", { kind: words, text: part.text });

  let remove: ((query: StructuredQuery) => EditResult) | undefined;
  if (ref) remove = (query) => removePart(query, ref, environment.context);
  else if (kind === "limit") remove = (query) => setLimit(query, stage, undefined);
  else if (kind === "fields")
    remove = (query) => useDefaultFields(query, stage, environment.context);
  // A step after the first left with nothing goes too: the person never hears of steps.
  const removeAll = remove && emptied(remove, stage, environment.context);

  const editor = ({ close }: { close: () => void }) => {
    const props: EditorProps = { stage, at: ref, close };
    let body: ReactNode;
    switch (kind) {
      case "measure":
        body = <MeasureEditor {...props} />;
        break;
      case "grouping":
        body = <GroupingEditor {...props} />;
        break;
      case "filter":
        body = <FilterEditor {...props} />;
        break;
      case "sort":
        body = <SortEditor {...props} />;
        break;
      case "limit":
        body = <LimitEditor {...props} />;
        break;
      case "source":
        body = <SourceEditor close={close} />;
        break;
      case "join":
        body = <JoinEditor {...props} />;
        break;
      case "custom":
        body = <CustomColumnEditor {...props} />;
        break;
      case "fields":
        body = <FieldsEditor {...props} />;
        break;
    }
    return (
      <>
        <Problems diagnostics={part.diagnostics} />
        {body}
      </>
    );
  };

  return (
    <Phrase
      kind={words}
      label={label}
      done={kind === "join"}
      className={cx(
        "question-phrase",
        `question-phrase--${kind}`,
        part.severity && `question-phrase--${part.severity}`,
      )}
      editor={editor}
      onRemove={removeAll ? () => void environment.apply(removeAll) : undefined}
      describedBy={describedBy}
    >
      {part.text}
    </Phrase>
  );
}

/** `remove`, then the step it was in when that step is the last and is left with nothing. */
function emptied(
  remove: (query: StructuredQuery) => EditResult,
  stage: number,
  context: EditContext,
): (query: StructuredQuery) => EditResult {
  return (query) => {
    const result = remove(query);
    if (result.refused !== undefined || stage === 0) return result;
    const left = result.query.stages[stage];
    if (!left || stage !== result.query.stages.length - 1 || Object.keys(left).length > 0) {
      return result;
    }
    const gone = removeStage(result.query, stage, context);
    return gone.refused !== undefined
      ? result
      : { ...gone, dropped: [...result.dropped, ...gone.dropped] };
  };
}

/**
 * Where the prompts go, by the index of the part they follow (-1: before
 * the first): only for the parts that say what a question is, a measure at
 * the start of the first stage, a grouping after its source and groupings,
 * a filter after its filters, and another filter on the result after
 * those. Sorts and the limit are offered in Add alone (docs/design.md, "The
 * question sentence"). At compact sizes the prompts fold into Add too.
 */
function promptsFor(query: StructuredQuery, parts: readonly SentencePart[]): Map<number, Prompt[]> {
  const prompts = new Map<number, Prompt[]>();
  const add = (at: number, prompt: Prompt) => prompts.set(at, [...(prompts.get(at) ?? []), prompt]);
  const first = query.stages[0] ?? {};
  const lastIndex = (test: (part: SentencePart) => boolean) => {
    let found = -1;
    parts.forEach((part, index) => {
      if (test(part)) found = index;
    });
    return found;
  };
  const inFirst = (part: SentencePart, kinds: readonly string[]) =>
    part.stage === 0 && kinds.includes(part.kind);

  const hasMeasures = (first.aggregations?.length ?? 0) > 0;
  add(hasMeasures ? lastIndex((part) => inFirst(part, ["measure"])) : -1, {
    key: "measure",
    kind: "measure",
    words: hasMeasures ? undefined : t("pick what to measure"),
    label: hasMeasures ? t("Add another measure") : t("Add a measure"),
    title: t("Measure"),
    editor: MeasureEditor,
    stage: 0,
  });

  const hasGroupings = (first.breakouts?.length ?? 0) > 0;
  const groupAt = lastIndex((part) =>
    inFirst(part, ["source", "join", "custom", "fields", "grouping"]),
  );
  add(groupAt, {
    key: "grouping",
    kind: "grouping",
    words: hasGroupings ? undefined : t("group by"),
    label: hasGroupings ? t("Add another grouping") : t("Add a grouping"),
    title: t("Group by"),
    editor: GroupingEditor,
    stage: 0,
  });

  const hasFilters = (first.filters?.length ?? 0) > 0;
  const filterAt = hasFilters ? lastIndex((part) => inFirst(part, ["filter"])) : groupAt;
  add(filterAt, {
    key: "filter",
    kind: "filter",
    words: hasFilters ? undefined : t("filter"),
    label: hasFilters ? t("Add another filter") : t("Add a filter"),
    title: t("Filter"),
    editor: FilterEditor,
    stage: 0,
  });

  if ((query.stages[1]?.filters?.length ?? 0) > 0) {
    add(
      lastIndex((part) => part.stage === 1 && part.kind === "filter"),
      {
        key: "result-filter",
        kind: "filter",
        label: t("Add another filter on the result"),
        title: t("Filter"),
        editor: FilterEditor,
        stage: 1,
      },
    );
  }

  return prompts;
}
