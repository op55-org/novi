import type { StructuredQuery } from "@novi/core";
import {
  type EditContext,
  type EditResult,
  removePart,
  type SentencePart,
  sentence,
  setLimit,
  useDefaultFields,
} from "@novi/query";
import { Fragment, type ReactNode, useEffect, useMemo, useRef } from "react";
import { t } from "../../../i18n/index.ts";
import { cx, Phrase, PhraseAdd, Sentence } from "../../../ui/index.ts";
import type { QuestionMetadata } from "../metadata.ts";
import {
  type EditorProps,
  GroupingEditor,
  LimitEditor,
  MeasureEditor,
  Problems,
  ReadOnlyPart,
  SortEditor,
  SourceEditor,
} from "./editors.tsx";
import {
  type SentenceEnvironment,
  SentenceEnvironmentProvider,
  useSentenceEnvironment,
} from "./environment.tsx";
import { FilterEditor } from "./FilterEditor.tsx";

export interface QuestionSentenceProps {
  query: StructuredQuery;
  metadata: QuestionMetadata;
  /** Applies one of the query library's edits; absent when the person may not change the question. */
  onEdit?: ((edit: (query: StructuredQuery) => EditResult) => void) | undefined;
  /** The sentence names the page: a heading. */
  as?: "h1" | "p";
  className?: string;
  /** The report's zone, the one its answers are in: dates and times are edited in it. */
  timeZone: string;
  /**
   * The id of the line that says why the question cannot run, where its
   * answer would be: each part with a problem is described by it.
   */
  problemId?: string | undefined;
}

type Kind = Exclude<SentencePart["kind"], "text">;

/** What each kind of part is called, as the editor's title and in its accessible name. */
function kindWords(kind: Kind): string {
  switch (kind) {
    case "measure":
      return t("Measure");
    case "source":
      return t("Data");
    case "join":
      return t("Join");
    case "custom":
      return t("Custom column");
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

/**
 * The question as a sentence, from `sentence()`: each part a phrase that
 * opens its editor in place, the words between them plain, and quiet
 * prompts where another part may go ("pick what to measure", "group by",
 * "filter", "sort", "limit"). A part with a problem is marked and says
 * what is wrong in its editor; it can be removed from there or with
 * Delete. Without `onEdit`, the sentence only reads.
 */
export function QuestionSentence({
  query,
  metadata,
  onEdit,
  as = "p",
  className,
  timeZone,
  problemId,
}: QuestionSentenceProps) {
  const parts = useMemo(
    () => sentence(query, metadata.provider, { supports: metadata.supports }),
    [query, metadata],
  );
  const root = useRef<HTMLDivElement>(null);
  // The kind of phrase to focus once an edit has been drawn, when the one that had focus is gone.
  const focusAfter = useRef<string | null>(null);

  const environment = useMemo<SentenceEnvironment | null>(() => {
    if (!onEdit) return null;
    // What is offered and accepted is what the person may build on, so a choice never makes a
    // draft they may not run.
    // What is offered and accepted is what the data source can run, too.
    const context: EditContext = {
      metadata: metadata.provider,
      buildableOnly: true,
      supports: metadata.supports,
    };
    return {
      query,
      metadata,
      context,
      apply: (edit) => {
        focusAfter.current ??= "any";
        onEdit(edit);
      },
      timeZone,
    };
  }, [query, metadata, onEdit, timeZone]);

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
        <Sentence as={as}>
          {parts.map((part, index) =>
            part.kind === "text" ? (
              <span key={index}> {part.text} </span>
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
      </div>
    );
  }

  const prompts = promptsFor(query, parts);
  const focusKind = (kind: string) => {
    focusAfter.current = kind;
  };
  return (
    <SentenceEnvironmentProvider value={environment}>
      <div className={cx("question-sentence", className)} ref={root}>
        <Sentence as={as}>
          {(prompts.get(-1) ?? []).map((prompt) => (
            <PromptButton key={prompt.key} prompt={prompt} onApply={focusKind} />
          ))}
          {parts.map((part, index) => (
            <Fragment key={`${part.path ?? "text"}-${index}`}>
              {part.kind === "text" ? (
                <> {part.text} </>
              ) : (
                <PartPhrase
                  part={part}
                  describedBy={part.severity === "error" ? problemId : undefined}
                />
              )}
              {(prompts.get(index) ?? []).map((prompt) => (
                <PromptButton key={prompt.key} prompt={prompt} onApply={focusKind} />
              ))}
            </Fragment>
          ))}
        </Sentence>
      </div>
    </SentenceEnvironmentProvider>
  );
}

function PromptButton({ prompt, onApply }: { prompt: Prompt; onApply: (kind: string) => void }) {
  const environment = useSentenceEnvironment();
  const Editor = prompt.editor;
  // The editor applies through this, so focus goes to the phrase it adds.
  const scoped = useMemo<SentenceEnvironment>(
    () => ({
      ...environment,
      apply: (edit) => {
        onApply(prompt.kind);
        environment.apply(edit);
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
        {prompt.words}
      </PhraseAdd>{" "}
    </>
  );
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
      default:
        body = <ReadOnlyPart text={part.text} removable={remove !== undefined} />;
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
      done={kind === "join" || kind === "custom" || kind === "fields"}
      className={cx(
        "question-phrase",
        `question-phrase--${kind}`,
        part.severity && `question-phrase--${part.severity}`,
      )}
      editor={editor}
      onRemove={remove ? () => environment.apply(remove) : undefined}
      describedBy={describedBy}
    >
      {part.text}
    </Phrase>
  );
}

/**
 * Where the prompts go, by the index of the part they follow (-1: before
 * the first): a measure at the start of the first stage, a grouping after
 * its source and groupings, a filter after its filters, and a sort and a
 * limit at the end of the last stage.
 */
function promptsFor(query: StructuredQuery, parts: readonly SentencePart[]): Map<number, Prompt[]> {
  const prompts = new Map<number, Prompt[]>();
  const add = (at: number, prompt: Prompt) => prompts.set(at, [...(prompts.get(at) ?? []), prompt]);
  const first = query.stages[0] ?? {};
  const lastStage = query.stages.length - 1;
  const last = query.stages[lastStage] ?? {};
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

  const end = parts.length - 1;
  const hasSorts = (last.orderBy?.length ?? 0) > 0;
  const sortAt = hasSorts
    ? lastIndex((part) => part.kind === "sort" && part.stage === lastStage)
    : end;
  add(sortAt, {
    key: "sort",
    kind: "sort",
    words: hasSorts ? undefined : t("sort"),
    label: hasSorts ? t("Add another sort") : t("Add a sort"),
    title: t("Sort"),
    editor: SortEditor,
    stage: lastStage,
  });
  if (last.limit === undefined) {
    add(end, {
      key: "limit",
      kind: "limit",
      words: t("limit"),
      label: t("Limit the rows"),
      title: t("Row limit"),
      editor: LimitEditor,
      stage: lastStage,
    });
  }
  return prompts;
}
