import type { BaseType, Expr } from "@novi/core";
import {
  addFilter,
  buildFilter,
  editFilter,
  type FilterColumn,
  type FilterInput,
  type FilterReading,
  type FilterValue,
  type FunctionSupport,
  familyOf,
  type OperatorChoice,
  operatorsFor,
  partAt,
  type RelativeOptions,
  readFilter,
  replacePart,
  type ScopeEntry,
  sameExpr,
  scope,
} from "@novi/query";
import { type FormEvent, type ReactNode, useId, useMemo, useState } from "react";
import { t } from "../../../i18n/index.ts";
import {
  Button,
  Checkbox,
  DateField,
  Select,
  TextField,
  useValueFocus,
} from "../../../ui/index.ts";
import {
  DateRange,
  fieldValuesSource,
  pickPeriods,
  RelativePeriod,
  samePeriod,
  ValuesEditor,
} from "../../filters/index.ts";
import { ChoiceList } from "./ChoiceList.tsx";
import { type EditorProps, StepHeader } from "./editors.tsx";
import { columnChoices, entryOf, useSentenceEnvironment } from "./environment.tsx";

/**
 * A filter: a column, then the editor for its type. Operators are the ones
 * `operatorsFor` offers for the type; each needs the editor it names, and
 * the filter is built and read back with `buildFilter` and `readFilter`,
 * so this page never decides what an operator means.
 */
export function FilterEditor({ stage, at, close }: EditorProps) {
  const env = useSentenceEnvironment();
  const groups = useMemo(
    () => scope(env.query, stage, "filters", env.metadata.provider, env.context),
    [env.query, stage, env.metadata, env.context],
  );
  const reading = useMemo(
    () => (at ? readFilter(env.query, at, env.metadata.provider) : undefined),
    [at, env.query, env.metadata],
  );
  const readColumn =
    reading?.kind === "operator"
      ? groups
          .flatMap((group) => group.columns)
          .find((entry) => sameExpr(entry.ref, reading.column.ref))
      : undefined;
  const [column, setColumn] = useState<ScopeEntry | null>(readColumn ?? null);

  const commit = (expr: Expr) => {
    env.apply((query) =>
      at ? replacePart(query, at, expr, env.context) : addFilter(query, stage, expr, env.context),
    );
    close();
  };

  if (reading?.kind === "custom") {
    return (
      <p className="question-editor__note">
        {t("This filter cannot be changed here yet. It can be removed.")}
      </p>
    );
  }

  if (column === null) {
    const choices = columnChoices(groups, {
      include: (entry) =>
        entry.ref.type !== "output" &&
        operatorsFor(entry.baseType, { supports: env.metadata.supports }).length > 0,
    });
    return (
      <ChoiceList
        choices={choices}
        label={t("Columns")}
        searchLabel={t("Search columns")}
        onChoose={(choice) => {
          const entry = entryOf(groups, choice.id);
          if (entry) setColumn(entry);
        }}
      />
    );
  }

  // A filter being changed is built from the one it replaces, so what its editor does not
  // show (matching case, say) stays as it was.
  const editing = readColumn === column && reading?.kind === "operator";
  const original = editing && at ? (partAt(env.query, at) as Expr | undefined) : undefined;
  const listing = { supports: env.metadata.supports };
  const build: ColumnFilterProps["build"] = (target, operator, input) =>
    original
      ? editFilter(original, target, operator, input, listing)
      : buildFilter(target, operator, input, listing);

  return (
    <>
      <StepHeader title={column.label} onBack={() => setColumn(null)} />
      <ColumnFilter
        key={JSON.stringify(column.ref)}
        column={column}
        reading={editing ? reading : undefined}
        applyLabel={at ? t("Update filter") : t("Add filter")}
        onApply={commit}
        build={build}
      />
    </>
  );
}

type OperatorReading = Extract<FilterReading, { kind: "operator" }>;

interface ColumnFilterProps {
  column: ScopeEntry;
  reading: OperatorReading | undefined;
  applyLabel: string;
  onApply: (expr: Expr) => void;
  /** Builds the filter; one being changed starts from what it was (`editFilter`). */
  build: (column: FilterColumn, operator: string, input: FilterInput) => Expr | { error: string };
}

/** The operators offered first for a type, in order; the rest follow in the library's order. */
const FEATURED: Record<string, readonly string[]> = {
  string: ["in", "not-in", "contains", "starts-with", "ends-with"],
  number: ["between", ">=", "<=", "="],
  boolean: ["="],
};

