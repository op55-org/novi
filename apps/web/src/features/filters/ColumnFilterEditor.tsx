import "./filters.css";
import type { BaseType, Expr, OutputRef } from "@novi/core";
import {
  buildFilter,
  type FilterInput,
  familyOf,
  type OperatorChoice,
  operatorsFor,
  type RelativeOptions,
} from "@novi/query";
import { type FormEvent, type ReactNode, useId, useState } from "react";
import { t } from "../../i18n/index.ts";
import { Button, Select, TextField } from "../../ui/index.ts";
import { DateRange, pickPeriods, RelativePeriod, samePeriod } from "./time.tsx";
import { ValuesEditor, type ValuesSource } from "./values.tsx";

/**
 * The editor of one filter on one column: the operators `operatorsFor`
 * offers for its type, each with the editor it names, built and read back
 * with `buildFilter` and `readFilterExpr`, so no page decides what an
 * operator means. The question builder's filters and row policies are both
 * written with it.
 *
 * Row policies may also compare a column with a person's attribute
 * ("Region is the person's region"); given `attributes`, the editor offers
 * that comparison beside the operators.
 */

/** The column a filter is on: how to refer to it, its type, and its name. */
export interface FilterColumnInfo {
  ref: Expr | OutputRef;
  baseType: BaseType;
  label: string;
}

/** A filter as its editor reads it back. */
export type ColumnFilterReading =
  /** An operator and the values `buildFilter` took. */
  | { kind: "operator"; operator: string; input: FilterInput }
  /** A comparison with a person's attribute, in a row policy. */
  | { kind: "attribute"; operator: AttributeOperator; name: string };

/** The operators a row policy may compare a column with an attribute by. */
export type AttributeOperator = "=" | "!=";

export interface ColumnFilterEditorProps {
  column: FilterColumnInfo;
  /** The filter being changed, read back; absent for a new one. */
  reading: ColumnFilterReading | undefined;
  /** Where the column's values come from, for "is one of"; null when no list can be made. */
  valuesSource: ValuesSource | null;
  applyLabel: string;
  onApply: (expr: Expr) => void;
  /**
   * The attribute names people have, for a row policy. Given, the editor
   * offers "is the person's" and "is not the person's" beside the operators.
   */
  attributes?: readonly string[];
}

/**
 * A comparison of a column with a person's attribute: `column = attribute`.
 * The server puts the attribute's value (or values) in its place.
 */
export function attributeFilter(ref: Expr, operator: AttributeOperator, name: string): Expr {
  return { type: "call", fn: operator, args: [ref, { type: "attribute", name }] };
}

