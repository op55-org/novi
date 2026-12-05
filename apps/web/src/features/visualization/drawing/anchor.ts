import type { ScreenRect } from "../contracts.ts";

/**
 * Where on screen a click happened, for the menu the page opens there.
 * Charts report places in their own pixels; grids and tiles in the page's.
 */

/** A rect of no size at a point of the viewport. */
export function pointAt(x: number, y: number): ScreenRect {
  return { x, y, width: 0, height: 0 };
}

/** An element's rect in the viewport. */
export function rectOf(element: Element): ScreenRect {
  const { x, y, width, height } = element.getBoundingClientRect();
  return { x, y, width, height };
}

/** A box in an element's own pixels (from its top left corner), in the viewport. */
export function within(element: Element, box: ScreenRect): ScreenRect {
  const origin = element.getBoundingClientRect();
  return { x: origin.x + box.x, y: origin.y + box.y, width: box.width, height: box.height };
}

/**
 * What the keyboard is on inside `container`: the focused element, or the
 * one it names as its active descendant (a grid's focused cell); the
 * container itself when the focus is elsewhere.
 */
export function focusedRect(container: Element): ScreenRect {
  const active = document.activeElement;
  if (active === null || !container.contains(active)) return rectOf(container);
  const descendant = active.getAttribute("aria-activedescendant");
  const named = descendant ? document.getElementById(descendant) : null;
  return rectOf(named ?? active);
}
