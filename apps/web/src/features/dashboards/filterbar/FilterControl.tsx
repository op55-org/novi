import "./filterbar.css";
import {
  dateRangeSchema,
  type Parameter,
  type ParameterValue,
  type DateRange as RangeValue,
} from "@novi/core";
import { hasValue, parameterValuesFor } from "@novi/query";
import { type FormEvent, useId, useState } from "react";
import { t } from "../../../i18n/index.ts";
import { Button, DateField, TextField } from "../../../ui/index.ts";
import {
  type ChosenValue,
  DateRange,
  type DayRange,
  pickPeriods,
  samePeriod,
  ValuesEditor,
  type ValuesSource,
} from "../../filters/index.ts";
import { QUICK_RANGES, valueWords } from "./words.ts";

export interface FilterControlProps {
  parameter: Parameter;
  /** Its value now: the one set, or its default. */
  value: ParameterValue;
  /** Where a list of its values comes from; none for a typed input. */
  source: ValuesSource | null;
  /** Sets its value; null clears it. */
  onApply: (value: ParameterValue) => void;
  /** Names the action that takes the value: "Apply" in the bar, "Use as default" in the settings. */
  applyLabel?: string;
  /** The report's zone, the one its answers are in: the calendar's days are its days. */
  timeZone: string;
}

/**
 * The control for one filter, by its type: a list of values to choose
 * from (searched when long), numbers, a day, quick ranges and a calendar,
 * or yes and no. What is chosen takes effect on Apply (or at once for a
 * quick range or yes and no), so typing never starts a run per keystroke.
 */
export function FilterControl(props: FilterControlProps) {
  const { parameter } = props;
  const input = parameterValuesFor(parameter);
  const value = input.read(props.value) ?? props.value;
  // A fixed list offers only the choices the filter can apply, one without a label by its value:
  // "Previous 7 days", "Yes", a day as days are written, text with its blanks marked.
  const plain: Parameter = { ...parameter, operator: undefined };
  const source = input.options
    ? {
        source: "list" as const,
        options: input.options.map(({ value, label }) => ({
          value,
          label: label ?? (valueWords(plain, value, props.timeZone) || String(value)),
        })),
      }
    : props.source;
  const control = {
    ...props,
    source,
    value,
    onApply: (next: ParameterValue) => {
      // Accepting what is there changes nothing: a value stays as it was given.
      props.onApply(input.same(value, next) ? props.value : next);
    },
  };
  switch (input.control) {
    case "date-range":
      return <RangeControl {...control} />;
    case "boolean":
      return <BooleanControl {...control} />;
    case "date":
      return <DayControl {...control} />;
    case "number":
      return <NumberControl {...control} />;
    case "values":
      return <ListControl {...control} />;
  }
}

/** The buttons under a control: Clear, then the action that takes the value. */
function Actions({
  canClear,
  disabled,
  onClear,
  applyLabel,
}: {
  canClear: boolean;
  disabled?: boolean;
  onClear: () => void;
  applyLabel: string;
}) {
  return (
    <div className="dash-filter__actions">
      {canClear ? (
        <Button size="compact" variant="quiet" onClick={onClear}>
          {t("Clear")}
        </Button>
      ) : null}
      <Button type="submit" size="compact" variant="primary" disabled={disabled}>
        {applyLabel}
      </Button>
    </div>
  );
}

/** A fixed list keeps the same shape as the corresponding typed input. */
function ListControl({
  parameter,
  value,
  source,
  onApply,
  applyLabel = t("Apply"),
}: FilterControlProps) {
  const input = parameterValuesFor(parameter);
  const initial = input.choices(value);
  const [chosen, setChosen] = useState<ChosenValue[]>(input.pair ? initial.slice(0, 1) : initial);
  const [end, setEnd] = useState<ChosenValue[]>(input.pair ? initial.slice(1) : []);
  const items = [...chosen, ...end];
  const outside = input.outside(items);
  const selected = input.selected(items);
  const error = outside
    ? t("The selection includes a value outside the list. Clear it or choose again.")
    : end.length && !chosen.length
      ? t("Choose where the range starts.")
      : selected === undefined
        ? t("Choose a value that fits this filter.")
        : undefined;
  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (!error && selected !== undefined) onApply(selected);
  };
  const field = (label: string, values: ChosenValue[], change: (values: ChosenValue[]) => void) => (
    <ValuesEditor
      source={source}
      values={values}
      onChange={change}
      numeric={parameter.type === "number"}
      label={label}
      single={!input.many}
      valueKey={input.key}
      placeholder={
        parameter.type === "date" ? t("Type a day, such as 2026-01-15, then Enter") : undefined
      }
    />
  );
  return (
    <form className="dash-filter__form" onSubmit={submit} noValidate>
      {input.pair ? (
        <div className="filter-pair">
          <div>
            {t("From")}
            {field(t("From"), chosen, setChosen)}
          </div>
          <div>
            {t("To")}
            {field(t("To"), end, setEnd)}
          </div>
        </div>
      ) : (
        field(parameter.name, chosen, setChosen)
      )}
      {error ? (
        <p className="dash-filter__error" role="alert">
          {error}
        </p>
      ) : null}
      <Actions
        disabled={!!error}
        canClear={hasValue(value)}
        onClear={() => onApply(null)}
        applyLabel={applyLabel}
      />
    </form>
  );
}

/**
 * A number, or two for "between", typed as text and kept as written, so a
 * number a double cannot hold (an identifier past 2^53, a long decimal)
 * reaches the server exact.
 */
