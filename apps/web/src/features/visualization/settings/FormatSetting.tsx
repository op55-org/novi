import type { Json, ResultColumn } from "@novi/core";
import { family, ownValue } from "@novi/viz";
import { Plus, X } from "lucide-react";
import { type ReactNode, useId } from "react";
import { t } from "../../../i18n/index.ts";
import { Button, IconButton, NumberField, Select, Switch, TextField } from "../../../ui/index.ts";
import { isChanged, type SettingPath, storedAt } from "../sparse.ts";
import type { HeldPart, PanelContext } from "./context.ts";
import { PaletteSelect } from "./controls.tsx";
import { SettingRow } from "./SettingRow.tsx";

/**
 * How a column's values are written: a Herceg field display (its format,
 * its text for missing values, its colors by value), edited once per
 * column and used on axes, in tooltips, legends, and cells alike. Keys the
 * editor does not show (mappings, links) are kept as they are.
 */
type Display = { [key: string]: Json };

type NumberStyle =
  | "auto"
  | "number"
  | "currency"
  | "percent"
  | "compact"
  | "scientific"
  | "duration";

const DURATION_UNITS = ["millisecond", "second", "minute", "hour", "day"] as const;

/** Patterns for times, as Herceg's `{ time }` format writes them. */
const TIME_PATTERNS = [
  "%b %-d, %Y",
  "%-d %b %Y",
  "%Y-%m-%d",
  "%m/%d/%Y",
  "%B %Y",
  "%b %Y",
  "Q%q %Y",
  "%Y",
  "%b %-d, %Y %H:%M",
  "%Y-%m-%d %H:%M:%S",
  "%H:%M",
] as const;

/** What each time pattern writes, shown as an example of a day in the afternoon. */
function timeExample(pattern: string): string {
  const examples: Record<string, string> = {
    "%b %-d, %Y": "Jan 5, 2026",
    "%-d %b %Y": "5 Jan 2026",
    "%Y-%m-%d": "2026-01-05",
    "%m/%d/%Y": "01/05/2026",
    "%B %Y": "January 2026",
    "%b %Y": "Jan 2026",
    "Q%q %Y": "Q1 2026",
    "%Y": "2026",
    "%b %-d, %Y %H:%M": "Jan 5, 2026 14:30",
    "%Y-%m-%d %H:%M:%S": "2026-01-05 14:30:00",
    "%H:%M": "14:30",
  };
  return ownValue(examples, pattern) ?? pattern;
}

const isObject = (value: Json | undefined): value is { [key: string]: Json } =>
  value !== null && value !== undefined && typeof value === "object" && !Array.isArray(value);

function numberStyle(format: Json | undefined): NumberStyle {
  if (!isObject(format)) return "auto";
  if ("duration" in format) return "duration";
  if (format.style === "currency") return "currency";
  if (format.style === "percent") return "percent";
  if (format.notation === "compact") return "compact";
  if (format.notation === "scientific") return "scientific";
  return "number";
}

/** The Intl options a style writes, keeping the digits and grouping chosen. */
function numberFormat(style: NumberStyle, previous: Json | undefined): Json | undefined {
  const old = isObject(previous) ? previous : {};
  const digits: Display =
    typeof old.maximumFractionDigits === "number"
      ? {
          minimumFractionDigits: old.maximumFractionDigits,
          maximumFractionDigits: old.maximumFractionDigits,
        }
      : {};
  const grouping: Display = old.useGrouping === false ? { useGrouping: false } : {};
  switch (style) {
    case "auto":
      return undefined;
    case "number":
      return { ...digits, ...grouping };
    case "currency":
      return {
        style: "currency",
        currency: typeof old.currency === "string" ? old.currency : "USD",
        ...digits,
        ...grouping,
      };
    case "percent":
      return { style: "percent", ...digits };
    case "compact":
      return { notation: "compact", maximumFractionDigits: 1 };
    case "scientific":
      return { notation: "scientific", ...digits };
    case "duration":
      return { duration: typeof old.duration === "string" ? old.duration : "second" };
  }
}

export interface FormatSettingProps {
  label: string;
  help?: string | undefined;
  path: SettingPath;
  column: ResultColumn;
  context: PanelContext;
}