/** A column's operators, the featured ones first. */
function orderedOperators(type: BaseType, supports: FunctionSupport | undefined): OperatorChoice[] {
  const choices = operatorsFor(type, { supports });
  const featured = FEATURED[familyOf(type)] ?? [];
  const rank = (fn: string) => {
    const index = featured.indexOf(fn);
    return index === -1 ? featured.length : index;
  };
  return choices
    .map((choice, index) => ({ choice, index }))
    .sort((a, b) => rank(a.choice.fn) - rank(b.choice.fn) || a.index - b.index)
    .map(({ choice }) => choice);
}

function ColumnFilter(props: ColumnFilterProps) {
  const env = useSentenceEnvironment();
  const family = familyOf(props.column.baseType);
  if (family === "temporal") return <TimeFilter {...props} />;
  if (family === "boolean") return <BooleanFilter {...props} />;
  return (
    <OperatorForm
      {...props}
      operators={orderedOperators(props.column.baseType, env.metadata.supports)}
    />
  );
}

/** An empty input for an operator's editor. */
function emptyInput(choice: OperatorChoice | undefined): FilterInput | null {
  switch (choice?.editor) {
    case "none":
      return { editor: "none" };
    case "one":
      return { editor: "one", value: "" };
    case "two":
      return { editor: "two", from: "", to: "" };
    case "list":
      return { editor: "list", values: [] };
    case "date":
      return { editor: "date", value: "" };
    case "date-range":
      return { editor: "date-range", from: null, to: null };
    case "relative":
      return {
        editor: "relative",
        period: { direction: "last", amount: 30, unit: "day", includeCurrent: false },
      };
    default:
      return null;
  }
}

/** Keeps what was entered when the operator changes to one with the same editor; starts afresh otherwise. */
function carried(
  input: FilterInput | null,
  choice: OperatorChoice | undefined,
): FilterInput | null {
  if (input !== null && input.editor === choice?.editor) return input;
  if (input?.editor === "one" && choice?.editor === "list" && input.value !== "") {
    return { editor: "list", values: [input.value] };
  }
  if (input?.editor === "list" && choice?.editor === "one" && input.values[0] !== undefined) {
    return { editor: "one", value: input.values[0] };
  }
  return emptyInput(choice);
}

/**
 * An operator and its values, as a form: the operator from a list, then the
 * editor it needs, which has the keyboard. Enter applies.
 */
function OperatorForm({
  column,
  reading,
  applyLabel,
  onApply,
  build,
  operators,
  intro,
}: ColumnFilterProps & { operators: readonly OperatorChoice[]; intro?: ReactNode }) {
  const env = useSentenceEnvironment();
  const initial =
    reading && operators.some((choice) => choice.fn === reading.operator) ? reading : undefined;
  const [operator, setOperator] = useState(initial?.operator ?? operators[0]?.fn ?? "");
  const choice = operators.find((candidate) => candidate.fn === operator);
  const [input, setInput] = useState<FilterInput | null>(initial?.input ?? emptyInput(choice));
  const [tried, setTried] = useState(false);
  const errorId = useId();
  const form = useValueFocus<HTMLFormElement>();
  // Only a filter that matches case says so, and can stop: text filters have no such control.
  const matchesCase = initial?.input.editor === "one" && initial.input.caseSensitive === true;
  const field = column.field ? env.metadata.field(column.field) : undefined;
  const ref = column.ref.type === "output" ? null : column.ref;

  const built = ref && input ? build({ ref, baseType: column.baseType }, operator, input) : null;
  const error = built && "error" in built ? built.error : null;

  const submit = (event: FormEvent) => {
    event.preventDefault();
    setTried(true);
    if (built && !("error" in built)) onApply(built);
  };

  const numeric = familyOf(column.baseType) === "number";
  let editor: ReactNode = null;
  if (input?.editor === "one") {
    editor = (
      <>
        <TextField
          aria-label={t("Value")}
          size="compact"
          inputMode={numeric ? "decimal" : undefined}
          value={String(input.value)}
          onChange={(event) => setInput({ ...input, value: event.target.value })}
          invalid={tried && error !== null}
          aria-describedby={tried && error ? errorId : undefined}
        />
        {matchesCase ? (
          <Checkbox
            checked={input.caseSensitive !== false}
            onCheckedChange={(on) => setInput({ ...input, caseSensitive: on })}
          >
            {t("Match case")}
          </Checkbox>
        ) : null}
      </>
    );
  } else if (input?.editor === "two") {
    editor = (
      <div className="question-filter__pair">
        <TextField
          aria-label={t("From")}
          placeholder={t("From")}
          size="compact"
          inputMode="decimal"
          value={String(input.from)}
          onChange={(event) => setInput({ ...input, from: event.target.value })}
        />
        <span aria-hidden>–</span>
        <TextField
          aria-label={t("To")}
          placeholder={t("To")}
          size="compact"
          inputMode="decimal"
          value={String(input.to)}
          onChange={(event) => setInput({ ...input, to: event.target.value })}
        />
      </div>
    );
  } else if (input?.editor === "list") {
    editor = (
      <ValuesEditor
        source={fieldValuesSource(field)}
        values={input.values}
        onChange={(values) => setInput({ editor: "list", values })}
        numeric={numeric}
        label={column.label}
      />
    );
  } else if (input?.editor === "date") {
    editor = (
      <DateField
        size="compact"
        aria-label={t("Date")}
        day={input.value || null}
        onDayChange={(value) => setInput({ ...input, value: value ?? "" })}
      />
    );
  } else if (input?.editor === "date-range") {
    // "Is within" stops at an instant it names; "is between" includes it.
    editor = (
      <DateRange
        input={input}
        onChange={setInput}
        timeZone={env.timeZone}
        inclusiveEnd={operator !== "time-range"}
      />
    );
  } else if (input?.editor === "relative") {
    editor = (
      <RelativePeriod
        period={input.period}
        onChange={(period) => setInput({ editor: "relative", period })}
      />
    );
  }

  return (
    <form
      ref={form}
      className="question-filter"
      onSubmit={submit}
      noValidate={input?.editor !== "date" && input?.editor !== "date-range"}
    >
      {intro}
      {operators.length > 1 ? (
        <Select
          aria-label={t("Condition")}
          size="compact"
          value={operator}
          onValueChange={(next) => {
            setOperator(next);
            setInput((current) =>
              carried(
                current,
                operators.find((candidate) => candidate.fn === next),
              ),
            );
            setTried(false);
          }}
          leadsTo={form}
          options={operators.map((option) => ({ value: option.fn, label: option.label }))}
        />
      ) : null}
      {editor}
      {tried && error ? (
        <p className="question-filter__error" id={errorId} role="alert">
          {error}
        </p>
      ) : null}
      <div className="question-filter__actions">
        <Button type="submit" variant="primary" size="compact">
          {applyLabel}
        </Button>
      </div>
    </form>
  );
}

