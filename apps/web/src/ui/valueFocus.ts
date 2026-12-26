import { type RefObject, useCallback, useEffect, useLayoutEffect, useRef } from "react";

/** Every control a value is given in holds a field: a line of text, a day, a list's search or boxes. */
const FIELD = "input:not([disabled]), textarea:not([disabled])";

/** Ends a wait for a field; does nothing once the wait is over. */
type EndWait = () => void;
const over: EndWait = () => {};

/** Puts the keyboard in the first field within `part`, and says whether there is one. */
function takeField(part: HTMLElement): boolean {
  const field = part.querySelector<HTMLInputElement | HTMLTextAreaElement>(FIELD);
  if (!field) return false;
  field.focus();
  // As it is when Tab reaches it, so typing replaces what it holds.
  field.select();
  return true;
}

/**
 * Puts the keyboard in the field that takes a value, the first within `part`.
 *
 * While the field's values are still being read (`aria-busy`), focus waits on
 * what stands in for it, where typing changes nothing, and goes on to the
 * field once it is there. Where none comes, as when there are no values to
 * choose from, it goes to `back`. A person who has gone elsewhere by then is
 * left where they are.
 *
 * Returns what ends the wait: called when whoever asked leaves the page.
 */
function focusValue(part: HTMLElement | null, back: HTMLElement | null): EndWait {
  if (!part || takeField(part)) return over;
  const waiting = part.querySelector<HTMLElement>('[aria-busy="true"]');
  if (!waiting) return over;
  waiting.tabIndex = -1;
  waiting.focus();
  const reading = new MutationObserver(() => {
    if (part.contains(waiting)) return;
    end();
    if (!takeField(part)) back?.focus({ preventScroll: true });
  });
  const moved = ({ target }: FocusEvent) => {
    // A dialog around the part takes focus itself when what had it goes: that is no one's move.
    const around = target instanceof Node && target.contains(part);
    if (target !== waiting && !around) end();
  };
  const end = () => {
    reading.disconnect();
    document.removeEventListener("focusin", moved, true);
  };
  reading.observe(part, { childList: true, subtree: true });
  document.addEventListener("focusin", moved, true);
  return end;
}

/**
 * What a select calls once a choice has been made, with its own button: the
 * keyboard goes to the control within `to` that takes the choice's value, or
 * to the button where none comes. A wait for the control ends with the next
 * choice, and with the select.
 */
export function useHandOn(
  to: RefObject<HTMLElement | null> | undefined,
): (button: HTMLElement | null) => void {
  const end = useRef(over);
  useEffect(() => () => end.current(), []);
  return useCallback(
    (button) => {
      end.current();
      end.current = focusValue(to?.current ?? null, button);
    },
    [to],
  );
}

/**
 * A ref for a form in which a choice decides the control that takes its
 * value. The control has the keyboard as soon as the form opens, or the
 * form's first select where none comes; given to the `Select` as `leadsTo`
 * too, the ref hands it on after each choice. No field in the form asks for
 * focus itself.
 */
export function useValueFocus<Part extends HTMLElement>(): RefObject<Part | null> {
  const part = useRef<Part>(null);
  useLayoutEffect(
    () =>
      focusValue(
        part.current,
        part.current?.querySelector<HTMLElement>('[role="combobox"]') ?? null,
      ),
    [],
  );
  return part;
}
