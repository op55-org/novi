import "./filterbar.css";
import { PARAMETER_LIST_LIMIT, type Parameter } from "@novi/core";
import { hasValue, parameterValuesFor } from "@novi/query";
import { ArrowDown, ArrowUp, Ellipsis, Trash2 } from "lucide-react";
import { type KeyboardEvent, useEffect, useId, useRef, useState } from "react";
import { t } from "../../../i18n/index.ts";
import {
  DateField,
  IconButton,
  Menu,
  Popover,
  PopoverContent,
  PopoverTrigger,
  Select,
  TextField,
} from "../../../ui/index.ts";
import { FilterControl } from "./FilterControl.tsx";
import { valueWords } from "./words.ts";

/** One choice of a filter's own list. */
type Choice = Extract<Parameter["values"], { source: "list" }>["options"][number];

export interface OwnListProps {
  parameter: Parameter;
  options: readonly Choice[];
  /**
   * What a save would refuse of one of them (`parameterIssue`), by its place
   * in the list; that there is none, at the empty line.
   */
  issue: { index: number; message: string } | undefined;
  /** Changes made under one `merge` are one step of undo. */
  onChange: (options: Choice[], merge?: string) => void;
  /** The report's zone, the one its answers are in: periods are written in it. */
  timeZone: string;
}

/**
 * A filter's own list as its editor changes it: a line for each choice,
 * with its value, the label people choose it by when that is not the value,
 * and a menu that moves it or takes it off; then an empty line, which
 * becomes a choice as soon as it has a value. What is typed is the
 * dashboard's draft at every keystroke, as the filter's name is, so
 * nothing waits to be added when the settings are closed or saved. A day
 * that is not finished is a choice without a value: nothing is saved until
 * it is one, or the choice is removed.
 */
export function OwnList({ parameter, options, issue, onChange, timeZone }: OwnListProps) {
  const id = useId();
  // Where its value is being changed, a choice is not called wrong before it is finished.
  const [editing, setEditing] = useState<number | null>(null);
  const list = useRef<HTMLOListElement>(null);
  const [focusOn, setFocusOn] = useState<number | null>(null);
  useEffect(() => {
    if (focusOn === null) return;
    list.current?.children[focusOn]
      ?.querySelector<HTMLElement>("input, button:not([aria-haspopup=menu])")
      ?.focus();
    setFocusOn(null);
  }, [focusOn]);

  const replace = (index: number, choice: Choice, part: string) =>
    onChange(
      index < options.length
        ? options.map((each, at) => (at === index ? choice : each))
        : [...options, choice],
      `values.${index}.${part}`,
    );
  const setValue = (index: number, value: string | number) =>
    replace(index, { ...options[index], value }, "value");
  const setLabel = (index: number, choice: Choice, label: string) =>
    replace(index, label === "" ? { value: choice.value } : { ...choice, label }, "label");
  const remove = (index: number) => {
    onChange(options.filter((_, at) => at !== index));
    // To the choice that took its place, or the empty line after the last.
    setFocusOn(index);
  };
  const move = (index: number, to: number) => {
    const next = [...options];
    const [choice] = next.splice(index, 1);
    if (choice === undefined) return;
    next.splice(to, 0, choice);
    onChange(next);
  };

  const room = parameter.type === "boolean" ? 2 : PARAMETER_LIST_LIMIT;
  const lines: readonly (Choice | null)[] = options.length < room ? [...options, null] : options;
  return (
    <ol className="dash-choices" aria-label={t("Choices")} ref={list}>
      {lines.map((choice, index) => {
        const wrong = issue?.index === index && editing !== index ? issue.message : undefined;
        const errorId = `${id}-${index}`;
        return (
          // A choice is its place in the list, and the empty line becomes the choice typed in it.
          <li key={index} className="dash-choices__line">
            <ValueField
              parameter={parameter}
              value={choice === null ? null : choice.value}
              taken={options}
              label={
                choice === null ? t("Add a choice") : t("Choice {number}", { number: index + 1 })
              }
              describedBy={wrong ? errorId : undefined}
              timeZone={timeZone}
              onChange={(value) => (value === null ? remove(index) : setValue(index, value))}
              onEditing={(on) => setEditing(on ? index : null)}
              onNext={() => setFocusOn(index + 1)}
            />
            {choice === null ? null : (
              <>
                <TextField
                  size="compact"
                  aria-label={t("Label of choice {number}", { number: index + 1 })}
                  placeholder={t("Label")}
                  value={choice.label ?? ""}
                  onChange={(event) => setLabel(index, choice, event.target.value)}
                />
                <Menu
                  align="end"
                  trigger={
                    <IconButton
                      size="compact"
                      variant="quiet"
                      label={t("Options for choice {number}", { number: index + 1 })}
                      icon={<Ellipsis />}
                    />
                  }
                  entries={[
                    {
                      label: t("Move up"),
                      icon: <ArrowUp aria-hidden />,
                      disabled: index === 0,
                      onSelect: () => move(index, index - 1),
                    },
                    {
                      label: t("Move down"),
                      icon: <ArrowDown aria-hidden />,
                      disabled: index === options.length - 1,
                      onSelect: () => move(index, index + 1),
                    },
                    { kind: "separator" },
                    {
                      label: t("Remove"),
                      icon: <Trash2 aria-hidden />,
                      danger: true,
                      onSelect: () => remove(index),
                    },
                  ]}
                />
              </>
            )}
            {wrong ? (
              <p className="dash-choices__error" id={errorId} role="alert">
                {issueWords(parameter, choice, wrong)}
              </p>
            ) : null}
          </li>
        );
      })}
    </ol>
  );
}

