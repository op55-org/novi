import {
  dateRangeSchema,
  type Parameter,
  type ParameterValue,
  type DateRange as RangeValue,
} from "@novi/core";
import { hasValue } from "@novi/query";
import { type FormEvent, useState } from "react";
import { t } from "../../../i18n/index.ts";
import { Button, NumberField } from "../../../ui/index.ts";
import {
  type ChosenValue,
  DateRange,
  pickPeriods,
  samePeriod,
  ValuesEditor,
  type ValuesSource,
} from "../../filters/index.ts";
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
}

/**
 * The control for one filter, by its type: a list of values to choose
 * from (searched when long), numbers, a day, quick ranges and a calendar,
 * or yes and no. What is chosen takes effect on Apply (or at once for a
 * quick range or yes and no), so typing never starts a run per keystroke.
 */
export function FilterControl(props: FilterControlProps) {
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
  onClear,
  applyLabel,
}: {
  canClear: boolean;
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
      <Button type="submit" size="compact" variant="primary">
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
  const listed = operator === "equals" || operator === "not-equals";
  const numeric = parameter.type === "number";
  const submit = (event: FormEvent) => {
    event.preventDefault();
    const typed = numeric ? chosen.map(Number).filter(Number.isFinite) : chosen.map(String);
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
      <Actions canClear={hasValue(value)} onClear={() => onApply(null)} applyLabel={applyLabel} />
    </form>
  );
}

/** A number, or two for "between". */
function NumberControl({ parameter, value, onApply, applyLabel = t("Apply") }: FilterControlProps) {
  const list = listOf(value).map(Number);
  const between = parameter.operator === "between";
  const [from, setFrom] = useState<number | null>(list[0] ?? null);
  const [to, setTo] = useState<number | null>(list[1] ?? null);
  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (between) {
      if (from === null && to === null) onApply(null);
      else if (from !== null && to !== null) onApply([from, to]);
      else onApply(from ?? to);
    } else onApply(from);
  };
  return (
    <form className="dash-filter__form" onSubmit={submit} noValidate>
      <div className="filter-pair">
        <NumberField
          aria-label={between ? t("From") : parameter.name}
          size="compact"
          value={from}
          onValueChange={setFrom}
          autoFocus
        />
        {between ? (
          <>
            <span aria-hidden>–</span>
            <NumberField aria-label={t("To")} size="compact" value={to} onValueChange={setTo} />
          </>
        ) : null}
      </div>
      <Actions canClear={hasValue(value)} onClear={() => onApply(null)} applyLabel={applyLabel} />
    </form>
  );
}

/** One day. */
function DayControl({ parameter, value, onApply, applyLabel = t("Apply") }: FilterControlProps) {
  const [day, setDay] = useState(typeof value === "string" ? value : "");
  return (
    <form
      className="dash-filter__form"
      onSubmit={(event) => {
        event.preventDefault();
        onApply(day === "" ? null : day);
      }}
      noValidate
    >
      <input
        type="date"
        className="ui-input"
        data-size="compact"
        aria-label={parameter.name}
        value={day}
        onChange={(event) => setDay(event.target.value)}
      />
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

/** A range of dates: quick ranges first, taken at once, then two days on the calendar. */
function RangeControl({ value, onApply, applyLabel = t("Apply") }: FilterControlProps) {
  const parsed = dateRangeSchema.safeParse(value);
  const range: RangeValue | undefined = parsed.success ? parsed.data : undefined;
  const [days, setDays] = useState<{ from: string | null; to: string | null }>(
    range?.type === "absolute"
      ? { from: range.from?.slice(0, 10) ?? null, to: range.to?.slice(0, 10) ?? null }
      : { from: null, to: null },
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
        noValidate
      >
        <DateRange input={days} onChange={(next) => setDays({ from: next.from, to: next.to })} />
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
