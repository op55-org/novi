import "./input.css";
import { type InputHTMLAttributes, type KeyboardEvent, type Ref, useEffect, useState } from "react";
import { locale } from "../i18n/index.ts";
import { cx } from "./cx.ts";
import { useFieldControl } from "./Field.tsx";

export interface NumberFieldProps
  extends Omit<
    InputHTMLAttributes<HTMLInputElement>,
    "value" | "defaultValue" | "onChange" | "type" | "min" | "max" | "step" | "size"
  > {
  value: number | null;
  /** Called with each number typed, or null when the field is emptied. */
  onValueChange: (value: number | null) => void;
  min?: number;
  max?: number;
  /** What the arrow keys add or take away. */
  step?: number;
  /** Accepts whole numbers only. */
  integer?: boolean;
  invalid?: boolean;
  size?: "default" | "compact";
  ref?: Ref<HTMLInputElement>;
}

const write = (value: number | null) => (value === null ? "" : String(value));

/** Reads what was typed: a number, null for nothing, or undefined for text that is not a number yet. */
function read(text: string, integer: boolean): number | null | undefined {
  const trimmed = text.trim().replace(/\s/g, "");
  if (trimmed === "") return null;
  const pattern = integer ? /^[-+]?\d+$/ : /^[-+]?(\d+\.?\d*|\.\d+)(e[-+]?\d+)?$/i;
  if (!pattern.test(trimmed)) return undefined;
  const value = Number(trimmed);
  return Number.isFinite(value) ? value : undefined;
}

/**
 * A number. The text typed is kept as it is while it is being written
 * ("-", "1."), reported whenever it reads as a number, and put back to the
 * last number when the field is left holding something else. Arrow keys
 * step it within its bounds.
 */
export function NumberField({
  value,
  onValueChange,
  min,
  max,
  step = 1,
  integer = false,
  invalid,
  size = "default",
  className,
  onBlur,
  onKeyDown,
  ...rest
}: NumberFieldProps) {
  const field = useFieldControl({
    id: rest.id,
    "aria-describedby": rest["aria-describedby"],
    invalid,
    required: rest.required,
  });
  const [text, setText] = useState(() => write(value));

  // Follow the value when it changes from outside (a reset, a default).
  useEffect(() => {
    setText((current) => (read(current, integer) === value ? current : write(value)));
  }, [value, integer]);

  const clamp = (n: number) =>
    Math.min(max ?? Number.POSITIVE_INFINITY, Math.max(min ?? Number.NEGATIVE_INFINITY, n));

  const stepBy = (direction: 1 | -1, event: KeyboardEvent<HTMLInputElement>) => {
    event.preventDefault();
    const base = value ?? (direction === 1 ? (min ?? 0) - step : (max ?? 0) + step);
    const next = clamp(Number((base + direction * step).toFixed(10)));
    setText(write(next));
    onValueChange(next);
  };

  return (
    <input
      {...rest}
      {...field}
      type="text"
      inputMode={integer ? "numeric" : "decimal"}
      autoComplete="off"
      role="spinbutton"
      aria-valuenow={value ?? undefined}
      aria-valuemin={min}
      aria-valuemax={max}
      className={cx("ui-input", className)}
      data-size={size}
      value={text}
      onChange={(event) => {
        setText(event.target.value);
        const next = read(event.target.value, integer);
        if (next !== undefined) onValueChange(next);
      }}
      onKeyDown={(event) => {
        onKeyDown?.(event);
        if (event.defaultPrevented || rest.readOnly || rest.disabled) return;
        if (event.key === "ArrowUp") stepBy(1, event);
        else if (event.key === "ArrowDown") stepBy(-1, event);
      }}
      onBlur={(event) => {
        if (read(text, integer) === undefined) setText(write(value));
        onBlur?.(event);
      }}
      lang={locale()}
    />
  );
}