/** Reads a comparison with an attribute back; undefined for any other expression. */
export function readAttributeFilter(
  expr: Expr,
): { column: Expr; operator: AttributeOperator; name: string } | undefined {
  if (expr.type !== "call" || (expr.fn !== "=" && expr.fn !== "!=")) return undefined;
  const [column, value] = expr.args;
  if (expr.args.length !== 2 || column?.type !== "column" || value?.type !== "attribute") {
    return undefined;
  }
  return { column, operator: expr.fn, name: value.name };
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

/** The editor for a column's type: time and true-or-false have their own; the rest are operators and values. */
export function ColumnFilterEditor(props: ColumnFilterEditorProps) {
  const family = familyOf(props.column.baseType);
  const comparesAttributes = props.attributes !== undefined && family !== "temporal";
  if (comparesAttributes) {
    return <OperatorForm {...props} operators={orderedOperators(props.column.baseType)} />;
  }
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

/** The value of the condition list for a comparison with an attribute. */
const ATTRIBUTE_CHOICE: Record<AttributeOperator, string> = {
  "=": "attribute:=",
  "!=": "attribute:!=",
};

/**
 * An operator and its values, as a form: the operator from a list, then the
 * editor it needs. Enter applies.
 */
function OperatorForm({
  column,
  reading,
  valuesSource,
  applyLabel,
  onApply,
  operators,
  attributes,
}: ColumnFilterEditorProps & { operators: readonly OperatorChoice[] }) {
  const operatorReading =
    reading?.kind === "operator" && operators.some((choice) => choice.fn === reading.operator)
      ? reading
      : undefined;
  const [operator, setOperator] = useState(
    reading?.kind === "attribute"
      ? ATTRIBUTE_CHOICE[reading.operator]
      : (operatorReading?.operator ?? (attributes ? ATTRIBUTE_CHOICE["="] : operators[0]?.fn)) ||
          "",
  );
  const choice = operators.find((candidate) => candidate.fn === operator);
  const [input, setInput] = useState<FilterInput | null>(
    operatorReading?.input ?? emptyInput(choice),
  );
  const [attribute, setAttribute] = useState(reading?.kind === "attribute" ? reading.name : "");
  const [tried, setTried] = useState(false);
  const errorId = useId();
  const listId = useId();
  const ref = column.ref.type === "output" ? null : column.ref;

  const attributeOperator = (Object.keys(ATTRIBUTE_CHOICE) as AttributeOperator[]).find(
    (key) => ATTRIBUTE_CHOICE[key] === operator,
  );
  const built: Expr | { error: string } | null =
    ref === null
      ? null
      : attributeOperator
        ? attribute.trim() === ""
          ? { error: t("Choose an attribute.") }
          : attributeFilter(ref, attributeOperator, attribute.trim())
        : input
          ? buildFilter({ ref, baseType: column.baseType }, operator, input)
          : null;
  const error = built && "error" in built ? built.error : null;

  const submit = (event: FormEvent) => {
    event.preventDefault();
    setTried(true);
    if (built && !("error" in built)) onApply(built);
  };

  const numeric = familyOf(column.baseType) === "number";
  let editor: ReactNode = null;
  if (attributeOperator) {
    editor = (
      <>
        <TextField
          aria-label={t("Attribute")}
          placeholder={t("Attribute")}
          size="compact"
          list={listId}
          value={attribute}
          onChange={(event) => setAttribute(event.target.value)}
          invalid={tried && error !== null}
          aria-describedby={tried && error ? errorId : undefined}
          autoComplete="off"
          spellCheck={false}
          autoFocus
        />
        <datalist id={listId}>
          {(attributes ?? []).map((name) => (
            <option key={name} value={name} />
          ))}
        </datalist>
      </>
    );
  } else if (input?.editor === "one") {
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
      <div className="filter-form__pair">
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
        source={valuesSource}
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

  const options = [
    ...(attributes
      ? [
          { value: ATTRIBUTE_CHOICE["="], label: t("is the person's") },
          { value: ATTRIBUTE_CHOICE["!="], label: t("is not the person's") },
        ]
      : []),
    ...operators.map((option) => ({ value: option.fn, label: option.label })),
  ];

  return (
    <form className="filter-form" onSubmit={submit} noValidate>
      {options.length > 1 ? (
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
          options={options}
        />
      ) : null}
      {editor}
      {tried && error ? (
        <p className="filter-form__error" id={errorId} role="alert">
          {error}
        </p>
      ) : null}
      <div className="filter-form__actions">
        <Button type="submit" variant="primary" size="compact">
          {applyLabel}
        </Button>
      </div>
    </form>
  );
}

/** True or false: two choices, applied at once; missing values one step away. */
function BooleanFilter(props: ColumnFilterEditorProps) {
  const { reading } = props;
  const [more, setMore] = useState(
    reading !== undefined &&
      !(reading.kind === "operator" && reading.operator === "=" && reading.input.editor === "one"),
  );
  const ref = props.column.ref.type === "output" ? null : props.column.ref;
  const operators = operatorsFor(props.column.baseType);
  if (more || !ref || !operators.some((choice) => choice.fn === "=")) {
    return <OperatorForm {...props} operators={operators} />;
  }
  const current =
    reading?.kind === "operator" && reading.input.editor === "one"
      ? reading.input.value
      : undefined;
  const choose = (value: boolean) => {
    const built = buildFilter({ ref, baseType: props.column.baseType }, "=", {
      editor: "one",
      value,
    });
    if (!("error" in built)) props.onApply(built);
  };
  return (
    <div className="filter-form">
      <fieldset className="filter-form__presets">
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
function TimeFilter(props: ColumnFilterEditorProps) {
  const { column, onApply, applyLabel } = props;
  const reading = props.reading?.kind === "operator" ? props.reading : undefined;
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
    readPeriod !== undefined && samePeriod(readPeriod, candidate);

  return (
    <div className="filter-form">
      {relative ? (
        <fieldset className="filter-form__presets">
          <legend className="visually-hidden">{t("Quick periods")}</legend>
          {pickPeriods(QUICK_PERIODS).map((preset) => (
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
          className="filter-form__section"
          onSubmit={(event) => {
            event.preventDefault();
            applyRange();
          }}
        >
          <h3 className="filter-form__heading">{t("Between days")}</h3>
          <DateRange input={range} onChange={setRange} />
          <Button type="submit" size="compact" variant="secondary">
            {applyLabel}
          </Button>
        </form>
      ) : null}
      {relative ? (
        <form
          className="filter-form__section"
          onSubmit={(event) => {
            event.preventDefault();
            apply(buildFilter(typed, relative.fn, { editor: "relative", period }));
          }}
        >
          <h3 className="filter-form__heading">{t("Relative to today")}</h3>
          <RelativePeriod period={period} onChange={setPeriod} />
          <Button type="submit" size="compact" variant="secondary">
            {applyLabel}
          </Button>
        </form>
      ) : null}
      {error ? (
        <p className="filter-form__error" role="alert">
          {error}
        </p>
      ) : null}
      <Button size="compact" variant="quiet" onClick={() => setMode("more")}>
        {t("More conditions")}
      </Button>
    </div>
  );
}