/** True or false: two choices, applied at once; missing values one step away. */
function BooleanFilter(props: ColumnFilterProps) {
  const env = useSentenceEnvironment();
  const [more, setMore] = useState(
    props.reading !== undefined &&
      !(props.reading.operator === "=" && props.reading.input.editor === "one"),
  );
  const ref = props.column.ref.type === "output" ? null : props.column.ref;
  const operators = operatorsFor(props.column.baseType, { supports: env.metadata.supports });
  if (more || !ref || !operators.some((choice) => choice.fn === "=")) {
    return <OperatorForm {...props} operators={operators} />;
  }
  const current = props.reading?.input.editor === "one" ? props.reading.input.value : undefined;
  const choose = (value: boolean) => {
    const built = props.build({ ref, baseType: props.column.baseType }, "=", {
      editor: "one",
      value,
    });
    if (!("error" in built)) props.onApply(built);
  };
  return (
    <div className="question-filter">
      <fieldset className="question-filter__presets">
        <legend className="visually-hidden">{t("Value")}</legend>
        <Button
          size="compact"
          variant={current === true ? "secondary" : "quiet"}
          aria-pressed={current === true}
          onClick={() => choose(true)}
          autoFocus={props.reading === undefined}
        >
          {t("True")}
        </Button>
        <Button
          size="compact"
          variant={current === false ? "secondary" : "quiet"}
          aria-pressed={current === false}
          onClick={() => choose(false)}
        >
          {t("False")}
        </Button>
      </fieldset>
      <Button size="compact" variant="quiet" onClick={() => setMore(true)}>
        {t("More conditions")}
      </Button>
    </div>
  );
}

/** The quick periods a time filter offers first, in order. */
const QUICK_PERIODS = [
  "today",
  "yesterday",
  "previous-7-days",
  "previous-30-days",
  "this-month",
  "previous-month",
  "this-year",
] as const;

type TimeMode = "quick" | "more";

/**
 * A time filter: quick periods first, then a range of days on the
 * calendar, then the previous N units; every other condition (on a day,
 * before, after, missing) one step away.
 */
