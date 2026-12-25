import { type RefObject, useLayoutEffect, useRef } from "react";

/**
 * A ref for a one-line field that reads as a title until it is typed in:
 * while it has no focus, it shows its text from the start. A browser can
 * leave a field whose text was set for it at the text's end, and one that
 * cuts what does not fit with an ellipsis shows nothing there.
 *
 * `text` is what the field holds, null while the field is not on the page.
 */
export function useShowsStart(text: string | null): RefObject<HTMLInputElement | null> {
  const field = useRef<HTMLInputElement>(null);
  useLayoutEffect(() => {
    const shown = field.current;
    if (text !== null && shown && shown !== shown.ownerDocument.activeElement) shown.scrollLeft = 0;
  }, [text]);
  return field;
}
