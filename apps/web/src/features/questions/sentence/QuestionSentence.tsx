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
  type ComponentProps,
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
  /**
   * Whether the question has a name, under which the sentence stands: it is
   * then only what the question holds, with Add. Without one the sentence
   * is the page's title, with its prompts.
   */
  named?: boolean | undefined;
  /** Applies one of the query library's edits; absent when the person may not change the question. */
  onEdit?: ((edit: QuestionEdit) => void) | undefined;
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
const COMPACT_SENTENCE = ["(max-width: 719px)", "(max-height: 479px)"] as const;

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

/** The editor of each kind of part: of the part it is given, or of one to add. */
const EDITORS: Record<Kind, (props: EditorProps) => ReactNode> = {
  measure: MeasureEditor,
  source: SourceEditor,
  join: JoinEditor,
  custom: CustomColumnEditor,
  grouping: GroupingEditor,
  filter: FilterEditor,
  sort: SortEditor,
  fields: FieldsEditor,
  limit: LimitEditor,
};

/** A quiet prompt where the grammar allows another part. */
interface Prompt {
  /** The kind of phrase it adds. */
  kind: Kind;
  /** Words shown beside the plus when there is no such part yet; the plus alone otherwise. */
  words?: string | undefined;
  label: string;
  title: string;
  stage: number;
}

/** Something Add offers, in the person's words. */
interface Addition {
  key: string;
  /** The kind of phrase it adds, which has focus once it is added. */
  kind: Kind;
  label: string;
  /** More words that find it: what an analyst would call it. */
  keywords: string;
  stage: number;
  editor: (props: EditorProps) => ReactNode;
}

/**
 * The question as a sentence, from `sentence()`: each part a phrase that
 * opens its editor in place, the words between them plain, quiet prompts
 * where the most common parts may go while the question has no name ("pick
 * what to measure", "group by", "filter"), and one Add at the end that
 * offers all that may be added. At a phone's width and at 200% zoom the
 * prompts fold into Add, and a sentence longer than a few lines shows its first lines with a
 * way to see it all. A part with a problem is marked and says what is
 * wrong in its editor; it can be removed from there or with Delete.
 * Without `onEdit`, the sentence only reads.
 */
export function QuestionSentence({
  query,
  metadata,
  asOpened,
  named = false,
  onEdit,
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
  const size = named ? (compact ? "body" : "sentence") : compact ? "title" : "display";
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
      apply: async (edit, signal, prepared) => {
        let given = prepared ?? withReadQuestions(queryClient, context);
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
        <Folded compact={compact} parts={parts.length} size={size}>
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
        </Folded>
      </div>
    );
  }

  // Under a name, and at compact sizes, what the prompts offer is in Add alone.
  const prompts = named || compact ? new Map<number, Prompt[]>() : promptsFor(query, parts);
  const focusKind = (kind: string) => {
    focusAfter.current = kind;
  };
  const add = <AddButton additions={additionsFor(query)} onApply={focusKind} />;
  return (
    <SentenceEnvironmentProvider value={environment}>
      <div className={cx("question-sentence", className)} ref={root}>
        <Folded compact={compact} parts={parts.length} size={size} after={add}>
          {(prompts.get(-1) ?? []).map((prompt) => (
            <PromptButton key={prompt.kind} prompt={prompt} onApply={focusKind} />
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
                  key={prompt.kind}
                  prompt={prompt}
                  onApply={focusKind}
                  glued={at === all.length - 1 && startsWithStop(parts[index + 1])}
                />
              ))}
            </Fragment>
          ))}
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
 * The sentence, with `after` following its last word. At compact sizes, one
 * longer than a few lines is shown by its first lines with a way to see it
 * all (a phrase focused further down shows it all too), and `after` stands
 * beside that, in a row under it.
 */
function Folded({
  compact,
  parts,
  size,
  after,
  children,
}: {
  compact: boolean;
  size: ComponentProps<typeof Sentence>["size"];
  /** How many parts the sentence has, so its length is measured again as it changes. */
  parts: number;
  after?: ReactNode;
  children: ReactNode;
}) {
  const box = useRef<HTMLDivElement>(null);
  const end = useRef<HTMLSpanElement>(null);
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
      // Whether its lines pass the ones the fold shows, measured in the sentence's own lines and
      // up to its last word: what follows that word stands elsewhere once it is long.
      const text = element.firstElementChild ?? element;
      const line = Number.parseFloat(getComputedStyle(text).lineHeight) || 0;
      if (line === 0) return setLong(false);
      const said = document.createRange();
      said.selectNodeContents(text);
      if (end.current) said.setEndBefore(end.current);
      setLong(said.getBoundingClientRect().height > FOLDED_LINES * line + 1);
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

  const whole = (
    <Sentence size={size}>
      {children}
      {after && !long ? <span ref={end}>{after}</span> : null}
    </Sentence>
  );
  if (!compact) return whole;
  return (
    <>
      <div
        ref={box}
        id={id}
        className="question-sentence__fold"
        data-folded={folded ? "" : undefined}
      >
        {whole}
      </div>
      {long ? (
        <div className="question-sentence__row">
          {after}
          <Button
            size="compact"
            variant="quiet"
            aria-expanded={open}
            aria-controls={id}
            onClick={() => setOpen(!open)}
          >
            {open ? t("Show less") : t("Show all")}
          </Button>
        </div>
      ) : null}
    </>
  );
}

