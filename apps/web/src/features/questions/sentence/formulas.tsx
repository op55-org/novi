import { type BaseType, type NamedExpr, typeFamily } from "@novi/core";
import {
  addAggregation,
  addCustomColumn,
  type EditResult,
  type FormulaCompletion,
  type FormulaProblem,
  type FormulaReading,
  type FormulaTarget,
  formulaCompletions,
  formulaOf,
  humanize,
  partAt,
  readFormula,
  replacePart,
} from "@novi/query";
import {
  type FormEvent,
  type KeyboardEvent,
  type ReactNode,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { t } from "../../../i18n/index.ts";
import { Button, cx, Field, TextField } from "../../../ui/index.ts";
import { useSettled } from "../sources.ts";
import { type EditorProps, StepHeader } from "./editors.tsx";
import { ColumnIcon, useSentenceEnvironment } from "./environment.tsx";

/**
 * Formulas in the sentence: a column of one's own (a name and a formula),
 * and a summary by formula ("Sum of Total / Count of rows"). The query
 * library reads and writes the formula's text (`readFormula`,
 * `formulaOf`), offers what may be written (`formulaCompletions`), and
 * says what is wrong with it; this page draws it.
 */

/** How long typing must stop before what is wrong is said, in milliseconds. */
const SETTLE_MS = 400;

/** What a formula gives, in words; nothing for values of no known kind. */
function typeWords(type: BaseType | undefined): string | undefined {
  if (type === undefined || type === "unknown") return undefined;
  switch (typeFamily(type)) {
    case "number":
      return t("Gives a number");
    case "string":
      return t("Gives text");
    case "temporal":
      return t("Gives a date or time");
    case "boolean":
      return t("Gives true or false");
    default:
      return undefined;
  }
}

/** A formula as it is typed, and what it comes to once typing stops or the person applies it. */
function useFormula(target: FormulaTarget, initial: string) {
  const env = useSentenceEnvironment();
  const [text, setText] = useState(initial);
  // Applying says what is wrong at once, whether or not typing has stopped.
  const [tried, setTried] = useState(false);
  const settled = useSettled(text, SETTLE_MS);
  const read = (formula: string): FormulaReading | undefined =>
    formula.trim() === "" ? undefined : readFormula(env.query, target, formula, env.context);
  const shownText = tried ? text : settled;
  const shown = useMemo(() => read(shownText), [shownText, env.query, env.context]);
  return {
    text,
    setText: (next: string) => {
      setText(next);
      setTried(false);
    },
    /** What is said under the field: of the text as it stood when typing stopped, or when applied. */
    shown: shownText === text ? shown : undefined,
    /** Reads the text as it is now, and says what is wrong with it from now on. */
    now: () => {
      setTried(true);
      return read(text);
    },
  };
}

export interface FormulaFieldProps {
  target: FormulaTarget;
  label: string;
  text: string;
  onText: (text: string) => void;
  /** What the text came to, to mark and say; undefined while typing. */
  reading: FormulaReading | undefined;
  /** Enter, with no completion offered: apply. */
  onEnter: () => void;
  autoFocus?: boolean;
}

/**
 * A formula's text, as a field: typing a word or a bracket offers the
 * columns and functions that match it (arrows and Enter or Tab choose one,
 * Escape puts the list away, Ctrl+Space asks for it); once typing stops,
 * each problem is marked where it is in the text and said under it.
 */
export function FormulaField({
  target,
  label,
  text,
  onText,
  reading,
  onEnter,
  autoFocus,
}: FormulaFieldProps) {
  const env = useSentenceEnvironment();
  const area = useRef<HTMLTextAreaElement>(null);
  const mirror = useRef<HTMLDivElement>(null);
  const listId = useId();
  const problemsId = useId();
  const fieldId = useId();
  const [cursor, setCursor] = useState(text.length);
  const [offering, setOffering] = useState(false);
  const [active, setActive] = useState(0);
  const placeCursor = useRef<number | null>(null);

  const completions = useMemo(
    () =>
      offering ? formulaCompletions(env.query, target, text, cursor, env.context).slice(0, 60) : [],
    [offering, env.query, env.context, target, text, cursor],
  );
  const shown = offering && completions.length > 0;
  useEffect(() => setActive(0), [completions]);

  // While the list is open, Escape puts it away and leaves the editor open. The popover hears
  // Escape on the document as it goes down to the field, so the window, which hears it first,
  // marks it as handled.
  useEffect(() => {
    if (!shown) return;
    const keep = (event: globalThis.KeyboardEvent) => {
      if (event.key === "Escape" && event.target === area.current) event.preventDefault();
    };
    window.addEventListener("keydown", keep, { capture: true });
    return () => window.removeEventListener("keydown", keep, { capture: true });
  }, [shown]);

  // After a completion is written, the cursor goes after it.
  useLayoutEffect(() => {
    const at = placeCursor.current;
    if (at === null || !area.current) return;
    placeCursor.current = null;
    area.current.setSelectionRange(at, at);
    setCursor(at);
  });

  const accept = (completion: FormulaCompletion) => {
    const next = text.slice(0, completion.from) + completion.insert + text.slice(completion.to);
    placeCursor.current = completion.from + completion.insert.length;
    setOffering(false);
    onText(next);
  };

  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key === " " && event.ctrlKey) {
      event.preventDefault();
      setOffering(true);
      return;
    }
    if (shown) {
      if (event.key === "ArrowDown" || event.key === "ArrowUp") {
        event.preventDefault();
        const step = event.key === "ArrowDown" ? 1 : -1;
        setActive((index) => (index + step + completions.length) % completions.length);
        return;
      }
      if (event.key === "Enter" || event.key === "Tab") {
        const chosen = completions[active];
        if (chosen) {
          event.preventDefault();
          accept(chosen);
          return;
        }
      }
      if (event.key === "Escape") {
        // The list goes; the editor stays open.
        event.stopPropagation();
        setOffering(false);
        return;
      }
    }
    if (event.key === "Enter" && !event.shiftKey) {
      event.preventDefault();
      onEnter();
    }
  };

  const errors = reading?.problems ?? [];
  const marked = errors.length > 0;
  // The mirror behind the field scrolls with it, so marks stay under their words.
  const follow = () => {
    if (mirror.current && area.current) mirror.current.scrollTop = area.current.scrollTop;
  };

  return (
    <div className="ui-field question-formula">
      <label className="ui-field__label" htmlFor={fieldId}>
        {label}
      </label>
      <div className="question-formula__box">
        <div className="question-formula__mirror" ref={mirror} aria-hidden>
          {marks(text, errors)}
          {"​"}
        </div>
        <textarea
          ref={area}
          id={fieldId}
          className="question-formula__input"
          role="combobox"
          aria-expanded={shown}
          aria-controls={listId}
          aria-autocomplete="list"
          aria-activedescendant={shown ? `${listId}-${active}` : undefined}
          aria-invalid={reading !== undefined && hasErrorsIn(errors) ? true : undefined}
          aria-describedby={marked ? problemsId : undefined}
          value={text}
          rows={2}
          spellCheck={false}
          autoComplete="off"
          autoCapitalize="off"
          // biome-ignore lint/a11y/noAutofocus: the editor opens to write its formula.
          autoFocus={autoFocus}
          onChange={(event) => {
            const at = event.target.selectionStart;
            onText(event.target.value);
            setCursor(at);
            // A word or a bracket being typed asks for what matches it.
            const typed = event.target.value.slice(0, at);
            setOffering(/[A-Za-z_[]$/.test(typed) || /\[[^\]]*$/.test(typed));
          }}
          onSelect={(event) => setCursor(event.currentTarget.selectionStart)}
          onScroll={follow}
          onKeyDown={onKeyDown}
          onBlur={() => setOffering(false)}
        />
      </div>
      <div
        className="ui-listbox question-formula__list"
        role="listbox"
        id={listId}
        aria-label={t("Columns and functions")}
        hidden={!shown}
      >
        {completions.map((completion, index) => (
          // biome-ignore lint/a11y: an option the field drives through aria-activedescendant; focus stays in the field.
          <div
            key={`${completion.kind}-${completion.label}`}
            id={`${listId}-${index}`}
            role="option"
            className="ui-item"
            aria-selected={index === active}
            data-active={index === active ? "true" : undefined}
            onMouseDown={(event) => event.preventDefault()}
            onMouseMove={() => setActive(index)}
            onClick={() => accept(completion)}
          >
            {completion.kind === "column" ? (
              <ColumnIcon baseType={completion.baseType ?? "unknown"} />
            ) : null}
            <span className="ui-item__label">
              {completion.label}
              {completion.detail ? (
                <span className="ui-item__description">{completion.detail}</span>
              ) : null}
            </span>
          </div>
        ))}
      </div>
      {marked ? (
        <ul className="question-problems" id={problemsId} aria-label={t("Problems")}>
          {errors.map((problem, index) => (
            <li key={`${problem.from}-${index}`} data-severity={problem.severity}>
              <span className="question-problems__kind">
                {problem.severity === "error" ? t("Error:") : t("Warning:")}
              </span>{" "}
              {snippet(text, problem)}
              {problem.message}
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  );
}

const hasErrorsIn = (problems: readonly FormulaProblem[]) =>
  problems.some((problem) => problem.severity === "error");

/** The text with each problem's place marked, for the mirror behind the field. */
function marks(text: string, problems: readonly FormulaProblem[]): ReactNode[] {
  const spans = problems
    .filter((problem) => problem.severity === "error")
    .map((problem) => ({
      from: Math.min(problem.from, text.length),
      // A problem at the end (a value missing) marks the place after the last character.
      to: Math.max(Math.min(problem.to, text.length), Math.min(problem.from, text.length)),
    }))
    .sort((a, b) => a.from - b.from);
  const out: ReactNode[] = [];
  let at = 0;
  spans.forEach((span, index) => {
    if (span.from < at) return;
    out.push(text.slice(at, span.from));
    out.push(
      <mark
        key={index}
        className={cx(
          "question-formula__mark",
          span.to === span.from && "question-formula__mark--gap",
        )}
      >
        {text.slice(span.from, span.to)}
      </mark>,
    );
    at = span.to;
  });
  out.push(text.slice(at));
  return out;
}

/** The words a problem is about, quoted before its message, where they are a short part of the formula. */
function snippet(text: string, problem: FormulaProblem): ReactNode {
  const words = text.slice(problem.from, problem.to).trim();
  if (words === "" || words === text.trim() || words.length > 40) return null;
  return (
    <>
      <code className="question-problems__code">{words}</code>{" "}
    </>
  );
}

/** What is said under a formula: its kind of result, when it has no error. */
function TypeLine({ reading }: { reading: FormulaReading | undefined }) {
  const words = reading && !hasErrorsIn(reading.problems) ? typeWords(reading.type) : undefined;
  return words ? <p className="question-formula__type">{words}</p> : null;
}

/** A refusal of the edit, or why the form cannot apply, in a line. */
function Refusal({ children }: { children: ReactNode }) {
  if (!children) return null;
  return (
    <p className="question-filter__error" role="alert">
      {children}
    </p>
  );
}

/**
 * Applies `edit` when the library makes it; otherwise returns why not,
 * for the form to say while it stays open.
 */
function applied(
  env: ReturnType<typeof useSentenceEnvironment>,
  edit: (query: typeof env.query) => EditResult,
): string | undefined {
  const result = edit(env.query);
  if (result.refused !== undefined) return result.refused;
  env.apply(edit);
  return undefined;
}

// -- A column of one's own ------------------------------------------------------------

/** A column of one's own: a name, and a formula over the columns before it. */
export function CustomColumnEditor({ stage, at, close }: EditorProps) {
  const env = useSentenceEnvironment();
  const current = at ? (partAt(env.query, at) as NamedExpr | undefined) : undefined;
  const target = useMemo<FormulaTarget>(
    () => ({ stage, clause: "custom", index: current ? at?.index : undefined }),
    [stage, at, current],
  );
  const [name, setName] = useState(current ? (current.displayName ?? humanize(current.name)) : "");
  const formula = useFormula(
    target,
    current ? formulaOf(env.query, target, current.expr, env.context) : "",
  );
  const [problem, setProblem] = useState<string | undefined>();

  const submit = (event?: FormEvent) => {
    event?.preventDefault();
    const reading = formula.now();
    const trimmed = name.trim();
    if (trimmed === "") {
      setProblem(t("Name the column."));
      return;
    }
    if (!reading?.expr || hasErrorsIn(reading.problems)) {
      setProblem(reading === undefined ? t("Write a formula.") : undefined);
      return;
    }
    const expr = reading.expr;
    const refused = applied(env, (query) =>
      at && current
        ? replacePart(query, at, { name: current.name, expr, displayName: trimmed }, env.context)
        : addCustomColumn(query, stage, expr, trimmed, env.context),
    );
    if (refused) setProblem(refused);
    else close();
  };

  return (
    <form className="question-formula-form" onSubmit={submit} noValidate>
      <Field label={t("Name")}>
        <TextField
          size="compact"
          value={name}
          onChange={(event) => {
            setName(event.target.value);
            setProblem(undefined);
          }}
          autoFocus={!current}
        />
      </Field>
      <FormulaField
        target={target}
        label={t("Formula")}
        text={formula.text}
        onText={(text) => {
          formula.setText(text);
          setProblem(undefined);
        }}
        reading={formula.shown}
        onEnter={submit}
        autoFocus={current !== undefined}
      />
      <TypeLine reading={formula.shown} />
      <Refusal>{problem}</Refusal>
      <div className="question-filter__actions">
        <Button type="submit" variant="primary" size="compact">
          {current ? t("Update column") : t("Add column")}
        </Button>
      </div>
    </form>
  );
}

// -- A summary by formula -----------------------------------------------------------------

/**
 * A summary by formula: "Sum of Total / Count of rows". Its name is
 * optional; without one it reads as its formula does in words.
 */
export function MeasureFormula({
  stage,
  at,
  close,
  onBack,
}: EditorProps & { onBack?: (() => void) | undefined }) {
  const env = useSentenceEnvironment();
  const current = at ? (partAt(env.query, at) as NamedExpr | undefined) : undefined;
  const target = useMemo<FormulaTarget>(
    () => ({ stage, clause: "aggregations", index: current ? at?.index : undefined }),
    [stage, at, current],
  );
  const [name, setName] = useState(current?.displayName ?? "");
  const formula = useFormula(
    target,
    current ? formulaOf(env.query, target, current.expr, env.context) : "",
  );
  const [problem, setProblem] = useState<string | undefined>();

  const submit = (event?: FormEvent) => {
    event?.preventDefault();
    const reading = formula.now();
    if (!reading?.expr || hasErrorsIn(reading.problems)) {
      setProblem(reading === undefined ? t("Write a formula.") : undefined);
      return;
    }
    const expr = reading.expr;
    const displayName = name.trim() === "" ? undefined : name.trim();
    const refused = applied(env, (query) =>
      at && current
        ? replacePart(query, at, { name: current.name, expr, displayName }, env.context)
        : addAggregation(query, stage, expr, env.context, displayName),
    );
    if (refused) setProblem(refused);
    else close();
  };

  return (
    <>
      {onBack ? <StepHeader title={t("Formula")} onBack={onBack} /> : null}
      <form className="question-formula-form" onSubmit={submit} noValidate>
        <FormulaField
          target={target}
          label={t("Formula")}
          text={formula.text}
          onText={(text) => {
            formula.setText(text);
            setProblem(undefined);
          }}
          reading={formula.shown}
          onEnter={submit}
          autoFocus
        />
        <TypeLine reading={formula.shown} />
        <Field label={t("Name")} optional>
          <TextField
            size="compact"
            placeholder={t("As the formula reads")}
            value={name}
            onChange={(event) => setName(event.target.value)}
          />
        </Field>
        <Refusal>{problem}</Refusal>
        <div className="question-filter__actions">
          <Button type="submit" variant="primary" size="compact">
            {current ? t("Update summary") : t("Add summary")}
          </Button>
        </div>
      </form>
    </>
  );
}