export function FormatSetting({ label, help, path, column, context }: FormatSettingProps) {
  const stored = storedAt(context.stored, path);
  const display: Display = isObject(stored) ? stored : {};
  const kind = family(column);

  /** Changes keys of the display; a key given undefined goes, and an empty display goes too. */
  const update = (patch: { [key: string]: Json | undefined }) => {
    const next: Display = { ...display };
    for (const [key, value] of Object.entries(patch)) {
      if (value === undefined) delete next[key];
      else next[key] = value;
    }
    if (Object.keys(next).length === 0) context.reset(path);
    else context.set(path, next);
  };

  const hold = (key: string, part: HeldPart) => context.hold([...path, key], part);

  return (
    <SettingRow
      label={label}
      help={help}
      changed={isChanged(context.stored, path)}
      onReset={() => context.reset(path)}
      labelAs="group"
    >
      {() => (
        <div className="viz-format">
          {kind === "number" ? (
            <NumberFormat display={display} update={update} hold={hold} />
          ) : kind === "temporal" ? (
            <TimeFormat display={display} update={update} />
          ) : null}
          <FormatField label={t("Missing values")}>
            {(id) => (
              <TextField
                id={id}
                size="compact"
                value={typeof display.missing === "string" ? display.missing : ""}
                placeholder={t("Empty")}
                onChange={(event) =>
                  update({ missing: event.target.value === "" ? undefined : event.target.value })
                }
              />
            )}
          </FormatField>
          {kind === "number" ? (
            <Thresholds display={display} update={update} hold={hold} />
          ) : null}
        </div>
      )}
    </SettingRow>
  );
}

type Update = (patch: { [key: string]: Json | undefined }) => void;

interface NumbersProps {
  display: Display;
  update: Update;
  /** Holds what one field edits of a key of the display (`PanelContext.hold`). */
  hold: (key: string, part: HeldPart) => () => void;
}

function NumberFormat({ display, update, hold }: NumbersProps) {
  const format = display.format;
  const style = numberStyle(format);
  const options = isObject(format) ? format : {};
  const styles: { value: NumberStyle; label: string }[] = [
    { value: "auto", label: t("Automatic") },
    { value: "number", label: t("Number") },
    { value: "currency", label: t("Currency") },
    { value: "percent", label: t("Percent") },
    { value: "compact", label: t("Short (1.2K)") },
    { value: "scientific", label: t("Scientific") },
    { value: "duration", label: t("Duration") },
  ];
  const decimals =
    typeof options.maximumFractionDigits === "number" ? options.maximumFractionDigits : null;
  const set = (patch: { [key: string]: Json | undefined }) => {
    const next: Display = { ...options };
    for (const [key, value] of Object.entries(patch)) {
      if (value === undefined) delete next[key];
      else next[key] = value;
    }
    update({ format: next });
  };
  return (
    <>
      <FormatField label={t("Write as")}>
        {(id) => (
          <Select
            id={id}
            size="compact"
            value={style}
            onValueChange={(value) =>
              update({ format: numberFormat(value as NumberStyle, format) })
            }
            options={styles}
          />
        )}
      </FormatField>
      {style === "number" ||
      style === "currency" ||
      style === "percent" ||
      style === "scientific" ? (
        <FormatField label={t("Decimal places")}>
          {(id) => (
            <NumberField
              id={id}
              size="compact"
              integer
              min={0}
              max={10}
              value={decimals}
              hold={() =>
                hold("format", {
                  values: [["minimumFractionDigits"], ["maximumFractionDigits"]],
                })
              }
              placeholder={t("Automatic")}
              onValueChange={(value) =>
                set(
                  value === null
                    ? { minimumFractionDigits: undefined, maximumFractionDigits: undefined }
                    : { minimumFractionDigits: value, maximumFractionDigits: value },
                )
              }
            />
          )}
        </FormatField>
      ) : null}
      {style === "currency" ? (
        <FormatField label={t("Currency code")}>
          {(id) => (
            <TextField
              id={id}
              size="compact"
              maxLength={3}
              value={typeof options.currency === "string" ? options.currency : ""}
              placeholder="USD"
              spellCheck={false}
              onChange={(event) => {
                const code = event.target.value.toUpperCase();
                // Only a complete code is a currency Intl knows; keep the last one until then.
                if (/^[A-Z]{3}$/.test(code)) set({ currency: code });
              }}
            />
          )}
        </FormatField>
      ) : null}
      {style === "duration" ? (
        <FormatField label={t("Values are in")}>
          {(id) => (
            <Select
              id={id}
              size="compact"
              value={typeof options.duration === "string" ? options.duration : "second"}
              onValueChange={(unit) => update({ format: { duration: unit } })}
              options={DURATION_UNITS.map((unit) => ({ value: unit, label: durationLabel(unit) }))}
            />
          )}
        </FormatField>
      ) : null}
      {style === "number" || style === "currency" ? (
        <Switch
          checked={options.useGrouping !== false}
          onCheckedChange={(on) => set({ useGrouping: on ? undefined : false })}
        >
          {t("Thousands separators")}
        </Switch>
      ) : null}
    </>
  );
}

