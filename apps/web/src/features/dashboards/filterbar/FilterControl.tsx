import "./filterbar.css";
import {
  dateRangeSchema,
  type Parameter,
  type ParameterValue,
  type DateRange as RangeValue,
} from "@novi/core";
import { hasValue, parameterValuesFor } from "@novi/query";
import {
  type FormEvent,
  type Ref,
  type RefObject,
  useId,
  useImperativeHandle,
  useRef,
  useState,
} from "react";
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

/**
 * What an open control holds that was not applied: a `value`, `nothing`
 * (what the filter has already), or something `unfinished`, which the
 * control then says, with the keyboard where it is mended.
 */
export type HeldValue = { value: ParameterValue } | "nothing" | "unfinished";

/** An open control, for an action beside it that takes what it holds (Run). */
export interface OpenControl {
  take: () => HeldValue;
}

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
  /** Given while the control is open: what it holds, for an action beside it. */
  ref?: Ref<OpenControl> | undefined;
}

/**
 * What the control of a type is given. `reading` is where it says what it
 * holds as it stands: undefined where that is no value yet, which it then
 * shows, taking the keyboard.
 */
type ControlProps = Omit<FilterControlProps, "ref"> & {
  reading: RefObject<Reading | null>;
};
type Reading = () => ParameterValue | undefined;

/** The first field that is not finished, or the first there is, takes the keyboard. */
function focusField(form: HTMLElement | null) {
  const fields = [...(form?.querySelectorAll("input") ?? [])];
  const field =
    fields.find((each) => each.validity?.badInput) ??
    fields.find((each) => each.getAttribute("aria-invalid") === "true") ??
    fields[0];
  field?.focus();
}

/** Whether a day is begun and not a day yet: its field alone knows (`DateField`). */
const isBegun = (form: HTMLElement | null) =>
  [...(form?.querySelectorAll("input") ?? [])].some((each) => each.validity?.badInput);

