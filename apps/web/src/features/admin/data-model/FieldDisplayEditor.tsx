import type { Field, FieldDisplay, Json } from "@novi/core";
import { typeFamily } from "@novi/core";
import { type FocusEvent, type KeyboardEvent, useId, useState } from "react";
import { t } from "../../../i18n/index.ts";
import { InlineTextField, NumberField, Select } from "../../../ui/index.ts";

/**
 * How a field's values are written wherever they appear: a Herceg field
 * display, as charts and tables read it (`format` with `Intl` number
 * options or a `{ time }` pattern). Keys this editor does not show
 * (colors, links, the text for missing values) are kept as they are.
 */

type Display = { [key: string]: Json };

const isObject = (value: Json | undefined): value is { [key: string]: Json } =>
  value !== null && value !== undefined && typeof value === "object" && !Array.isArray(value);

type NumberStyle = "auto" | "number" | "currency" | "percent" | "compact";

function numberStyle(format: Json | undefined): NumberStyle {
  if (!isObject(format)) return "auto";
  if (format.style === "currency") return "currency";
  if (format.style === "percent") return "percent";
  if (format.notation === "compact") return "compact";
  return "number";
}

/** Patterns for times, as Herceg's `{ time }` format writes them, with what each writes. */
function timePatterns(): { value: string; label: string }[] {
  return [
    { value: "%b %-d, %Y", label: "Jan 5, 2026" },
    { value: "%-d %b %Y", label: "5 Jan 2026" },
    { value: "%Y-%m-%d", label: "2026-01-05" },
    { value: "%m/%d/%Y", label: "01/05/2026" },
    { value: "%d/%m/%Y", label: "05/01/2026" },
    { value: "%B %Y", label: "January 2026" },
    { value: "%b %-d, %Y %H:%M", label: "Jan 5, 2026 14:30" },
    { value: "%Y-%m-%d %H:%M:%S", label: "2026-01-05 14:30:00" },
  ];
}

export interface FieldDisplayEditorProps {
  field: Field;
  /** The display shown: what was chosen while it saves, else the field's. */
  display: FieldDisplay | null;
  /** Saves a new display; null for none. */
  onChange: (display: FieldDisplay | null) => void;
  disabled?: boolean;
}

/**
 * What an editor works on while something is typed in it: what it had when
 * the typing began, however the field is read again meanwhile, so what is
 * typed stays, and saving it meets the server's conflict. It ends when the
 * page is given a display, on Escape, and on leaving the control, but for
 * an entry that stays there to be mended.
 */
function useStarted(latest: FieldDisplayEditorProps) {
  const [began, setBegan] = useState<FieldDisplayEditorProps | null>(null);
  const end = () => setBegan(null);
  const { onChange, ...rest } = began ?? latest;
  return {
    started: {
      ...rest,
      onChange: (display: FieldDisplay | null) => {
        end();
        onChange(display);
      },
    },
    typing: {
      onInput: () => setBegan((now) => now ?? latest),
      onKeyDownCapture: (event: KeyboardEvent) => {
        if (event.key === "Escape") end();
      },
      onBlur: (event: FocusEvent<HTMLElement>) => {
        if (!event.target.hasAttribute("data-unread")) end();
      },
    },
  };
}

/** Whether a field's values have a way of being written to choose: numbers and times. */
export function hasDisplayChoices(field: Field): boolean {
  const family = typeFamily(field.baseType);
  return family === "number" || family === "temporal" || field.temporalStorage !== null;
}

