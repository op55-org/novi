import "./input.css";
import { numberLiteral } from "@novi/query";
import {
  type InputHTMLAttributes,
  type KeyboardEvent,
  type Ref,
  useEffect,
  useId,
  useLayoutEffect,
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
   * Called with each number typed, or null when the field is emptied; with
   * the value from before the edit once what is typed is no number, or is
   * dropped.
   */
  onValueChange: (value: number | null) => void;
  /**
   * Called as an edit begins. What it returns puts back all that was there
   * before the edit, in place of `onValueChange` with the value alone: for
   * a page that holds more than the number, such as whether it was chosen.
   */
  hold?: () => () => void;
  /**
   * Gives a number once it is finished (Enter, leaving the field, an arrow
   * key), and none typed on the way to it: for a page that saves what it
   * is given.
   */
  finished?: boolean;
  min?: number;
  max?: number;
  /** What the arrow keys add or take away. */
  step?: number;
  /** Accepts whole numbers only, in digits, up to those a JavaScript number holds exactly. */
  integer?: boolean;
  invalid?: boolean;
  size?: "default" | "compact";
  ref?: Ref<HTMLInputElement>;
}

const write = (value: number | null) => (value === null ? "" : String(value));

/** What is typed, read whole: a number, null for nothing, or why it is no number. */
type Entry = { value: number | null } | { problem: Problem };

/** `unfinished` is a number's beginning ("-", "1e"); `digits`, more of them than a double holds. */
type Problem = "unfinished" | "number" | "whole" | "digits";

const NUMBER = /^[-+]?(\d+\.?\d*|\.\d+)(e[-+]?\d+)?$/i;
const BEGINNING = /^[-+]?(\.?|(\d+\.?\d*|\.\d+)e[-+]?)$/i;
const SIGN = /^[-+]$/;
const DIGITS = /^[-+]?\d+$/;
const WITH_POINT = /^[-+]?(\d+\.\d*|\.\d+)$/;

function read(text: string, integer: boolean): Entry {
  const typed = text.trim();
  if (typed === "") return { value: null };
  if (integer) return readWhole(typed);
  if (!NUMBER.test(typed)) return { problem: BEGINNING.test(typed) ? "unfinished" : "number" };
  const value = Number(typed);
  return holds(value, typed) ? { value } : { problem: "digits" };
}

/** A count is its digits and nothing else: `1e3` and `1.` are no way people write one. */
function readWhole(typed: string): Entry {
  if (SIGN.test(typed)) return { problem: "unfinished" };
  if (WITH_POINT.test(typed)) return { problem: "whole" };
  if (!DIGITS.test(typed)) return { problem: "number" };
  const value = Number(typed);
  return Number.isSafeInteger(value) ? { value } : { problem: "digits" };
}

/** Whether a number is the one written, digit for digit: a double holds any 15. */
function holds(value: number, typed: string): boolean {
  const [mantissa = ""] = typed.toLowerCase().split("e");
  const digits = mantissa.replace(/[-+.]/g, "").replace(/^0+|0+$/g, "");
  if (!Number.isFinite(value) || (value === 0 && digits !== "")) return false;
  if (digits.length <= 15) return true;
  const exact = mantissa.length === typed.length ? numberLiteral(typed) : undefined;
  return exact !== undefined && exact.as === undefined;
}

/** What to type in place of an entry that was not taken, which is still in the field to mend. */
function problemText(problem: Problem, integer: boolean): string {
  if (problem === "digits") return t("This has too many digits to keep. Type up to 15.");
  if (problem === "whole") return t("Type a whole number, like 1000.");
  return integer
    ? t("Type the number with digits only, like 1000.")
    : t("Type the number with digits only, like 1000 or 0.5.");
}

/**
 * Whether a number field of `form` holds an entry that is no number. The
 * form is not sent while one does; what sends its values otherwise (a
 * button that tests them) asks here first.
 */
export function holdsUnreadNumber(form: HTMLFormElement | null): boolean {
  return form?.querySelector("input[data-unread]") != null;
}

/** What is being typed over a value. */
interface Edit {
  text: string;
  /** The value before it, which stands unless the text is a number. */
  from: number | null;
  /** Whether the page was given another value since. */
  given: boolean;
  /** Whether the person was done with it (left the field, sent the form): a number's beginning is then no number. */
  done: boolean;
}

/**
 * A number, typed plainly: digits, a point, a sign, an exponent, and of a
 * whole number digits and a sign alone. No unit, currency, or mark or blank
 * between thousands, whose meaning depends on who types it. An entry is
 * taken whole or not at all: while it reads as a number the page is given
 * it, and one that does not leaves the page the value from before the edit.
 * It stays in the field to be mended, with what to type under it, and a
 * form is not sent around it. Escape drops the edit, a number or not, back
 * to what the page held as it began: what Enter finished, after Enter.
 * Arrow keys step the value within its bounds.
 */
