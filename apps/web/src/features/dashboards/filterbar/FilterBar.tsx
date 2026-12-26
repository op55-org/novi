import "./filterbar.css";
import type { Parameter, ParameterValue, ParameterValues } from "@novi/core";
import { hasValue, parameterValuesFor } from "@novi/query";
import {
  ChevronDown,
  ChevronLeft,
  ListFilter,
  Plus,
  RotateCcw,
  SlidersHorizontal,
} from "lucide-react";
import { type ReactNode, useEffect, useRef, useState } from "react";
import { PHONE, useMediaQuery } from "../../../app/media.ts";
import { t } from "../../../i18n/index.ts";
import {
  Button,
  Count,
  Dialog,
  Menu,
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "../../../ui/index.ts";
import type { ValuesSource } from "../../filters/index.ts";
import { currentValue, filterKinds, needsValue } from "../filters.ts";
import { FilterControl } from "./FilterControl.tsx";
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
  /** While editing: adds a filter of a kind. */
  onAdd?: ((type: Parameter["type"]) => void) | undefined;
  /** While editing: why saving refused a filter, by its id. */
  errors?: ReadonlyMap<string, string>;
  /** The report's zone, the one its answers are in: dates and times are written in it. */
  timeZone: string;
}

/**
 * The dashboard's filters, under its title: each a button that says its
 * value and opens its control. "Reset filters" puts back the defaults.
 * While editing, each opens its settings instead, and "Add a filter" asks
 * what kind. On a phone the bar is one button that opens a sheet.
 */
export function FilterBar(props: FilterBarProps) {
  const phone = useMediaQuery(PHONE);
  const { parameters, values, editing, onAdd, onReset } = props;
  const changed = parameters.some(
    (parameter) =>
      Object.hasOwn(values, parameter.id) &&
      applied(parameter, values[parameter.id] ?? null) !== undefined,
  );
  if (parameters.length === 0 && !editing) return null;

  const add = onAdd ? (
    <Menu
      trigger={
        <Button size="compact" variant="quiet" icon={<Plus aria-hidden />}>
          {t("Add a filter")}
        </Button>
      }
      entries={filterKinds().map((kind) => ({
        label: kind.label,
        onSelect: () => onAdd(kind.type),
      }))}
    />
  ) : null;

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
}: FilterBarProps & { parameter: Parameter }) {
  const [open, setOpen] = useState(false);
  const button = useRef<HTMLButtonElement>(null);
  const value = currentValue(parameter, values);
  const words = valueWords(parameter, value, timeZone);
  const missing = needsValue(parameter, values);
  const error = errors?.get(parameter.id);

  useEffect(() => {
    if (opened?.id !== parameter.id) return;
    button.current?.scrollIntoView({ block: "nearest" });
    if (editing) onEdit?.(parameter.id);
    else setOpen(true);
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
      <PopoverContent className="dash-filter__popover" aria-label={parameter.name}>
        <FilterControl
          key={draftOf(parameter)}
          parameter={parameter}
          value={value}
          source={sourceFor(parameter)}
          timeZone={timeZone}
          onApply={(next) => {
            setOpen(false);
            onChange(parameter, applied(parameter, next));
          }}
        />
      </PopoverContent>
    </Popover>
  );
}

/**
 * What is given for a filter whose control was applied: its default is left
 * out, so a link stays short, and one cleared is always said to be.
 */
function applied(parameter: Parameter, value: ParameterValue): ParameterValue | undefined {
  if (!hasValue(value)) return null;
  return parameterValuesFor(parameter).same(value, parameter.default ?? null) ? undefined : value;
}

/** On a phone: one button for every filter, opening a sheet that lists them and shows one's control. */
function FilterSheet(props: FilterBarProps & { changed: boolean }) {
  const { parameters, values, onChange, sourceFor, opened, onReset, changed, timeZone } = props;
  const [open, setOpen] = useState(false);
  const [chosen, setChosen] = useState<string | null>(null);
  useEffect(() => {
    if (!opened) return;
    setChosen(opened.id);
    setOpen(true);
  }, [opened?.nonce]);
  const set = parameters.filter((parameter) => hasValue(currentValue(parameter, values))).length;
  const parameter = parameters.find((candidate) => candidate.id === chosen);
  let body: ReactNode;
  if (parameter) {
    body = (
      <div className="dash-sheet">
        <Button
          size="compact"
          variant="quiet"
          icon={<ChevronLeft aria-hidden />}
          onClick={() => setChosen(null)}
        >
          {t("All filters")}
        </Button>
        <FilterControl
          key={draftOf(parameter)}
          parameter={parameter}
          value={currentValue(parameter, values)}
          source={sourceFor(parameter)}
          timeZone={timeZone}
          onApply={(next) => {
            onChange(parameter, applied(parameter, next));
            setChosen(null);
          }}
        />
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
                  <span className="dash-sheet__value">{words || t("All")}</span>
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
      <Button size="compact" icon={<ListFilter aria-hidden />} onClick={() => setOpen(true)}>
        {t("Filters")}
        {set > 0 ? <Count value={set} /> : null}
      </Button>
      <Dialog
        open={open}
        onOpenChange={(next) => {
          setOpen(next);
          if (!next) setChosen(null);
        }}
        title={parameter ? parameter.name : t("Filters")}
      >
        {body}
      </Dialog>
    </div>
  );
}

/** The kinds of filter, for a menu of "Add a filter" elsewhere. */