export function FieldDisplayEditor(props: FieldDisplayEditorProps) {
  const { started, typing } = useStarted(props);
  const { field, display, onChange, disabled } = started;
  const id = useId();
  const current: Display = display ?? {};
  const format = current.format;

  /** Sets the format, dropping the display when nothing is left in it. */
  const setFormat = (next: Json | undefined) => {
    const copy: Display = { ...current };
    if (next === undefined) delete copy.format;
    else copy.format = next;
    onChange(Object.keys(copy).length === 0 ? null : copy);
  };

  const isTime = typeFamily(field.baseType) === "temporal" || field.temporalStorage !== null;
  if (isTime) {
    const pattern = isObject(format) && typeof format.time === "string" ? format.time : "auto";
    const options = [{ value: "auto", label: t("Automatic") }, ...timePatterns()];
    if (pattern !== "auto" && !options.some((option) => option.value === pattern)) {
      options.push({ value: pattern, label: pattern });
    }
    return (
      <div className="dm-display">
        <label className="dm-label" htmlFor={id}>
          {t("Write times as")}
        </label>
        <Select
          id={id}
          size="compact"
          value={pattern}
          disabled={disabled}
          onValueChange={(value) => setFormat(value === "auto" ? undefined : { time: value })}
          options={options}
        />
      </div>
    );
  }

  const style = numberStyle(format);
  const options = isObject(format) ? format : {};
  const decimals =
    typeof options.maximumFractionDigits === "number" ? options.maximumFractionDigits : null;
  const write = (nextStyle: NumberStyle, patch: Display = {}) => {
    const digits: Display =
      decimals === null ? {} : { minimumFractionDigits: decimals, maximumFractionDigits: decimals };
    switch (nextStyle) {
      case "auto":
        return setFormat(undefined);
      case "number":
        return setFormat({ ...digits, ...patch });
      case "currency":
        return setFormat({
          style: "currency",
          currency: typeof options.currency === "string" ? options.currency : "USD",
          ...digits,
          ...patch,
        });
      case "percent":
        return setFormat({ style: "percent", ...digits, ...patch });
      case "compact":
        return setFormat({ notation: "compact", maximumFractionDigits: 1 });
    }
  };
  return (
    <div className="dm-display">
      <label className="dm-label" htmlFor={id}>
        {t("Write numbers as")}
      </label>
      <Select
        id={id}
        size="compact"
        value={style}
        disabled={disabled}
        onValueChange={(value) => write(value as NumberStyle)}
        options={[
          { value: "auto", label: t("Automatic") },
          { value: "number", label: t("Number"), description: "1,234.5" },
          { value: "currency", label: t("Currency"), description: "$1,234.50" },
          { value: "percent", label: t("Percent of 1"), description: t("0.25 is written 25%") },
          { value: "compact", label: t("Short"), description: "1.2K" },
        ]}
      />
      <div className="dm-display__typed" {...typing}>
        {style === "number" || style === "currency" || style === "percent" ? (
          <>
            <label className="dm-label" htmlFor={`${id}-decimals`}>
              {t("Decimal places")}
            </label>
            <NumberField
              id={`${id}-decimals`}
              size="compact"
              integer
              // Each change is saved, for everyone.
              finished
              min={0}
              max={10}
              value={decimals}
              disabled={disabled}
              placeholder={t("Automatic")}
              onValueChange={(value) => {
                const next: Display = { ...options };
                if (value === null) {
                  delete next.minimumFractionDigits;
                  delete next.maximumFractionDigits;
                } else {
                  next.minimumFractionDigits = value;
                  next.maximumFractionDigits = value;
                }
                setFormat(next);
              }}
            />
          </>
        ) : null}
        {style === "currency" ? (
          <>
            <label className="dm-label" htmlFor={`${id}-currency`}>
              {t("Currency code")}
            </label>
            <CurrencyCode
              id={`${id}-currency`}
              code={typeof options.currency === "string" ? options.currency : "USD"}
              disabled={disabled}
              onSave={(code) => setFormat({ ...options, currency: code })}
            />
          </>
        ) : null}
      </div>
    </div>
  );
}

/**
 * A currency's code, edited where it is: Enter or leaving it saves a
 * complete code, Escape puts back the saved one and saves nothing.
 */
function CurrencyCode({
  id,
  code,
  disabled,
  onSave,
}: {
  id: string;
  code: string;
  disabled: boolean | undefined;
  onSave: (code: string) => void;
}) {
  const [draft, setDraft] = useState<{ text: string; save: typeof onSave; start: string } | null>(
    null,
  );
  return (
    <InlineTextField
      id={id}
      size="compact"
      maxLength={3}
      value={draft?.text ?? code}
      {...(disabled === undefined ? {} : { disabled })}
      spellCheck={false}
      placeholder="USD"
      onChange={(text) =>
        setDraft({ text, save: draft?.save ?? onSave, start: draft?.start ?? code })
      }
      onSave={(typed) => {
        setDraft(null);
        const next = typed.trim().toUpperCase();
        // Only a complete code is a currency `Intl` knows.
        if (/^[A-Z]{3}$/.test(next) && next !== (draft?.start ?? code))
          (draft?.save ?? onSave)(next);
      }}
      onDrop={() => setDraft(null)}
    />
  );
}
