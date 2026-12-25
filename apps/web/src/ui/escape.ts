import { type RefCallback, type RefObject, useCallback, useRef, useState } from "react";

/** What closes each surface on the page that Escape closes, by its content. */
const closers = new Map<Element, () => void>();

/**
 * Closes the surface on top of the page: a dialog, a panel, a list, or a
 * menu. One that holds stays, and is still the one asked. False when there
 * is none: Escape is then for others.
 */
export function escapeUpper(page: Document): boolean {
  let upper: HTMLElement | undefined;
  for (const content of closers.keys()) {
    // One that is closing is still drawn for a moment.
    if (!(content instanceof HTMLElement) || content.dataset.state === "closed") continue;
    if (content.ownerDocument !== page || !content.isConnected) continue;
    // Each is added to the page after those it opened over.
    const after =
      upper && upper.compareDocumentPosition(content) & Node.DOCUMENT_POSITION_FOLLOWING;
    if (!upper || after) upper = content;
  }
  if (!upper) return false;
  closers.get(upper)?.();
  return true;
}

/**
 * A ref for the content of what Escape closes, by which a toast hands
 * Escape to the surface on top from the moment it is on the page. Radix
 * gives Escape to the layer opened last and counts a toast as one: a dialog
 * opened while a toast shows would hear it only some renders later, and one
 * a toast shows over not at all. Everything that floats over the page and
 * takes Escape has one. `close` decides whether it may close; `also` is a
 * ref the content is given to besides.
 */
export function useEscape<Content extends HTMLElement = HTMLElement>(
  close: () => void,
  also?: RefObject<Content | null>,
): RefCallback<Content> {
  const latest = useRef(close);
  latest.current = close;
  const known = useRef<Content | null>(null);
  return useCallback(
    (content: Content | null) => {
      if (known.current) closers.delete(known.current);
      if (content) closers.set(content, () => latest.current());
      known.current = content;
      if (also) also.current = content;
    },
    [also],
  );
}

/** Whether a surface is open: as the page says (`open`), or as the surface keeps it itself. */
export function useOpen(
  open: boolean | undefined,
  onOpenChange: ((open: boolean) => void) | undefined,
  initially = false,
): [open: boolean, change: (open: boolean) => void] {
  const [own, setOwn] = useState(initially);
  return [
    open ?? own,
    (next) => {
      if (open === undefined) setOwn(next);
      onOpenChange?.(next);
    },
  ];
}
