import "./filterbar.css";
import {
  dateRangeSchema,
  type Parameter,
  type ParameterValue,
  type DateRange as RangeValue,
} from "@novi/core";
import { hasValue } from "@novi/query";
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
import { numberValue } from "../filters.ts";
import { outsideList } from "../saved-values.ts";
import { QUICK_RANGES } from "./words.ts";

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
  if (props.source && "options" in props.source) return <ListControl {...props} />;
  switch (props.parameter.type) {
    case "date-range":
      return <RangeControl {...props} />;
    case "boolean":
      return <BooleanControl {...props} />;
    case "date":
      return <DayControl {...props} />;
    case "number":
      return (props.parameter.operator ?? "equals") === "equals" ? (
        <ListControl {...props} />
      ) : (
        <NumberControl {...props} />
      );
    default:
      return <ListControl {...props} />;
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

const listOf = (value: ParameterValue): ChosenValue[] =>
  value === null ? [] : Array.isArray(value) ? value : typeof value === "object" ? [] : [value];

/** Text or numbers: chosen from the list of values, or typed. */
function ListControl({
  parameter,
  value,
  source,
  onApply,
  applyLabel = t("Apply"),
}: FilterControlProps) {
  const [chosen, setChosen] = useState<ChosenValue[]>(listOf(value));
  const operator = parameter.operator ?? "equals";
  const listed =
    (source && "options" in source) || operator === "equals" || operator === "not-equals";
  const invalid = outsideList(parameter, chosen.map(String));
  const numeric = parameter.type === "number";
  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (invalid) return;
    // Numbers keep the text they were typed or listed as: no digit is read through a double.
    const typed = numeric
      ? chosen.flatMap((item) => {
          const number = numberValue(item);
          return number === undefined ? [] : [number];
        })
      : chosen.map(String);
    onApply(typed.length === 0 ? null : parameter.multiple ? typed : (typed[0] ?? null));
  };
  return (
    <form className="dash-filter__form" onSubmit={submit} noValidate>
      <ValuesEditor
        source={listed ? source : null}
        values={chosen}
        onChange={setChosen}
        numeric={numeric}
        label={parameter.name}
        single={!parameter.multiple}
      />
      {invalid ? (
        <p className="dash-filter__error" role="alert">
          {t("The selection includes a value outside the list. Clear it or choose again.")}
        </p>
      ) : null}
      <Actions
        disabled={invalid}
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
  const list = listOf(value).map(String);
  const between = parameter.operator === "between";
  const [from, setFrom] = useState(list[0] ?? "");
  const [to, setTo] = useState(list[1] ?? "");
  const [error, setError] = useState<string | null>(null);
  const errorId = useId();
  const submit = (event: FormEvent) => {
    event.preventDefault();
    const read = (text: string) => (text.trim() === "" ? null : numberValue(text));
    const first = read(from);
    const last = between ? read(to) : null;
    if (first === undefined || last === undefined) {
      setError(t("Type a number, such as 1500 or 12.5."));
      return;
    }
    if (between) {
      if (first === null && last === null) onApply(null);
      else if (first !== null && last !== null) onApply([first, last]);
      else onApply(first ?? last);
    } else onApply(first);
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

/** One day. */
function DayControl({ parameter, value, onApply, applyLabel = t("Apply") }: FilterControlProps) {
  const [day, setDay] = useState(typeof value === "string" ? value : null);
  return (
    <form
      className="dash-filter__form"
      onSubmit={(event) => {
        event.preventDefault();
        onApply(day);
      }}
    >
      <DateField size="compact" aria-label={parameter.name} day={day} onDayChange={setDay} />
      <Actions canClear={hasValue(value)} onClear={() => onApply(null)} applyLabel={applyLabel} />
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
 * the calendar. A range of instants (brushed on a chart) is kept as it is
 * until a day is changed.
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
