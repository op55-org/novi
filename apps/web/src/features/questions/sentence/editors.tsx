import type { Expr, NamedExpr, OrderBy, Source, SourceQuestion, StructuredQuery } from "@novi/core";
import {
  addAggregation,
  addBreakout,
  addOrderBy,
  type Diagnostic,
  groupingColumns,
  groupingsFor,
  isAutomatic,
  type ListingOptions,
  type MeasureChoice,
  measureColumns,
  measureExpr,
  measuresFor,
  type PartRef,
  partAt,
  replacePart,
  resolve,
  type ScopeEntry,
  sameExpr,
  scope,
  setLimit,
  setSource,
  underlyingColumn,
  unitNow,
  unitsTaken,
  unitWord,
  wholeMeasures,
} from "@novi/query";
import { useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { ArrowDownWideNarrow, ArrowUpNarrowWide, ChevronLeft, ChevronRight } from "lucide-react";
import {
  createContext,
  type FormEvent,
  useCallback,
  useContext,
  useLayoutEffect,
  useMemo,
  useState,
} from "react";
import { useAttempts } from "../../../app/saving.tsx";
import { t } from "../../../i18n/index.ts";
import {
  Button,
  IconButton,
  Link,
  matches,
  matchesAny,
  NumberField,
  SegmentedControl,
} from "../../../ui/index.ts";
import { DataList, type DataOption } from "../DataList.tsx";
import { withTables } from "../metadata.ts";
import { readOpening } from "../opening.ts";
import { isWithheld, sourceFailure, useReadQuestion } from "../sources.ts";
import { builtFor } from "../start.ts";
import { type Choice, ChoiceList } from "./ChoiceList.tsx";
import { columnChoices, entryOf, useListing, useSentenceEnvironment } from "./environment.tsx";
import { MeasureFormula } from "./formulas.tsx";

/**
 * The editors of the sentence's parts: each edits its part alone, with the
 * query library's edits, from the columns `scope` offers at its point.
 */

export interface EditorProps {
  /** The stage the part is in, or is added to. */
  stage: number;
  /** The part being changed; absent when one is being added. */
  at?: PartRef | undefined;
  close: () => void;
}

/**
 * What is wrong with a part, in the words the query library gives, errors
 * first. Words alone: each says what kind it is, so the tint is not the
 * only sign.
 */
export function Problems({ diagnostics }: { diagnostics: readonly Diagnostic[] }) {
  if (diagnostics.length === 0) return null;
  return (
    <ul className="question-problems" aria-label={t("Problems")}>
      {diagnostics.map((diagnostic, index) => (
        <li key={`${diagnostic.path}-${index}`} data-severity={diagnostic.severity}>
          <span className="question-problems__kind">
            {diagnostic.severity === "error" ? t("Error:") : t("Warning:")}
          </span>{" "}
          {diagnostic.message}
        </li>
      ))}
    </ul>
  );
}

/**
 * Lets the step headers of an editor shown inside another's step (one of
 * Add's) take the place of that one's header, so one way back shows at a
 * time.
 */
export const StepNesting = createContext<{ claim: () => () => void } | null>(null);

/** The top of a second step: what was chosen, and the way back. */
export function StepHeader({ title, onBack }: { title: string; onBack: () => void }) {
  const nesting = useContext(StepNesting);
  useLayoutEffect(() => nesting?.claim(), [nesting]);
  return (
    <div className="question-step">
      <IconButton
        size="compact"
        variant="quiet"
        label={t("Back")}
        icon={<ChevronLeft />}
        onClick={onBack}
      />
      <span className="question-step__title">{title}</span>
    </div>
  );
}

/** In place of a saved question chosen as data whose columns cannot be read: why, and the way to it. */
export function ColumnsUnknown({
  question: { id, name, native },
  onBack,
}: {
  question: SourceQuestion;
  onBack: () => void;
}) {
  return (
    <>
      <StepHeader title={name} onBack={onBack} />
      <p className="question-editor__note">
        {native
          ? t(
              "“{name}” is written in SQL and has not been run since its SQL changed. Run it, then choose it here.",
              { name },
            )
          : t(
              "“{name}” has used up its column names. Save it as a new question, then choose that one here.",
              { name },
            )}
      </p>
      <Link to="/question/$id" params={{ id }}>
        {t("Open “{name}”", { name })}
      </Link>
    </>
  );
}

const asExpr = (ref: ScopeEntry["ref"]): Expr | undefined =>
  ref.type === "output" ? undefined : ref;

// -- Measures -----------------------------------------------------------------

/** The id of the list's last summary, which is written as a formula. */
const FORMULA = "\u0000formula";

/** Begins the id of a summary with its column, which its place among them ends. */
const WHOLE = "\u0000whole:";

/** Whether a measure is one the list of summaries makes: a summary of the rows, or of one column. */
export function simpleMeasure(
  query: StructuredQuery,
  at: PartRef | undefined,
  options: ListingOptions,
): boolean {
  if (!at) return true;
  const expr = (partAt(query, at) as NamedExpr | undefined)?.expr;
  if (expr?.type !== "call" || expr.options !== undefined) return false;
  const choice = measuresFor(undefined, options).find((measure) => measure.fn === expr.fn);
  if (!choice) return false;
  if (!choice.needsColumn) return expr.args.length === 0;
  const [arg, ...rest] = expr.args;
  return rest.length === 0 && (arg?.type === "column" || arg?.type === "custom");
}

/**
 * A measure: "Count of rows", or a summary and then the column it
 * summarizes. Two choices make "Sum of Total"; typing "total" finds it
 * whole.
 */
export function MeasureEditor({ stage, at, close }: EditorProps) {
  const env = useSentenceEnvironment();
  const groups = useMemo(
    () => scope(env.query, stage, "aggregations", env.metadata.provider, env.context),
    [env.query, stage, env.metadata, env.context],
  );
  const current = at ? (partAt(env.query, at) as NamedExpr | undefined) : undefined;
  const currentCall = current?.expr.type === "call" ? current.expr : undefined;
  const [summary, setSummary] = useState<MeasureChoice | null>(null);
  const listing = useListing(stage);
  const measures = useMemo(() => measuresFor(undefined, listing), [listing]);
  // Each summary of each column, by its place: what a search that names a column finds.
  const whole = useMemo(() => wholeMeasures(groups, listing), [groups, listing]);
  const found = useCallback(
    (search: string): Choice[] =>
      whole.flatMap(({ label, column }, index) =>
        matches(`${label} ${column}`, search) && matchesAny(column, search)
          ? [{ id: `${WHOLE}${index}`, label }]
          : [],
      ),
    [whole],
  );
  // A measure the list does not make ("Sum of Total / Count") is changed as its formula.
  const [formula, setFormula] = useState(() => !simpleMeasure(env.query, at, listing));

  const commit = (expr: Expr) => {
    env.apply((query) =>
      at && current
        ? replacePart(query, at, { name: current.name, expr }, env.context)
        : addAggregation(query, stage, expr, env.context),
    );
    close();
  };

  if (formula) {
    return (
      <MeasureFormula
        stage={stage}
        at={at}
        close={close}
        onBack={simpleMeasure(env.query, at, listing) ? () => setFormula(false) : undefined}
      />
    );
  }

  if (summary === null) {
    const choices: Choice[] = measures.map((measure) => ({
      id: measure.fn,
      label: measure.displayName,
      selected:
        currentCall?.fn === measure.fn &&
        (measure.needsColumn ? currentCall.args.length > 0 : currentCall.args.length === 0),
      end: measure.needsColumn ? <ChevronRight aria-hidden /> : undefined,
    }));
    choices.push({
      id: FORMULA,
      label: t("Formula"),
      keywords: t("custom expression calculated"),
      end: <ChevronRight aria-hidden />,
    });
    return (
      <ChoiceList
        choices={choices}
        found={found}
        label={t("Summaries")}
        searchLabel={t("Search summaries and columns")}
        onChoose={(choice) => {
          const measured = choice.id.startsWith(WHOLE)
            ? whole[Number(choice.id.slice(WHOLE.length))]
            : undefined;
          if (measured) {
            commit(measured.expr);
            return;
          }
          if (choice.id === FORMULA) {
            setFormula(true);
            return;
          }
          const measure = measures.find((candidate) => candidate.fn === choice.id);
          if (!measure) return;
          if (measure.needsColumn) setSummary(measure);
          else commit(measureExpr(measure));
        }}
      />
    );
  }

  const choices = columnChoices(measureColumns(summary, groups, listing), {
    selected: (entry) => currentCall?.fn === summary.fn && sameExpr(currentCall.args[0], entry.ref),
  });
  return (
    <>
      <StepHeader
        title={t("{summary} of…", { summary: summary.displayName })}
        onBack={() => setSummary(null)}
      />
      <ChoiceList
        key={summary.fn}
        choices={choices}
        label={t("Columns")}
        searchLabel={t("Search columns")}
        emptyText={t("No column here can be summarized this way.")}
        onChoose={(choice) => {
          const entry = entryOf(groups, choice.id);
          const ref = entry ? asExpr(entry.ref) : undefined;
          if (ref) commit(measureExpr(summary, ref));
        }}
      />
    </>
  );
}

// -- Groupings ------------------------------------------------------------------

/**
 * A grouping: a column, and for a time its unit (a sensible one first) or
 * for a number its bins. Columns are listed by where they come from,
 * through the source's keys too.
 */
export function GroupingEditor({ stage, at, close }: EditorProps) {
  const env = useSentenceEnvironment();
  const listing = useListing(stage);
  const groups = useMemo(
    () => scope(env.query, stage, "breakouts", env.metadata.provider, env.context),
    [env.query, stage, env.metadata, env.context],
  );
  const current = at ? (partAt(env.query, at) as NamedExpr | undefined) : undefined;
  const currentColumn = useMemo(() => {
    if (!at) return undefined;
    const resolved = resolve(env.query, env.metadata.provider, env.context).stages[at.stage]
      ?.breakouts[at.index];
    const column = resolved ? underlyingColumn(resolved.expr) : undefined;
    if (!column) return undefined;
    for (const group of groups) {
      const found = group.columns.find((entry) => sameExpr(entry.ref, column.ref));
      if (found) return found;
    }
    return undefined;
  }, [at, env.query, env.metadata, groups]);

  const choicesFor = (entry: ScopeEntry) => {
    const ref = asExpr(entry.ref);
    if (!ref) return [];
    return groupingsFor(
      { ref, baseType: entry.baseType, semanticType: entry.semanticType },
      listing,
    );
  };
  const [column, setColumn] = useState<ScopeEntry | null>(() =>
    currentColumn && choicesFor(currentColumn).length > 1 ? currentColumn : null,
  );

  /**
   * The unit leaving it to Novi comes to: the one the answer on screen
   * took, for the very grouping it was asked, else the one a run would
   * take, where the page holds all that decides it, else none. Shown beside
   * the choice, not in the words a search reads: typing "Month" finds the
   * month.
   */
  const automaticUnitOf = (expr: Expr) => {
    if (!isAutomatic(expr)) return undefined;
    const { provider } = env.metadata;
    const answered =
      at && current && sameExpr(current.expr, expr)
        ? unitsTaken(resolve(env.query, provider, env.context), env.answer)(at)
        : undefined;
    return answered ?? unitNow(env.query, { stage, index: at?.index }, expr, provider, env.context);
  };

  const commit = (expr: Expr) => {
    env.apply((query) =>
      at && current
        ? replacePart(query, at, { name: current.name, expr }, env.context)
        : addBreakout(query, stage, expr, env.context),
    );
    close();
  };

  if (column === null) {
    const choices = columnChoices(groupingColumns(groups), {
      selected: (entry) => currentColumn !== undefined && sameExpr(entry.ref, currentColumn.ref),
      end: (entry) => {
        const options = choicesFor(entry);
        if (options.length < 2) return undefined;
        // A time says how its unit is chosen; a number only that more choices follow.
        const preferred = options.find((option) => option.preferred);
        return (
          <>
            {preferred?.kind === "time" ? preferred.label : null}
            <ChevronRight aria-hidden />
          </>
        );
      },
    });
    return (
      <ChoiceList
        choices={choices}
        label={t("Columns")}
        searchLabel={t("Search columns")}
        onChoose={(choice) => {
          const entry = entryOf(groups, choice.id);
          if (!entry) return;
          const options = choicesFor(entry);
          if (options.length > 1) setColumn(entry);
          else if (options[0]) commit(options[0].expr);
        }}
      />
    );
  }

  const options = choicesFor(column);
  const preferred = options.findIndex((option) => option.preferred);
  const choices: Choice[] = options.map((option, index) => {
    const unit = automaticUnitOf(option.expr);
    return {
      id: String(index),
      label: option.label,
      description: option.preferred ? t("Suggested") : undefined,
      selected: current !== undefined && sameExpr(current.expr, option.expr),
      end: unit && unitWord(unit),
    };
  });
  return (
    <>
      <StepHeader title={column.label} onBack={() => setColumn(null)} />
      <ChoiceList
        choices={choices}
        label={t("Group by")}
        searchLabel={t("Search")}
        initialId={choices.find((choice) => choice.selected)?.id ?? String(Math.max(preferred, 0))}
        onChoose={(choice) => {
          const option = options[Number(choice.id)];
          if (option) commit(option.expr);
        }}
      />
    </>
  );
}

// -- Sorts ----------------------------------------------------------------------

/** A sort: a column (a grouping or summary, when the step summarizes), and a direction. */
export function SortEditor({ stage, at, close }: EditorProps) {
  const env = useSentenceEnvironment();
  const groups = useMemo(
    () => scope(env.query, stage, "orderBy", env.metadata.provider, env.context),
    [env.query, stage, env.metadata, env.context],
  );
  const current = at ? (partAt(env.query, at) as OrderBy | undefined) : undefined;
  const summarized = groups.some((group) => group.kind === "output");
  const [direction, setDirection] = useState<"asc" | "desc">(
    current?.direction ?? (summarized ? "desc" : "asc"),
  );

  const commit = (by: OrderBy["by"], dir: "asc" | "desc") => {
    env.apply((query) =>
      at
        ? replacePart(query, at, { by, direction: dir }, env.context)
        : addOrderBy(query, stage, by, dir, env.context),
    );
    close();
  };

  const choices = columnChoices(groups, {
    selected: (entry) => current !== undefined && sameExpr(current.by, entry.ref),
  });
  return (
    <>
      <SegmentedControl
        className="question-sort__direction"
        label={t("Direction")}
        size="compact"
        value={direction}
        onValueChange={(value) => {
          const next = value === "desc" ? "desc" : "asc";
          setDirection(next);
          if (current) commit(current.by, next);
        }}
        options={[
          { value: "asc", label: t("Ascending"), icon: <ArrowUpNarrowWide aria-hidden /> },
          { value: "desc", label: t("Descending"), icon: <ArrowDownWideNarrow aria-hidden /> },
        ]}
      />
      <ChoiceList
        choices={choices}
        label={t("Columns")}
        searchLabel={t("Search columns")}
        onChoose={(choice) => {
          const entry = entryOf(groups, choice.id);
          if (entry) commit(entry.ref, direction);
        }}
      />
    </>
  );
}

// -- The limit --------------------------------------------------------------------

const LIMITS = [10, 100, 1000];

/** How many rows the question returns, at most. */
export function LimitEditor({ stage, close }: EditorProps) {
  const env = useSentenceEnvironment();
  const current = env.query.stages[stage]?.limit;
  const [value, setValue] = useState(current ?? 10);
  const commit = (limit: number) => {
    env.apply((query) => setLimit(query, stage, limit));
    close();
  };
  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (value >= 1) commit(value);
  };
  return (
    <form className="question-limit" onSubmit={submit}>
      <div className="question-limit__presets">
        {LIMITS.map((limit) => (
          <Button
            key={limit}
            size="compact"
            variant={current === limit ? "secondary" : "quiet"}
            aria-pressed={current === limit}
            onClick={() => commit(limit)}
          >
            {t("{count} rows", { count: limit })}
          </Button>
        ))}
      </div>
      <div className="question-limit__custom">
        <NumberField
          aria-label={t("Number of rows")}
          size="compact"
          value={value}
          onValueChange={setValue}
          min={1}
          max={1_000_000}
          integer
          needed
          autoFocus
        />
        <Button type="submit" variant="primary" size="compact" disabled={value < 1}>
          {current === undefined ? t("Add limit") : t("Update limit")}
        </Button>
      </div>
    </form>
  );
}

