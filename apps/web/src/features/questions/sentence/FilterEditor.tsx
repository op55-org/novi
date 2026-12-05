import type { BaseType, Expr } from "@novi/core";
import {
  addFilter,
  buildFilter,
  type FilterInput,
  type FilterReading,
  type FilterValue,
  familyOf,
  type OperatorChoice,
  operatorsFor,
  type RelativeOptions,
  readFilter,
  replacePart,
  type ScopeEntry,
  sameExpr,
  scope,
  UNIT_WORDS,
} from "@novi/query";
import { type FormEvent, type ReactNode, useId, useMemo, useState } from "react";
import { t } from "../../../i18n/index.ts";
import { Button, Checkbox, NumberField, Select, TextField } from "../../../ui/index.ts";
import { ChoiceList } from "./ChoiceList.tsx";
import { type EditorProps, StepHeader } from "./editors.tsx";
import { columnChoices, entryOf, useSentenceEnvironment } from "./environment.tsx";
import { ValuesEditor } from "./values.tsx";

/**
 * A filter: a column, then the editor for its type. Operators are the ones
 * `operatorsFor` offers for the type; each needs the editor it names, and
 * the filter is built and read back with `buildFilter` and `readFilter`,
 * so this page never decides what an operator means.
 */
export function FilterEditor({ stage, at, close }: EditorProps) {
  const env = useSentenceEnvironment();
  const groups = useMemo(
    () => scope(env.query, stage, "filters", env.metadata.provider),
    [env.query, stage, env.metadata],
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
        {t(
          "This filter was written as an expression, which cannot be changed here yet. It can be removed.",
        )}
      </p>
    );
  }

  if (column === null) {
    const choices = columnChoices(groups, {
      include: (entry) => entry.ref.type !== "output" && operatorsFor(entry.baseType).length > 0,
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

  return (
    <>
      <StepHeader title={column.label} onBack={() => setColumn(null)} />
      <ColumnFilter
        key={JSON.stringify(column.ref)}
        column={column}
        reading={readColumn === column && reading?.kind === "operator" ? reading : undefined}
        applyLabel={at ? t("Update filter") : t("Add filter")}
        onApply={commit}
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
}

/** The operators offered first for a type, in order; the rest follow in the library's order. */
const FEATURED: Record<string, readonly string[]> = {
  string: ["in", "not-in", "contains", "starts-with", "ends-with"],
  number: ["between", ">=", "<=", "="],
  boolean: ["="],
};

/** A column's operators, the featured ones first. */
function orderedOperators(type: BaseType): OperatorChoice[] {
  const choices = operatorsFor(type);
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
  const family = familyOf(props.column.baseType);
  if (family === "temporal") return <TimeFilter {...props} />;
  if (family === "boolean") return <BooleanFilter {...props} />;
  return <OperatorForm {...props} operators={orderedOperators(props.column.baseType)} />;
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
 * editor it needs. Enter applies.
 */
function OperatorForm({
  column,
  reading,
  applyLabel,
  onApply,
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
  const field = column.field ? env.metadata.field(column.field) : undefined;
  const ref = column.ref.type === "output" ? null : column.ref;

  const built =
    ref && input ? buildFilter({ ref, baseType: column.baseType }, operator, input) : null;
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
      <TextField
        aria-label={t("Value")}
        size="compact"
        inputMode={numeric ? "decimal" : undefined}
        value={String(input.value)}
        onChange={(event) => setInput({ editor: "one", value: event.target.value })}
        invalid={tried && error !== null}
        aria-describedby={tried && error ? errorId : undefined}
        autoFocus
      />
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
          autoFocus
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
        field={field}
        values={input.values}
        onChange={(values) => setInput({ editor: "list", values })}
        numeric={numeric}
        label={column.label}
      />
    );
  } else if (input?.editor === "date") {
    editor = (
      <input
        type="date"
        className="ui-input"
        data-size="compact"
        aria-label={t("Date")}
        value={input.value}
        onChange={(event) => setInput({ editor: "date", value: event.target.value })}
      />
    );
  } else if (input?.editor === "date-range") {
    editor = <DateRange input={input} onChange={setInput} />;
  } else if (input?.editor === "relative") {
    editor = (
      <RelativePeriod
        period={input.period}
        onChange={(period) => setInput({ editor: "relative", period })}
      />
    );
  }

  return (
    <form className="question-filter" onSubmit={submit} noValidate>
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
  const [more, setMore] = useState(
    props.reading !== undefined &&
      !(props.reading.operator === "=" && props.reading.input.editor === "one"),
  );
  const ref = props.column.ref.type === "output" ? null : props.column.ref;
  const operators = operatorsFor(props.column.baseType);
  if (more || !ref || !operators.some((choice) => choice.fn === "=")) {
    return <OperatorForm {...props} operators={operators} />;
  }
  const current = props.reading?.input.editor === "one" ? props.reading.input.value : undefined;
  const choose = (value: boolean) => {
    const built = buildFilter({ ref, baseType: props.column.baseType }, "=", {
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

/** The quick periods a time filter offers first, as relative periods. */
function timePresets(): { label: string; period: RelativeOptions }[] {
  return [
    {
      label: t("Today"),
      period: { direction: "current", amount: 1, unit: "day", includeCurrent: false },
    },
    {
      label: t("Yesterday"),
      period: { direction: "last", amount: 1, unit: "day", includeCurrent: false },
    },
    {
      label: t("Previous 7 days"),
      period: { direction: "last", amount: 7, unit: "day", includeCurrent: false },
    },
    {
      label: t("Previous 30 days"),
      period: { direction: "last", amount: 30, unit: "day", includeCurrent: false },
    },
    {
      label: t("This month"),
      period: { direction: "current", amount: 1, unit: "month", includeCurrent: false },
    },
    {
      label: t("Previous month"),
      period: { direction: "last", amount: 1, unit: "month", includeCurrent: false },
    },
    {
      label: t("This year"),
      period: { direction: "current", amount: 1, unit: "year", includeCurrent: false },
    },
  ];
}

type TimeMode = "quick" | "more";

/**
 * A time filter: quick periods first, then a range of days on the
 * calendar, then the previous N units; every other condition (on a day,
 * before, after, missing) one step away.
 */
function TimeFilter(props: ColumnFilterProps) {
  const { column, reading, onApply, applyLabel } = props;
  const ref = column.ref.type === "output" ? null : column.ref;
  const operators = operatorsFor(column.baseType);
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
    const from = range.from?.trim() || null;
    const to = range.to?.trim() || null;
    if (from && to && between)
      apply(buildFilter(typed, between.fn, { editor: "date-range", from, to }));
    else if (from && atLeast)
      apply(buildFilter(typed, atLeast.fn, { editor: "date", value: from }));
    else if (to && atMost) apply(buildFilter(typed, atMost.fn, { editor: "date", value: to }));
    else setError(t("Choose a first day, a last day, or both."));
  };
  const presetIs = (candidate: RelativeOptions) =>
    readPeriod !== undefined &&
    readPeriod.direction === candidate.direction &&
    readPeriod.amount === candidate.amount &&
    readPeriod.unit === candidate.unit &&
    readPeriod.includeCurrent === candidate.includeCurrent;

  return (
    <div className="question-filter">
      {relative ? (
        <fieldset className="question-filter__presets">
          <legend className="visually-hidden">{t("Quick periods")}</legend>
          {timePresets().map((preset) => (
            <Button
              key={preset.label}
              size="compact"
              variant={presetIs(preset.period) ? "secondary" : "quiet"}
              aria-pressed={presetIs(preset.period)}
              onClick={() =>
                apply(
                  buildFilter(typed, relative.fn, { editor: "relative", period: preset.period }),
                )
              }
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
          <DateRange input={range} onChange={setRange} />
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
            apply(buildFilter(typed, relative.fn, { editor: "relative", period }));
          }}
        >
          <h3 className="question-filter__heading">{t("A period before or after today")}</h3>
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

/** Two days on the calendar, either of which may be left open. */
function DateRange({
  input,
  onChange,
}: {
  input: Extract<FilterInput, { editor: "date-range" }>;
  onChange: (input: Extract<FilterInput, { editor: "date-range" }>) => void;
}) {
  return (
    <div className="question-filter__pair">
      <input
        type="date"
        className="ui-input"
        data-size="compact"
        aria-label={t("First day")}
        value={input.from ?? ""}
        onChange={(event) => onChange({ ...input, from: event.target.value || null })}
      />
      <span aria-hidden>–</span>
      <input
        type="date"
        className="ui-input"
        data-size="compact"
        aria-label={t("Last day")}
        value={input.to ?? ""}
        onChange={(event) => onChange({ ...input, to: event.target.value || null })}
      />
    </div>
  );
}

const PERIOD_UNITS = ["day", "week", "month", "quarter", "year"] as const;

/** "The previous 3 months": a direction, a number, a unit, and whether the current one counts. */
function RelativePeriod({
  period,
  onChange,
}: {
  period: RelativeOptions;
  onChange: (period: RelativeOptions) => void;
}) {
  const current = period.unit === "day" ? t("Include today") : t("Include the current one");
  return (
    <div className="question-filter__relative">
      <div className="question-filter__pair">
        <Select
          aria-label={t("Direction")}
          size="compact"
          value={period.direction === "next" ? "next" : "last"}
          onValueChange={(value) =>
            onChange({ ...period, direction: value === "next" ? "next" : "last" })
          }
          options={[
            { value: "last", label: t("Previous") },
            { value: "next", label: t("Next") },
          ]}
        />
        <NumberField
          aria-label={t("How many")}
          size="compact"
          value={period.amount}
          min={1}
          max={10_000}
          integer
          onValueChange={(value) => {
            // An emptied field keeps the last amount until a new one is typed.
            if (value !== null) onChange({ ...period, amount: value });
          }}
        />
        <Select
          aria-label={t("Unit")}
          size="compact"
          value={period.unit}
          onValueChange={(value) => {
            const unit = PERIOD_UNITS.find((candidate) => candidate === value);
            if (unit) onChange({ ...period, unit });
          }}
          options={PERIOD_UNITS.map((unit) => ({ value: unit, label: UNIT_WORDS[unit].many }))}
        />
      </div>
      <Checkbox
        checked={period.includeCurrent}
        onCheckedChange={(includeCurrent) => onChange({ ...period, includeCurrent })}
      >
        {current}
      </Checkbox>
    </div>
  );
}

/** A filter value's words as typed, for a chip. */
export const valueWords = (value: FilterValue): string => String(value);