/** What is wrong with a line, in words for someone who is at it. */
function issueWords(parameter: Parameter, choice: Choice | null, wrong: string): string {
  if (choice === null) {
    return t(
      "A required filter needs something to choose. Add a value, or choose another source.",
    );
  }
  if (hasValue(choice.value)) return wrong;
  return parameter.type === "date"
    ? t("This choice has no complete day. Give it one, or remove it.")
    : t("This choice has no value. Give it one, or remove it.");
}

/** The value of one choice, in the control its filter's kind has for one; null on the empty line. */
function ValueField({
  parameter,
  value,
  taken,
  label,
  describedBy,
  timeZone,
  onChange,
  onEditing,
  onNext,
}: {
  parameter: Parameter;
  value: Choice["value"] | null;
  /** The choices there are: a yes or no filter offers what is left. */
  taken: readonly Choice[];
  label: string;
  describedBy: string | undefined;
  timeZone: string;
  /** Sets it; null takes the choice off the list. */
  onChange: (value: Choice["value"] | null) => void;
  /** Whether it is being typed in, as it starts and ends. */
  onEditing: (on: boolean) => void;
  onNext: () => void;
}) {
  const [open, setOpen] = useState(false);
  const input = parameterValuesFor(parameter);
  const { type } = parameter;
  const described = { invalid: describedBy !== undefined, "aria-describedby": describedBy };
  switch (type) {
    case "boolean": {
      const key = value === null ? null : input.key(value);
      const others = taken.map((each) => input.key(each.value)).filter((each) => each !== key);
      return (
        <Select
          size="compact"
          aria-label={label}
          placeholder={label}
          // Empty, not absent: a line whose choice was removed shows none.
          value={key ?? ""}
          {...described}
          onValueChange={onChange}
          options={[
            { value: "true", label: t("Yes") },
            { value: "false", label: t("No") },
          ].filter((option) => !others.includes(option.value))}
        />
      );
    }
    case "date":
      return (
        <DateField
          size="compact"
          aria-label={label}
          {...described}
          day={value === null ? null : String(value) || undefined}
          onFocus={() => onEditing(true)}
          onBlur={() => onEditing(false)}
          onDayChange={(day) => {
            if (day !== null || value !== null) onChange(day ?? "");
          }}
          onUnfinished={() => onChange("")}
        />
      );
    case "date-range": {
      // A period is chosen as the filter's own value is, from no list.
      const { values: _values, ...free } = parameter;
      const words = value === null ? "" : valueWords(free, value, timeZone) || String(value);
      return (
        <Popover open={open} onOpenChange={setOpen}>
          <PopoverTrigger asChild>
            <button
              type="button"
              className="dash-filter dash-filter--field"
              aria-label={words ? `${label}: ${words}` : label}
              aria-describedby={describedBy}
            >
              <span className="dash-filter__value">{words || label}</span>
            </button>
          </PopoverTrigger>
          <PopoverContent className="dash-filter__popover" aria-label={label}>
            <FilterControl
              parameter={free}
              value={value}
              timeZone={timeZone}
              source={null}
              onApply={(period) => {
                setOpen(false);
                const written = input.write(period);
                if (typeof written === "string" && written !== "") onChange(written);
                else if (value !== null) onChange(null);
              }}
            />
          </PopoverContent>
        </Popover>
      );
    }
    default:
      return (
        <TextField
          size="compact"
          aria-label={label}
          placeholder={value === null ? label : undefined}
          inputMode={type === "number" ? "decimal" : undefined}
          autoComplete="off"
          spellCheck={false}
          value={value === null ? "" : String(value)}
          {...described}
          onFocus={() => onEditing(true)}
          onBlur={() => onEditing(false)}
          onChange={(event) => onChange(input.asTyped(event.target.value))}
          onKeyDown={(event: KeyboardEvent<HTMLInputElement>) => {
            if (event.key !== "Enter" || event.nativeEvent.isComposing) return;
            event.preventDefault();
            if (value !== null) onNext();
          }}
        />
      );
  }
}
