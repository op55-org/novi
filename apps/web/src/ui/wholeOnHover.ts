import type { PointerEvent } from "react";

/**
 * A handler for a pointer coming over what is inside: a text `selector`
 * matches takes its own words as its title where its box cuts them short,
 * so they can be read whole, and none where they fit. A screen reader
 * reads them whole as they are.
 */
export function wholeOnHover(selector: string): (event: PointerEvent<HTMLElement>) => void {
  return ({ target }) => {
    const element = target instanceof Element ? target.closest(selector) : null;
    if (!(element instanceof HTMLElement)) return;
    const text = element.textContent ?? "";
    if (text !== "" && element.scrollWidth > element.clientWidth) element.title = text;
    else element.removeAttribute("title");
  };
}
