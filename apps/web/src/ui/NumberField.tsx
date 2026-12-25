import "./input.css";
import {
  type InputHTMLAttributes,
  type KeyboardEvent,
  type Ref,
  useEffect,
  useId,
  useImperativeHandle,
  useRef,
  useState,
} from "react";
import { locale, t } from "../i18n/index.ts";
import { cx } from "./cx.ts";
import { useFieldControl } from "./Field.tsx";

export interface NumberFieldProps
  extends Omit<
    InputHTMLAttributes<HTMLInputElement>,
    "value" | "defaultValue" | "onChange" | "type" | "min" | "max" | "step" | "size"
  > {
  value: number | null;
  /**
   * Called with each number typed, or null when the field is emptied. When
   * what is typed stops being one ("25" on the way to "25k"), called with
   * the value the edit began from: no part of it is ever the value.
   */
  onValueChange: (value: number | null) => void;
  min?: number;
  max?: number;
  /** What the arrow keys add or take away. */
  step?: number;
  /** Accepts whole numbers only, up to those a JavaScript number holds exactly. */
  integer?: boolean;
  invalid?: boolean;
  size?: "default" | "compact";
  ref?: Ref<HTMLInputElement>;
}

const write = (value: number | null) => (value === null ? "" : String(value));

/** Reads all of what was typed: a number, null for nothing, or undefined for text that is not one. */
function read(text: string, integer: boolean): number | null | undefined {
  const trimmed = text.trim().replace(/\s/g, "");
  if (trimmed === "") return null;
  const pattern = integer ? /^[-+]?\d+$/ : /^[-+]?(\d+\.?\d*|\.\d+)(e[-+]?\d+)?$/i;
  if (!pattern.test(trimmed)) return undefined;
  const value = Number(trimmed);
  return (integer ? Number.isSafeInteger(value) : Number.isFinite(value)) ? value : undefined;
}

/** Why `text`, which does not read as a number, does not. */
function problemOf(text: string, integer: boolean): string {
  if (/^[-+\d\s]+$/.test(text) && /\d/.test(text)) return t("This number is too large.");
  return integer ? t("Write a whole number.") : t("Write a number.");
}

/**
 * Whether a number field of `form` holds text that is not a number. The
 * form is not submitted while one does; what sends its values otherwise (a
 * button that tests them) asks here first.
 */
export function holdsUnreadNumber(form: HTMLFormElement | null): boolean {
  return Array.from(form?.elements ?? []).some(
    (each) => each instanceof HTMLInputElement && each.validity.customError,
  );
}

/**
 * A number. The text typed is kept as it is, and is the value only while
 * all of it reads as a number: what does not ("1.5" of a whole number,
 * "25k") is refused here, in the field, which says so once it is left or
 * entered, and keeps its form from being submitted. The value is then the
 * one the edit began from. Arrow keys step it within its bounds.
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
  onFocus,
  onBlur,
  onKeyDown,
  onInvalid,
  ref,
  ...rest
}: NumberFieldProps) {
  const [text, setText] = useState(() => write(value));
  /** The value the edit began from. */
  const [start, setStart] = useState(value);
  /** Whether text that is not a number is said to be none: not while it is first typed ("-"). */
  const [checked, setChecked] = useState(false);
  const [seen, setSeen] = useState(value);
  const number = read(text, integer);
  // Follow the value when it changes from outside (a reset, a default), and not for what was typed.
  if (!Object.is(seen, value)) {
    setSeen(value);
    if (number !== value && !(number === undefined && value === start)) {
      setStart(value);
      setText(write(value));
      setChecked(false);
    }
  }

  const problem = number === undefined && !rest.disabled ? problemOf(text, integer) : null;
  const shown = checked ? problem : null;
  const problemId = useId();
  const field = useFieldControl({
    id: rest.id,
    "aria-describedby":
      [shown ? problemId : null, rest["aria-describedby"]].filter(Boolean).join(" ") || undefined,
    invalid: invalid || shown !== null,
    required: rest.required,
  });

  const input = useRef<HTMLInputElement>(null);
  useImperativeHandle(ref, () => input.current as HTMLInputElement);
  useEffect(() => {
    const element = input.current;
    element?.setCustomValidity(problem ?? "");
    const form = element?.form;
    if (!form || problem === null) return;
    // A form that shows its own messages (`noValidate`) is submitted whatever its fields hold.
    const refuse = (event: SubmitEvent) => {
      event.preventDefault();
      event.stopImmediatePropagation();
      setChecked(true);
      element.focus();
    };
    form.addEventListener("submit", refuse, { capture: true });
    return () => form.removeEventListener("submit", refuse, { capture: true });
  }, [problem]);

  const clamp = (n: number) =>
    Math.min(max ?? Number.POSITIVE_INFINITY, Math.max(min ?? Number.NEGATIVE_INFINITY, n));

  const stepBy = (direction: 1 | -1, event: KeyboardEvent<HTMLInputElement>) => {
    event.preventDefault();
    const base = value ?? (direction === 1 ? (min ?? 0) - step : (max ?? 0) + step);
    const next = clamp(Number((base + direction * step).toFixed(10)));
    setText(write(next));
    setChecked(false);
    onValueChange(next);
  };

  return (
    <>
      <input
        {...rest}
        {...field}
        ref={input}
        type="text"
        inputMode={integer ? "numeric" : "decimal"}
        autoComplete="off"
        role="spinbutton"
        aria-valuenow={number === undefined ? undefined : (value ?? undefined)}
        aria-valuemin={min}
        aria-valuemax={max}
        className={cx("ui-input", className)}
        data-size={size}
        value={text}
        onChange={(event) => {
          setText(event.target.value);
          const next = read(event.target.value, integer);
          if (next !== undefined) {
            setChecked(false);
            onValueChange(next);
          } else if (value !== start) onValueChange(start);
        }}
        onFocus={(event) => {
          setStart(value);
          onFocus?.(event);
        }}
        onKeyDown={(event) => {
          onKeyDown?.(event);
          // Escape drops what is no number, as it drops any edit.
          if (event.key === "Escape" && number === undefined && !event.nativeEvent.isComposing) {
            setText(write(value));
            setChecked(false);
          }
          if (event.defaultPrevented || rest.readOnly || rest.disabled) return;
          if (event.key === "ArrowUp") stepBy(1, event);
          else if (event.key === "ArrowDown") stepBy(-1, event);
          else if (event.key === "Enter") setChecked(true);
        }}
        onBlur={(event) => {
          setChecked(true);
          onBlur?.(event);
        }}
        onInvalid={(event) => {
          // Said under the field, as the app says everything else, and not in the browser's bubble.
          if (problem !== null) {
            event.preventDefault();
            event.currentTarget.focus();
            setChecked(true);
          }
          onInvalid?.(event);
        }}
        lang={locale()}
      />
      {shown ? (
        <span className="ui-number__problem" id={problemId} role="alert">
          {shown}
        </span>
      ) : null}
    </>
  );
}
