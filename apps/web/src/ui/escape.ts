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
 * A ref for a dialog's content, by which a toast hands Escape to the dialog
 * from the moment it is on the page. Radix gives Escape to the layer opened
 * last and counts a toast as one: a dialog opened while a toast shows would
 * hear it only some renders later, and one a toast shows over not at all.
 * `close` decides whether the dialog may close.
 */
export function useEscape(close: () => void): RefCallback<HTMLElement> {
  const latest = useRef(close);
  latest.current = close;
  return useCallback((content: HTMLElement | null) => {
    if (content) closers.set(content, () => latest.current());
  }, []);
}