/**
 * The control for one filter, by its type: a list of values to choose
 * from (searched when long), numbers, a day, quick ranges and a calendar,
 * or yes and no. What is chosen takes effect on Apply, or on Enter where the
 * filter takes one value (or at once for a quick range or yes and no), so
 * typing never starts a run per keystroke.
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
  const reading = useRef<Reading | null>(null);
  useImperativeHandle(props.ref, () => ({
    take: () => {
      if (reading.current === null) return "nothing";
      const held = reading.current();
      if (held === undefined) return "unfinished";
      return input.same(value, held) ? "nothing" : { value: held };
    },
  }));
  const { ref: _ref, ...given } = props;
  const control = {
    ...given,
    reading,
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
  reading,
}: ControlProps) {
  const input = parameterValuesFor(parameter);
  const initial = input.choices(value);
  const [chosen, setChosen] = useState<ChosenValue[]>(input.pair ? initial.slice(0, 1) : initial);
  const [end, setEnd] = useState<ChosenValue[]>(input.pair ? initial.slice(1) : []);
  // What is typed and not chosen yet counts once it is asked for: on Apply, Enter, or Run.
  const [typing, setTyping] = useState({ from: "", to: "" });
  const [asked, setAsked] = useState(false);
  const form = useRef<HTMLFormElement>(null);
  const withTyped = (values: ChosenValue[], text: string): ChosenValue[] =>
    text === "" ? values : input.many ? [...values, text] : [text];
  const held = { from: withTyped(chosen, typing.from), to: withTyped(end, typing.to) };
  const items = asked ? [...held.from, ...held.to] : [...chosen, ...end];
  const outside = input.outside(items);
  const selected = input.selected(items);
  const error = outside
    ? t("The selection includes a value outside the list. Clear it or choose again.")
    : (asked ? held.to : end).length && !(asked ? held.from : chosen).length
      ? t("Choose where the range starts.")
      : selected === undefined
        ? t("Choose a value that fits this filter.")
        : undefined;
  const read = (from = held.from, to = held.to) => {
    const items = [...from, ...to];
    const found = input.selected(items);
    if (found !== undefined && !input.outside(items) && !(to.length && !from.length)) return found;
    setAsked(true);
    focusField(form.current);
    return undefined;
  };
  useImperativeHandle(reading, () => read);
  const apply = (found: ParameterValue | undefined) => {
    if (found !== undefined) onApply(found);
  };
  const field = (
    label: string,
    end: "from" | "to",
    values: ChosenValue[],
    change: (values: ChosenValue[]) => void,
  ) => (
    <ValuesEditor
      source={source}
      values={values}
      onChange={change}
      onTake={input.many || input.pair ? undefined : (value) => apply(read([value]))}
      onTyping={(text) => {
        setTyping((now) => ({ ...now, [end]: text }));
        setAsked(false);
      }}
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
    <form
      ref={form}
      className="dash-filter__form"
      onSubmit={(event) => {
        event.preventDefault();
        apply(read());
      }}
      noValidate
    >
      {input.pair ? (
        <div className="filter-pair">
          <div>
            {t("From")}
            {field(t("From"), "from", chosen, setChosen)}
          </div>
          <div>
            {t("To")}
            {field(t("To"), "to", end, setEnd)}
          </div>
        </div>
      ) : (
        field(parameter.name, "from", chosen, setChosen)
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
function NumberControl({
  parameter,
  value,
  onApply,
  applyLabel = t("Apply"),
  reading,
}: ControlProps) {
  const input = parameterValuesFor(parameter);
  const list = input.choices(value).map(String);
  const between = input.pair;
  const [from, setFrom] = useState(list[0] ?? "");
  const [to, setTo] = useState(list[1] ?? "");
  const [error, setError] = useState<string | null>(null);
  const errorId = useId();
  const form = useRef<HTMLFormElement>(null);
  const refuse = (why: string) => {
    setError(why);
    focusField(form.current);
    return undefined;
  };
  const read = () => {
    const items = (between ? [from, to] : [from]).filter((text) => text.trim() !== "");
    const selected = input.selected(items);
    if (selected === undefined) return refuse(t("Type a number, such as 1500 or 12.5."));
    if (between && to.trim() && !from.trim()) return refuse(t("Choose where the range starts."));
    return selected;
  };
  useImperativeHandle(reading, () => read);
  const submit = (event: FormEvent) => {
    event.preventDefault();
    const found = read();
    if (found !== undefined) onApply(found);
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
    <form ref={form} className="dash-filter__form" onSubmit={submit} noValidate>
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
function DayControl({ parameter, value, onApply, applyLabel = t("Apply"), reading }: ControlProps) {
  const input = parameterValuesFor(parameter);
  const days = input.choices(value).map(String);
  const [day, setDay] = useState(days[0] ?? null);
  const [to, setTo] = useState(days[1] ?? null);
  const form = useRef<HTMLFormElement>(null);
  const read = () => {
    const selected =
      isBegun(form.current) || (to && !day)
        ? undefined
        : input.selected([day, to].filter((v): v is string => v !== null));
    if (selected === undefined) focusField(form.current);
    return selected;
  };
  useImperativeHandle(reading, () => read);
  return (
    <form
      ref={form}
      className="dash-filter__form"
      onSubmit={(event) => {
        event.preventDefault();
        const found = read();
        if (found !== undefined) onApply(found);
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
function BooleanControl({ value, onApply }: ControlProps) {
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
function RangeControl({
  value,
  onApply,
  applyLabel = t("Apply"),
  timeZone,
  reading,
}: ControlProps) {
  const parsed = dateRangeSchema.safeParse(value);
  const range: RangeValue | undefined = parsed.success ? parsed.data : undefined;
  const [days, setDays] = useState<DayRange>(
    range?.type === "absolute" ? { from: range.from, to: range.to } : { from: null, to: null },
  );
  const [error, setError] = useState<string | null>(null);
  const quick = pickPeriods(QUICK_RANGES);
  const form = useRef<HTMLFormElement>(null);
  useImperativeHandle(reading, () => () => {
    if (isBegun(form.current)) {
      focusField(form.current);
      return undefined;
    }
    // No day chosen says nothing of the period there is.
    if (days.from === null && days.to === null) return value;
    return { type: "absolute", from: days.from, to: days.to };
  });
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
        ref={form}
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
