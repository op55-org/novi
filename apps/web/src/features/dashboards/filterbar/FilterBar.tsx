import "./filterbar.css";
import type { Parameter, ParameterValue, ParameterValues } from "@novi/core";
import { hasValue, parameterValuesFor } from "@novi/query";
import { ChevronDown, ChevronLeft, ListFilter, RotateCcw, SlidersHorizontal } from "lucide-react";
import { type ReactNode, type RefObject, useEffect, useRef, useState } from "react";
import { PHONE, useMediaQuery } from "../../../app/media.ts";
import { t } from "../../../i18n/index.ts";
import {
  Button,
  Count,
  Dialog,
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "../../../ui/index.ts";
import { menuButton, movedOn } from "../../../ui/returnFocus.ts";
import type { ValuesSource } from "../../filters/index.ts";
import { currentValue, needsValue } from "../filters.ts";
import { FilterControl, type OpenControl } from "./FilterControl.tsx";
import { valueWords } from "./words.ts";

export interface FilterBarProps {
  parameters: readonly Parameter[];
  /** The values given, by parameter id: null for a filter cleared, none for one left at its default. */
  values: ParameterValues;
  /**
   * Sets a filter's value, or null where the person cleared it; undefined
   * for its default. Keep the two apart: a card's SQL may have a default of
   * its own, which stands for a filter left alone and not for one cleared.
   */
  onChange: (parameter: Parameter, value: ParameterValue | undefined) => void;
  onReset: () => void;
  sourceFor: (parameter: Parameter) => ValuesSource | null;
  /** A filter whose control is asked for (a card waiting for a value), with a count that changes per ask. */
  opened: { id: string; nonce: number } | null;
  editing: boolean;
  /** While editing: opens a filter's settings. */
  onEdit?: ((id: string) => void) | undefined;
  /** While editing: what adds a filter, after the filters. */
  add?: ReactNode;
  /** While editing: why saving refused a filter, by its id. */
  errors?: ReadonlyMap<string, string>;
  /** The report's zone, the one its answers are in: dates and times are written in it. */
  timeZone: string;
  /**
   * For a page with actions that take what an open control holds: given
   * the control that is open. Pressing one marked `TAKES_VALUES` leaves it
   * open for the action to take or to send the person back to, and so does
   * opening a menu whose button is marked, for its entries.
   */
  taking?: RefObject<OpenFilter | null> | undefined;
}

/** Marks the button of an action, or of a menu of them, that takes what an open control holds (`FilterBarProps.taking`). */
export const TAKES_VALUES = { "data-takes-values": "" } as const;

/** The control open in the bar: what it holds, as the bar would give it to `onChange`. */
export interface OpenFilter {
  parameter: Parameter;
  /** Undefined for a value that is the filter's default. */
  take: () => { value: ParameterValue | undefined } | "nothing" | "unfinished";
  close: () => void;
}

/**
 * The dashboard's filters, under its title: each a button that says its
 * value and opens its control. "Reset filters" puts back the defaults.
 * While editing, each opens its settings instead. On a phone the bar is one button that opens a sheet.
 */
export function FilterBar(props: FilterBarProps) {
  const phone = useMediaQuery(PHONE);
  const { parameters, values, editing, add, onReset } = props;
  const changed = parameters.some(
    (parameter) =>
      Object.hasOwn(values, parameter.id) &&
      chosenValue(parameter, values[parameter.id] ?? null) !== undefined,
  );
  if (parameters.length === 0 && !editing) return null;

  if (phone && !editing) return <FilterSheet {...props} changed={changed} />;
  return (
    // biome-ignore lint/a11y/useSemanticElements: a row of buttons that each open a filter, not a set of form fields.
    <div className="dash-filters" role="group" aria-label={t("Filters")}>
      {parameters.map((parameter) => (
        <FilterChip key={parameter.id} {...props} parameter={parameter} />
      ))}
      {add}
      {changed && !editing ? (
        <Button size="compact" variant="quiet" icon={<RotateCcw aria-hidden />} onClick={onReset}>
          {t("Reset filters")}
        </Button>
      ) : null}
    </div>
  );
}

/**
 * What a control's draft belongs to: the filter as it is defined. A dashboard read again may hold
 * another filter under the same id, and a value chosen for the one is none for the other.
 */
const draftOf = (parameter: Parameter) => JSON.stringify(parameter);

/** One filter in the bar: its name and value; its control in a popover. */
function FilterChip({
  parameter,
  values,
  onChange,
  sourceFor,
  opened,
  editing,
  onEdit,
  errors,
  timeZone,
  taking,
}: FilterBarProps & { parameter: Parameter }) {
  const [open, setOpen] = useState(false);
  const button = useRef<HTMLButtonElement>(null);
  const content = useRef<HTMLDivElement>(null);
  const control = useRef<OpenControl>(null);
  useEffect(() => {
    if (!open || !taking) return;
    const own: OpenFilter = {
      parameter,
      take: () => {
        const held = control.current?.take() ?? "nothing";
        return typeof held === "string" ? held : { value: chosenValue(parameter, held.value) };
      },
      close: () => setOpen(false),
    };
    taking.current = own;
    return () => {
      if (taking.current === own) taking.current = null;
    };
  }, [open, parameter, taking]);
  const takes = (target: EventTarget | null) =>
    taking !== undefined &&
    target instanceof Element &&
    (menuButton(target) ?? target).closest("[data-takes-values]") !== null;
  const value = currentValue(parameter, values);
  const words = valueWords(parameter, value, timeZone);
  const missing = needsValue(parameter, values);
  const error = errors?.get(parameter.id);

  useEffect(() => {
    if (opened?.id !== parameter.id) return;
    button.current?.scrollIntoView({ block: "nearest" });
    if (editing) onEdit?.(parameter.id);
    else setOpen(true);
    // Open already, it takes the keyboard back.
    content.current?.querySelector("input")?.focus();
  }, [opened?.nonce]);

  const chip = (
    <button
      ref={button}
      type="button"
      className="dash-filter"
      data-set={words ? "" : undefined}
      data-missing={missing || error ? "" : undefined}
      aria-haspopup="dialog"
      onClick={editing ? () => onEdit?.(parameter.id) : undefined}
    >
      <span className="dash-filter__name">{parameter.name}</span>
      {words ? <span className="dash-filter__value">{words}</span> : null}
      {missing ? <span className="dash-filter__value">{t("needs a value")}</span> : null}
      {error ? <span className="visually-hidden">{error}</span> : null}
      {editing ? (
        <SlidersHorizontal className="dash-filter__icon" aria-hidden />
      ) : (
        <ChevronDown className="dash-filter__icon" aria-hidden />
      )}
    </button>
  );
  if (editing) return chip;
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>{chip}</PopoverTrigger>
      <PopoverContent
        className="dash-filter__popover"
        aria-label={parameter.name}
        onInteractOutside={(event) => {
          if (takes(event.target)) event.preventDefault();
        }}
        onCloseAutoFocus={(event) => {
          // Another filter opened in its place, or the button that took its value, has the keyboard.
          if (movedOn()) event.preventDefault();
        }}
      >
        <div ref={content}>
          <FilterControl
            ref={control}
            key={draftOf(parameter)}
            parameter={parameter}
            value={value}
            source={sourceFor(parameter)}
            timeZone={timeZone}
            onApply={(next) => {
              setOpen(false);
              onChange(parameter, chosenValue(parameter, next));
            }}
          />
        </div>
      </PopoverContent>
    </Popover>
  );
}