/** Lets the editors in it focus, once an edit is drawn, a phrase of the kind added. */
function Adding({ onApply, children }: { onApply: () => void; children: ReactNode }) {
  const environment = useSentenceEnvironment();
  const apply: SentenceEnvironment["apply"] = (...edit) => {
    onApply();
    return environment.apply(...edit);
  };
  return (
    <SentenceEnvironmentProvider value={{ ...environment, apply }}>
      {children}
    </SentenceEnvironmentProvider>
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
  const Editor = EDITORS[prompt.kind];
  return (
    <>
      {" "}
      <PhraseAdd
        label={prompt.label}
        title={prompt.title}
        className="question-sentence__prompt"
        editor={({ close }) => (
          <Adding onApply={() => onApply(prompt.kind)}>
            <Editor stage={prompt.stage} close={close} />
          </Adding>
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
  const chosen = useRef<Kind | null>(null);
  return (
    <>
      {" "}
      <PhraseAdd
        label={t("Add to the question")}
        title={t("Add")}
        className="question-sentence__add"
        editor={({ close }) => (
          <Adding onApply={() => onApply(chosen.current ?? "any")}>
            <AddEditor
              additions={additions}
              close={close}
              onChoose={(kind) => {
                chosen.current = kind;
              }}
            />
          </Adding>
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
  const Editor = chosen.editor;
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
      <StepNesting.Provider value={nesting}>
        <Editor stage={chosen.stage} close={close} />
      </StepNesting.Provider>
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
  const offer = (kind: Kind, label: string, keywords: string, stage = 0): Addition => ({
    key: kind,
    kind,
    label,
    keywords,
    stage,
    editor: EDITORS[kind],
  });
  const additions = [
    offer("filter", t("Filter"), t("where")),
    offer("measure", t("Summary"), t("measure count sum average")),
    offer("grouping", t("Grouping"), t("group by")),
    offer("sort", t("Sort"), t("order"), lastStage),
  ];
  if (last.limit === undefined) {
    additions.push(offer("limit", t("Row limit"), t("limit first rows"), lastStage));
  }
  additions.push(
    offer("join", t("Data from another table"), t("join table saved question combine")),
    offer("custom", t("Column of your own"), t("custom column formula calculated expression")),
  );
  if (!summarized && query.stages.length === 1 && first.fields === undefined) {
    additions.push(offer("fields", t("Which columns to show"), t("fields hide columns order")));
  }
  if (summarized) {
    additions.push({
      ...offer("filter", t("Filter on the result"), t("having summary")),
      key: "result-filter",
      editor: ResultFilterEditor,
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

  const Editor = EDITORS[kind];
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
      editor={({ close }) => (
        <>
          <Problems diagnostics={part.diagnostics} />
          <Editor stage={stage} at={ref} close={close} />
        </>
      )}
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
 * question sentence").
 */
function promptsFor(query: StructuredQuery, parts: readonly SentencePart[]): Map<number, Prompt[]> {
  const prompts = new Map<number, Prompt[]>();
  const add = (at: number, prompt: Prompt) => prompts.set(at, [...(prompts.get(at) ?? []), prompt]);
  const first = query.stages[0] ?? {};
  const lastOf = (stage: number, ...kinds: SentencePart["kind"][]) =>
    parts.findLastIndex((part) => part.stage === stage && kinds.includes(part.kind));

  const hasMeasures = (first.aggregations?.length ?? 0) > 0;
  add(hasMeasures ? lastOf(0, "measure") : -1, {
    kind: "measure",
    words: hasMeasures ? undefined : t("pick what to measure"),
    label: hasMeasures ? t("Add another measure") : t("Add a measure"),
    title: t("Measure"),
    stage: 0,
  });

  const hasGroupings = (first.breakouts?.length ?? 0) > 0;
  const groupAt = lastOf(0, "source", "join", "custom", "fields", "grouping");
  add(groupAt, {
    kind: "grouping",
    words: hasGroupings ? undefined : t("group by"),
    label: hasGroupings ? t("Add another grouping") : t("Add a grouping"),
    title: t("Group by"),
    stage: 0,
  });

  const hasFilters = (first.filters?.length ?? 0) > 0;
  const filterAt = hasFilters ? lastOf(0, "filter") : groupAt;
  add(filterAt, {
    kind: "filter",
    words: hasFilters ? undefined : t("filter"),
    label: hasFilters ? t("Add another filter") : t("Add a filter"),
    title: t("Filter"),
    stage: 0,
  });

  if ((query.stages[1]?.filters?.length ?? 0) > 0) {
    add(lastOf(1, "filter"), {
      kind: "filter",
      label: t("Add another filter on the result"),
      title: t("Filter"),
      stage: 1,
    });
  }

  return prompts;
}
