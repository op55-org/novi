import type { PointerEvent } from "react";

/**
 * A handler for a pointer coming over what is inside: a text `selector`
 * matches takes its own words as its title where its box cuts them short,
 * so they can be read whole, and none where they fit. A screen reader
 * reads them whole as they are, and would read the title after them, so
 * the title is there only while it is of use: it goes as the pointer
 * leaves the text or presses it, which is how a drag begins, and as the
 * words change.
 */
export function wholeOnHover(selector: string): (event: PointerEvent<HTMLElement>) => void {
  let end = () => {};
  return ({ target, buttons }) => {
    const element = target instanceof Element ? target.closest(selector) : null;
    if (!(element instanceof HTMLElement)) return;
    end();
    element.removeAttribute("title");
    const text = element.textContent ?? "";
    // With a button held, something is being dragged over it, or it is itself.
    if (buttons > 0 || text === "" || element.scrollWidth <= element.clientWidth) return;
    element.title = text;
    const clear = () => {
      words.disconnect();
      element.removeEventListener("pointerleave", clear);
      element.removeEventListener("pointerdown", clear);
      element.removeAttribute("title");
    };
    const words = new MutationObserver(clear);
    words.observe(element, { childList: true, characterData: true, subtree: true });
    element.addEventListener("pointerleave", clear);
    element.addEventListener("pointerdown", clear);
    end = clear;
  };
}
