import { type RefCallback, useCallback, useRef } from "react";
import { upperLayer } from "./floating.tsx";

/** What closes each dialog on the page, by its content. */
const closers = new WeakMap<Element, () => void>();

/**
 * Closes the dialog on top of the page, unless it holds. False when what
 * is on top is no dialog that closes this way: Escape is then for others.
 */
export function escapeUpperDialog(page: Document): boolean {
  const upper = upperLayer(page);
  const close = upper && closers.get(upper);
  close?.();
  return close !== undefined;
}

/**
 * A ref for a dialog's content, with which Escape closes the dialog from
 * the moment it is on the page. Radix gives Escape to the layer opened last
 * and counts a toast as one: a dialog hears it only some renders after it
 * is shown when a toast was there first, and not at all once a toast shows
 * after it. `close` decides whether the dialog may close.
 */
export function useEscape(close: () => void): RefCallback<HTMLElement> {
  const latest = useRef(close);
  latest.current = close;
  return useCallback((content: HTMLElement | null) => {
    if (!content) return;
    const page = content.ownerDocument;
    closers.set(content, () => latest.current());
    // After everything else that hears the key: what was dealt with is not for the dialog.
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      if (escapeUpperDialog(page)) event.preventDefault();
    };
    page.addEventListener("keydown", onKeyDown);
    return () => page.removeEventListener("keydown", onKeyDown);
  }, []);
}