/**
 * What is given for a filter whose control was applied: its default is left
 * out, so a link stays short, and one cleared is always said to be.
 */
export function chosenValue(
  parameter: Parameter,
  value: ParameterValue,
): ParameterValue | undefined {
  if (!hasValue(value)) return null;
  return parameterValuesFor(parameter).same(value, parameter.default ?? null) ? undefined : value;
}

/** Puts the keyboard in the first field of a control that opens because its value was asked for. */
function Asked({ by, children }: { by: boolean; children: ReactNode }) {
  const control = useRef<HTMLDivElement>(null);
  // Before the sheet puts it on its first button: a field that has it keeps it.
  useEffect(() => {
    if (by) control.current?.querySelector("input")?.focus();
  }, [by]);
  return <div ref={control}>{children}</div>;
}

/** On a phone: one button for every filter, opening a sheet that lists them and shows one's control. */
function FilterSheet(props: FilterBarProps & { changed: boolean }) {
  const { parameters, values, onChange, sourceFor, opened, onReset, changed, timeZone } = props;
  const [open, setOpen] = useState(false);
  const [chosen, setChosen] = useState<string | null>(null);
  // Opened for one filter's value: its field has the keyboard, and its value closes the sheet.
  const [asked, setAsked] = useState(false);
  useEffect(() => {
    if (!opened) return;
    setChosen(opened.id);
    setAsked(true);
    setOpen(true);
  }, [opened?.nonce]);
  const waits = parameters.some((parameter) => needsValue(parameter, values));
  const set = parameters.filter((parameter) => hasValue(currentValue(parameter, values))).length;
  const parameter = parameters.find((candidate) => candidate.id === chosen);
  const close = () => {
    setOpen(false);
    setChosen(null);
    setAsked(false);
  };
  let body: ReactNode;
  if (parameter) {
    body = (
      <div className="dash-sheet">
        <Button
          size="compact"
          variant="quiet"
          icon={<ChevronLeft aria-hidden />}
          onClick={() => {
            setChosen(null);
            setAsked(false);
          }}
        >
          {t("All filters")}
        </Button>
        <Asked by={asked}>
          <FilterControl
            key={draftOf(parameter)}
            parameter={parameter}
            value={currentValue(parameter, values)}
            source={sourceFor(parameter)}
            timeZone={timeZone}
            onApply={(next) => {
              onChange(parameter, chosenValue(parameter, next));
              if (asked) close();
              else setChosen(null);
            }}
          />
        </Asked>
      </div>
    );
  } else {
    body = (
      <div className="dash-sheet">
        <ul className="dash-sheet__list">
          {parameters.map((each) => {
            const words = valueWords(each, currentValue(each, values), timeZone);
            return (
              <li key={each.id}>
                <button
                  type="button"
                  className="dash-sheet__item"
                  onClick={() => setChosen(each.id)}
                >
                  <span className="dash-filter__name">{each.name}</span>
                  <span className="dash-sheet__value">
                    {words || (needsValue(each, values) ? t("needs a value") : t("All"))}
                  </span>
                </button>
              </li>
            );
          })}
        </ul>
        {changed ? (
          <Button variant="quiet" icon={<RotateCcw aria-hidden />} onClick={onReset}>
            {t("Reset filters")}
          </Button>
        ) : null}
      </div>
    );
  }
  return (
    <div className="dash-filters">
      <Button
        size="compact"
        className="dash-filters__sheet"
        data-missing={waits ? "" : undefined}
        icon={<ListFilter aria-hidden />}
        onClick={() => setOpen(true)}
      >
        {t("Filters")}
        {set > 0 ? <Count value={set} /> : null}
        {waits ? <span className="visually-hidden">{t("needs a value")}</span> : null}
      </Button>
      <Dialog
        open={open}
        onOpenChange={(next) => (next ? setOpen(true) : close())}
        title={parameter ? parameter.name : t("Filters")}
      >
        {body}
      </Dialog>
    </div>
  );
}