// -- The source -------------------------------------------------------------------

/**
 * The data the question reads: another of the data source's tables, a
 * saved question of it, or other data altogether.
 */
export function SourceEditor({ close }: { close: () => void }) {
  const env = useSentenceEnvironment();
  const navigate = useNavigate();
  const readQuestion = useReadQuestion();
  const queryClient = useQueryClient();
  const attempts = useAttempts();
  const source = env.query.source;
  const [unknown, setUnknown] = useState<SourceQuestion | null>(null);
  // Why a choice was not made, and the choice, where making it again may work.
  const [problem, setProblem] = useState<{ text: string; retry?: DataOption } | undefined>();
  // The choice being opened: its tables are read before the question changes.
  const [working, setWorking] = useState<DataOption | undefined>();

  const choose = async (option: DataOption) => {
    if (option.kind === "question" && !option.question.columnsKnown) {
      setUnknown(option.question);
      return;
    }
    const attempt = attempts.start();
    setProblem(undefined);
    setWorking(option);
    const name = option.kind === "table" ? option.table.name : option.question.name;
    try {
      let next: Source;
      if (option.kind === "table") {
        next = { type: "table", schema: option.table.schema, table: option.table.name };
      } else {
        // What no longer fits is dropped as the question's own columns say.
        await readQuestion(option.question.id);
        next = { type: "question", questionId: option.question.id };
      }
      // A question untouched since it opened opens on the new table as a new one does, by the
      // table and the settings as they are now. Any other keeps what it holds, and needs neither.
      const known =
        next.type === "table" && env.context.asOpened
          ? await readOpening(queryClient, env.query.datasourceId, next, attempt.signal)
          : undefined;
      if (!attempt.current()) return;
      const result = await env.apply(
        (query, context) =>
          setSource(
            query,
            next,
            // By the two answers this choice asked for, whatever the page has read since.
            known
              ? {
                  ...withTables(context, known.tables, query.datasourceId),
                  opening: known.opening,
                }
              : context,
          ),
        attempt.signal,
      );
      if (!attempt.current() || result === undefined) return;
      setWorking(undefined);
      if (result.refused !== undefined) {
        setProblem({ text: result.refused });
        return;
      }
      close();
    } catch (error) {
      if (!attempt.current()) return;
      setWorking(undefined);
      const text = sourceFailure(error, name);
      setProblem(isWithheld(error) ? { text } : { text, retry: option });
    }
  };

  if (unknown) return <ColumnsUnknown question={unknown} onBack={() => setUnknown(null)} />;
  return (
    <>
      <DataList
        sources={[{ id: env.query.datasourceId, name: env.metadata.datasource?.name ?? "" }]}
        working={working}
        selected={(option) =>
          option.kind === "table"
            ? source.type === "table" &&
              source.schema === option.table.schema &&
              source.table === option.table.name
            : source.type === "question" && source.questionId === option.question.id
        }
        emptyText={t("No table or saved question matches.")}
        onChoose={(option) => void choose(option)}
      />
      {problem ? (
        <p className="question-filter__error" role="alert">
          {problem.text}
        </p>
      ) : null}
      <div className="question-editor__aside">
        {problem?.retry ? (
          <Button
            size="compact"
            variant="secondary"
            onClick={() => {
              if (problem.retry) void choose(problem.retry);
            }}
          >
            {t("Retry")}
          </Button>
        ) : null}
        <Button
          size="compact"
          variant="quiet"
          onClick={() => {
            close();
            void navigate({ to: "/question/new", search: builtFor });
          }}
        >
          {t("Start over with other data")}
        </Button>
      </div>
    </>
  );
}
