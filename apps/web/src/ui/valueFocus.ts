import { type RefObject, useLayoutEffect, useRef } from "react";

/** Every control a value is given in holds a field: a line of text, a day, a list's search or boxes. */
const FIELD = "input:not([disabled]), textarea:not([disabled])";

/**
 * Puts the keyboard in the field that takes a value, the first within `part`,
 * and says whether there is one. What the field holds is selected, as it is
 * when Tab reaches it, so typing replaces it.
 *
 * While the field's values are still being read (`aria-busy`), focus waits on
 * what stands in for it, where typing changes nothing, and goes on to the
 * field once it is there, unless the person has gone elsewhere by then.
 */
export function focusValue(part: HTMLElement | null): boolean {
  if (!part) return false;
  const field = part.querySelector<HTMLInputElement | HTMLTextAreaElement>(FIELD);
  if (field) {
    field.focus();
    field.select();
    return true;
  }
  const waiting = part.querySelector<HTMLElement>('[aria-busy="true"]');
  if (!waiting) return false;
  waiting.tabIndex = -1;
  waiting.focus();
  const arrival = new MutationObserver(() => {
    // Focus falls to what is around the part (the page, a dialog) when what it waited on goes.
    const active = document.activeElement;
    const here = active === null || active === waiting || active.contains(part);
    if (!here || focusValue(part)) arrival.disconnect();
  });
  arrival.observe(part, { childList: true, subtree: true });
  return true;
}

/**
 * A ref for a form in which a choice decides the control that takes its
 * value. The control has the keyboard as soon as the form opens; given to the
 * `Select` as `leadsTo` too, the ref hands it on after each choice. No field
 * in the form asks for focus itself.
 */
export function useValueFocus<Part extends HTMLElement>(): RefObject<Part | null> {
  const part = useRef<Part>(null);
  useLayoutEffect(() => {
    focusValue(part.current);
  }, []);
  return part;
}