function durationLabel(unit: (typeof DURATION_UNITS)[number]): string {
  switch (unit) {
    case "millisecond":
      return t("Milliseconds");
    case "second":
      return t("Seconds");
    case "minute":
      return t("Minutes");
    case "hour":
      return t("Hours");
    case "day":
      return t("Days");
  }
}

function TimeFormat({ display, update }: { display: Display; update: Update }) {
  const format = display.format;
  const pattern = isObject(format) && typeof format.time === "string" ? format.time : "auto";
  const options = [
    { value: "auto", label: t("Automatic") },
    ...TIME_PATTERNS.map((value) => ({ value, label: timeExample(value) })),
  ];
  if (pattern !== "auto" && !TIME_PATTERNS.includes(pattern as (typeof TIME_PATTERNS)[number])) {
    options.push({ value: pattern, label: pattern });
  }
  return (
    <FormatField label={t("Write as")}>
      {(id) => (
        <Select
          id={id}
          size="compact"
          value={pattern}
          onValueChange={(value) =>
            update({ format: value === "auto" ? undefined : { time: value } })
          }
          options={options}
        />
      )}
    </FormatField>
  );
}

interface Step {
  value: number | null;
  color: string;
}

/** Colors by value: a base color, and from each value up, another. */
function Thresholds({ display, update, hold }: NumbersProps) {
  const thresholds = isObject(display.thresholds) ? display.thresholds : null;
  const base = typeof thresholds?.base === "string" ? thresholds.base : null;
  const steps: Step[] = Array.isArray(thresholds?.steps)
    ? thresholds.steps.flatMap((step): Step[] =>
        isObject(step) && typeof step.color === "string"
          ? [{ value: typeof step.value === "number" ? step.value : null, color: step.color }]
          : [],
      )
    : [];
  const written = (nextBase: string | null, nextSteps: Step[]): Json => ({
    ...(nextBase !== null ? { base: nextBase } : {}),
    steps: nextSteps.map((step) => ({ value: step.value ?? 0, color: step.color })),
  });
  const write = (nextBase: string | null, nextSteps: Step[]) => {
    if (nextBase === null && nextSteps.length === 0) {
      update({ thresholds: undefined });
      return;
    }
    update({ thresholds: written(nextBase, nextSteps) });
  };
  return (
    <fieldset className="viz-format__thresholds">
      <legend>{t("Colors by value")}</legend>
      <FormatField label={t("Below every step")}>
        {(id) => (
          <PaletteSelect
            id={id}
            label={t("Color below every step")}
            automaticLabel={t("None")}
            value={base}
            onChange={(color) => write(color, steps)}
          />
        )}
      </FormatField>
      {steps.map((step, index) => (
        <div key={index} className="viz-bands__row">
          <NumberField
            size="compact"
            aria-label={t("Step {number} starts at", { number: index + 1 })}
            value={step.value}
            hold={() =>
              hold("thresholds", {
                values: [["steps", String(index), "value"]],
                written: written(base, steps),
              })
            }
            onValueChange={(value) =>
              write(
                base,
                steps.map((other, at) => (at === index ? { ...other, value } : other)),
              )
            }
          />
          <PaletteSelect
            label={t("Step {number}'s color", { number: index + 1 })}
            automaticLabel={t("None")}
            value={step.color}
            onChange={(color) =>
              color === null
                ? write(
                    base,
                    steps.filter((_, at) => at !== index),
                  )
                : write(
                    base,
                    steps.map((other, at) => (at === index ? { ...other, color } : other)),
                  )
            }
          />
          <IconButton
            size="compact"
            icon={<X />}
            label={t("Remove step {number}", { number: index + 1 })}
            onClick={() =>
              write(
                base,
                steps.filter((_, at) => at !== index),
              )
            }
          />
        </div>
      ))}
      <Button
        size="compact"
        variant="quiet"
        icon={<Plus />}
        onClick={() =>
          write(base, [...steps, { value: (steps.at(-1)?.value ?? 0) + 1, color: "#109e7f" }])
        }
      >
        {t("Add a step")}
      </Button>
    </fieldset>
  );
}

/** A control of a format, named by a label that points at it. */
function FormatField({ label, children }: { label: string; children: (id: string) => ReactNode }) {
  const id = useId();
  return (
    <div className="viz-format__field">
      <label htmlFor={id}>{label}</label>
      {children(id)}
    </div>
  );
}