function TimeFilter(props: ColumnFilterProps) {
  const { column, reading, onApply, applyLabel, build } = props;
  const env = useSentenceEnvironment();
  const ref = column.ref.type === "output" ? null : column.ref;
  const operators = operatorsFor(column.baseType, { supports: env.metadata.supports });
  const relative = operators.find((choice) => choice.editor === "relative");
  const between = operators.find((choice) => choice.fn === "between");
  const atLeast = operators.find((choice) => choice.fn === ">=");
  const atMost = operators.find((choice) => choice.fn === "<=");
  const within = operators.find((choice) => choice.fn === "time-range");

  const readPeriod = reading?.input.editor === "relative" ? reading.input.period : undefined;
  const readRange =
    reading &&
    (reading.operator === between?.fn || reading.operator === within?.fn) &&
    reading.input.editor === "date-range"
      ? reading.input
      : reading &&
          (reading.operator === atLeast?.fn || reading.operator === atMost?.fn) &&
          reading.input.editor === "date"
        ? {
            editor: "date-range" as const,
            from: reading.operator === atLeast?.fn ? reading.input.value : null,
            to: reading.operator === atMost?.fn ? reading.input.value : null,
          }
        : undefined;
  const quickReading = reading === undefined || readPeriod !== undefined || readRange !== undefined;
  const [mode, setMode] = useState<TimeMode>(quickReading ? "quick" : "more");
  const [range, setRange] = useState<Extract<FilterInput, { editor: "date-range" }>>(
    readRange ?? { editor: "date-range", from: null, to: null },
  );
  // Kept as it was read (a drill's instants, say) until a day is changed; then the other end is.
  const [changedDays, setChangedDays] = useState(false);
  const [period, setPeriod] = useState<RelativeOptions>(
    readPeriod ?? { direction: "last", amount: 3, unit: "month", includeCurrent: false },
  );
  const [error, setError] = useState<string | null>(null);

  if (mode === "more" || !ref) {
    return <OperatorForm {...props} operators={operators} />;
  }
  const typed = { ref, baseType: column.baseType };
  const apply = (built: Expr | { error: string }) => {
    if ("error" in built) setError(built.error);
    else onApply(built);
  };
  const applyRange = () => {
    if (!changedDays && reading && readRange) {
      apply(build(typed, reading.operator, reading.input));
      return;
    }
    const from = range.from?.trim() || null;
    const to = range.to?.trim() || null;
    // "Is within" stays so: "is between" would let through the instant an untouched end stops at.
    if (within && reading?.operator === within.fn && (from || to))
      apply(build(typed, within.fn, { editor: "date-range", from, to }));
    else if (from && to && between)
      apply(build(typed, between.fn, { editor: "date-range", from, to }));
    else if (from && atLeast) apply(build(typed, atLeast.fn, { editor: "date", value: from }));
    else if (to && atMost) apply(build(typed, atMost.fn, { editor: "date", value: to }));
    else setError(t("Choose a first day, a last day, or both."));
  };
  const presetIs = (candidate: RelativeOptions) =>
    readPeriod !== undefined && samePeriod(readPeriod, candidate);

  return (
    <div className="question-filter">
      {relative ? (
        <fieldset className="question-filter__presets">
          <legend className="visually-hidden">{t("Quick periods")}</legend>
          {pickPeriods(QUICK_PERIODS).map((preset, index) => (
            <Button
              key={preset.label}
              size="compact"
              variant={presetIs(preset.period) ? "secondary" : "quiet"}
              aria-pressed={presetIs(preset.period)}
              onClick={() =>
                apply(build(typed, relative.fn, { editor: "relative", period: preset.period }))
              }
              autoFocus={reading === undefined && index === 0}
            >
              {preset.label}
            </Button>
          ))}
        </fieldset>
      ) : null}
      {between || atLeast || atMost ? (
        <form
          className="question-filter__section"
          onSubmit={(event) => {
            event.preventDefault();
            applyRange();
          }}
        >
          <h3 className="question-filter__heading">{t("Between days")}</h3>
          <DateRange
            input={range}
            onChange={(next) => {
              setRange(next);
              setChangedDays(true);
            }}
            timeZone={env.timeZone}
            inclusiveEnd={reading?.operator !== within?.fn}
          />
          <Button type="submit" size="compact" variant="secondary">
            {applyLabel}
          </Button>
        </form>
      ) : null}
      {relative ? (
        <form
          className="question-filter__section"
          onSubmit={(event) => {
            event.preventDefault();
            apply(build(typed, relative.fn, { editor: "relative", period }));
          }}
        >
          <h3 className="question-filter__heading">{t("Relative to today")}</h3>
          <RelativePeriod period={period} onChange={setPeriod} />
          <Button type="submit" size="compact" variant="secondary">
            {applyLabel}
          </Button>
        </form>
      ) : null}
      {error ? (
        <p className="question-filter__error" role="alert">
          {error}
        </p>
      ) : null}
      <Button size="compact" variant="quiet" onClick={() => setMode("more")}>
        {t("More conditions")}
      </Button>
    </div>
  );
}

/** A filter value's words as typed, for a chip. */
export const valueWords = (value: FilterValue): string => String(value);