function NumberControl({ parameter, value, onApply, applyLabel = t("Apply") }: FilterControlProps) {
  const input = parameterValuesFor(parameter);
  const list = input.choices(value).map(String);
  const between = input.pair;
  const [from, setFrom] = useState(list[0] ?? "");
  const [to, setTo] = useState(list[1] ?? "");
  const [error, setError] = useState<string | null>(null);
  const errorId = useId();
  const submit = (event: FormEvent) => {
    event.preventDefault();
    const items = (between ? [from, to] : [from]).filter((text) => text.trim() !== "");
    const selected = input.selected(items);
    if (selected === undefined) {
      setError(t("Type a number, such as 1500 or 12.5."));
      return;
    }
    if (between && to.trim() && !from.trim()) {
      setError(t("Choose where the range starts."));
      return;
    }
    onApply(selected);
  };
  const field = (label: string, text: string, set: (text: string) => void, focus: boolean) => (
    <TextField
      aria-label={label}
      size="compact"
      inputMode="decimal"
      value={text}
      onChange={(event) => {
        set(event.target.value);
        setError(null);
      }}
      invalid={error !== null}
      aria-describedby={error ? errorId : undefined}
      autoFocus={focus}
    />
  );
  return (
    <form className="dash-filter__form" onSubmit={submit} noValidate>
      <div className="filter-pair">
        {field(between ? t("From") : parameter.name, from, setFrom, true)}
        {between ? (
          <>
            <span aria-hidden>–</span>
            {field(t("To"), to, setTo, false)}
          </>
        ) : null}
      </div>
      {error ? (
        <p className="dash-filter__error" id={errorId} role="alert">
          {error}
        </p>
      ) : null}
      <Actions canClear={hasValue(value)} onClear={() => onApply(null)} applyLabel={applyLabel} />
    </form>
  );
}

/** A single day or the two ends of an inclusive range. */
function DayControl({ parameter, value, onApply, applyLabel = t("Apply") }: FilterControlProps) {
  const input = parameterValuesFor(parameter);
  const days = input.choices(value).map(String);
  const [day, setDay] = useState(days[0] ?? null);
  const [to, setTo] = useState(days[1] ?? null);
  return (
    <form
      className="dash-filter__form"
      onSubmit={(event) => {
        event.preventDefault();
        if (to && !day) return;
        const selected = input.selected([day, to].filter((v): v is string => v !== null));
        if (selected !== undefined) onApply(selected);
      }}
    >
      <DateField
        size="compact"
        aria-label={input.pair ? t("From") : parameter.name}
        day={day}
        onDayChange={setDay}
      />
      {input.pair ? (
        <DateField size="compact" aria-label={t("To")} day={to} onDayChange={setTo} />
      ) : null}
      <Actions
        disabled={!!to && !day}
        canClear={hasValue(value)}
        onClear={() => onApply(null)}
        applyLabel={applyLabel}
      />
    </form>
  );
}

/** Yes or no, taken at once. */
function BooleanControl({ value, onApply }: FilterControlProps) {
  return (
    <div className="dash-filter__form">
      <fieldset className="dash-filter__choices">
        <legend className="visually-hidden">{t("Value")}</legend>
        {[
          { label: t("Yes"), value: true },
          { label: t("No"), value: false },
        ].map((option) => (
          <Button
            key={option.label}
            size="compact"
            variant={value === option.value ? "secondary" : "quiet"}
            aria-pressed={value === option.value}
            onClick={() => onApply(option.value)}
          >
            {option.label}
          </Button>
        ))}
      </fieldset>
      {hasValue(value) ? (
        <div className="dash-filter__actions">
          <Button size="compact" variant="quiet" onClick={() => onApply(null)}>
            {t("Clear")}
          </Button>
        </div>
      ) : null}
    </div>
  );
}

/**
 * A range of dates: quick ranges first, taken at once, then two days on
 * the calendar. An end that is an instant (brushed on a chart) stays that
 * instant until its own day is changed.
 */
function RangeControl({ value, onApply, applyLabel = t("Apply"), timeZone }: FilterControlProps) {
  const parsed = dateRangeSchema.safeParse(value);
  const range: RangeValue | undefined = parsed.success ? parsed.data : undefined;
  const [days, setDays] = useState<DayRange>(
    range?.type === "absolute" ? { from: range.from, to: range.to } : { from: null, to: null },
  );
  const [error, setError] = useState<string | null>(null);
  const quick = pickPeriods(QUICK_RANGES);
  return (
    <div className="dash-filter__form">
      <fieldset className="dash-filter__choices dash-filter__choices--grid">
        <legend className="visually-hidden">{t("Quick ranges")}</legend>
        {quick.map((entry) => {
          const on =
            range?.type === "relative" &&
            samePeriod(entry.period, {
              direction: range.direction,
              amount: range.amount,
              unit: range.unit,
              includeCurrent: range.includeCurrent,
            });
          return (
            <Button
              key={entry.id}
              size="compact"
              variant={on ? "secondary" : "quiet"}
              aria-pressed={on}
              onClick={() => onApply({ type: "relative", ...entry.period })}
            >
              {entry.label}
            </Button>
          );
        })}
      </fieldset>
      <form
        className="dash-filter__calendar"
        onSubmit={(event) => {
          event.preventDefault();
          if (days.from === null && days.to === null) {
            setError(t("Choose a first day, a last day, or both."));
            return;
          }
          onApply({ type: "absolute", from: days.from, to: days.to });
        }}
      >
        <DateRange input={days} onChange={setDays} timeZone={timeZone} />
        {error ? (
          <p className="dash-filter__error" role="alert">
            {error}
          </p>
        ) : null}
        <Actions canClear={hasValue(value)} onClear={() => onApply(null)} applyLabel={applyLabel} />
      </form>
    </div>
  );
}