export function NumberField({
  value,
  onValueChange,
  hold,
  finished = false,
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
  const [edit, setEdit] = useState<Edit | null>(null);
  const entry = edit === null ? null : read(edit.text, integer);
  const problem = entry !== null && "problem" in entry ? entry.problem : null;
  const says =
    problem === null || (problem === "unfinished" && !edit?.done)
      ? null
      : problemText(problem, integer);
  /** The number the text in the field is; undefined for one that is none. */
  const shown = entry === null ? value : "value" in entry ? entry.value : undefined;
  const problemId = useId();
  const field = useFieldControl({
    id: rest.id,
    "aria-describedby":
      [says === null ? null : problemId, rest["aria-describedby"]].filter(Boolean).join(" ") ||
      undefined,
    invalid: invalid || says !== null,
    required: rest.required,
  });
  const box = useRef<HTMLDivElement>(null);
  const putBack = useRef<(() => void) | null>(null);

  // A value changed from outside (a reset, a default) ends the edit, as does a field that takes no
  // more typing. What the page made of a value this field gave it does not: it comes with the
  // field's own change.
  const seen = useRef(value);
  const answering = useRef(false);
  useLayoutEffect(() => {
    const answered = answering.current;
    answering.current = false;
    if (rest.disabled && edit !== null) setEdit(null);
    if (seen.current === value) return;
    seen.current = value;
    if (answered) return;
    if (entry !== null && "value" in entry && entry.value === value) return;
    setEdit(null);
  });

  // While there is an edit to drop, Escape drops it and leaves open the popover or dialog around
  // the field. That hears Escape on the document as it goes down to the field, so the window,
  // which hears it first, marks it as handled.
  const editing = edit !== null;
  useEffect(() => {
    if (!editing) return;
    const keep = (event: globalThis.KeyboardEvent) => {
      if (event.key !== "Escape" || !(event.target instanceof Node)) return;
      if (box.current?.contains(event.target)) event.preventDefault();
    };
    window.addEventListener("keydown", keep, { capture: true });
    return () => window.removeEventListener("keydown", keep, { capture: true });
  }, [editing]);

  // A page sends the values it was given, and an entry that is no number is not among them: the
  // form waits for it to be mended or dropped, however it is sent.
  const refused = problem !== null;
  useEffect(() => {
    const form = box.current?.closest("form");
    if (!refused || !form) return;
    const wait = (event: SubmitEvent) => {
      event.preventDefault();
      event.stopPropagation();
      setEdit((now) => (now === null ? now : { ...now, done: true }));
      box.current?.querySelector("input")?.focus();
    };
    form.addEventListener("submit", wait);
    return () => form.removeEventListener("submit", wait);
  }, [refused]);

  const give = (next: number | null) => {
    answering.current = true;
    onValueChange(next);
  };

  /** Puts back what was there before the edit, where the page was given anything since. */
  const restore = (from: Edit) => {
    if (!from.given) return;
    if (putBack.current === null) return give(from.from);
    answering.current = true;
    putBack.current();
  };

  const changeTo = (text: string) => {
    if (edit === null) putBack.current = hold?.() ?? null;
    const before = edit ?? { text, from: value, given: false, done: false };
    const next = read(text, integer);
    const taken = "value" in next && !finished;
    if (taken) give(next.value);
    else if ("problem" in next) restore(before);
    setEdit({ text, from: before.from, given: taken, done: false });
  };

  /** Ends an edit that is a number; false for one that is none, which stays to be mended. */
  const finish = (): boolean => {
    if (edit === null || entry === null) return true;
    if ("problem" in entry) {
      setEdit({ ...edit, done: true });
      return false;
    }
    if (finished && entry.value !== edit.from) give(entry.value);
    setEdit(null);
    return true;
  };

  const clamp = (n: number) =>
    Math.min(max ?? Number.POSITIVE_INFINITY, Math.max(min ?? Number.NEGATIVE_INFINITY, n));

  const stepBy = (direction: 1 | -1) => {
    const at = entry !== null && "value" in entry ? entry.value : value;
    const base = at ?? (direction === 1 ? (min ?? 0) - step : (max ?? 0) + step);
    give(clamp(Number((base + direction * step).toFixed(10))));
    setEdit(null);
  };

  const press = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key === "Escape" && edit !== null && !event.nativeEvent.isComposing) {
      event.preventDefault();
      event.stopPropagation();
      restore(edit);
      setEdit(null);
      return;
    }
    onKeyDown?.(event);
    if (event.defaultPrevented || rest.readOnly || rest.disabled) return;
    if (event.key === "ArrowUp" || event.key === "ArrowDown") {
      event.preventDefault();
      stepBy(event.key === "ArrowUp" ? 1 : -1);
    } else if (event.key === "Enter" && !finish()) {
      // The form around the field would be sent with the value the entry did not change.
      event.preventDefault();
    }
  };

  return (
    <div className="ui-number" ref={box}>
      <input
        {...rest}
        {...field}
        type="text"
        inputMode={integer ? "numeric" : "decimal"}
        autoComplete="off"
        role="spinbutton"
        data-unread={problem === null ? undefined : ""}
        aria-valuenow={shown ?? undefined}
        aria-valuemin={min}
        aria-valuemax={max}
        className={cx("ui-input", className)}
        data-size={size}
        value={edit?.text ?? write(value)}
        onChange={(event) => changeTo(event.target.value)}
        onKeyDown={press}
        onBlur={(event) => {
          finish();
          onBlur?.(event);
        }}
        lang={locale()}
      />
      {says === null ? null : (
        <p className="ui-number__problem" id={problemId} role="alert">
          {says}
        </p>
      )}
    </div>
  );
}
