import { useRef } from "react";
import { upperLayer } from "./floating.tsx";

/**
 * Where focus goes back to when a dialog closes. Radix returns focus to a
 * dialog's own trigger, but Novi's dialogs are mostly opened from menus and
 * other buttons; without this, focus would fall to the page's body.
 *
 * A dialog opened from a menu item returns to the menu's button. Radix keeps
 * a menu's button from taking focus when it is clicked, so the button is
 * found through the menu, which is labelled by it. Otherwise focus returns
 * to the last element focused outside a menu or a list.
 */
let lastFocused: HTMLElement | null = null;

const PASSING = '[role="menu"], [role="listbox"]';

if (typeof document !== "undefined") {
  document.addEventListener(
    "focusin",
    (event) => {
      const target = event.target;
      if (target instanceof HTMLElement && !target.closest(PASSING)) lastFocused = target;
    },
    true,
  );
}

function openerOf(active: Element | null): HTMLElement | null {
  if (!(active instanceof HTMLElement) || active === document.body) return lastFocused;
  const passing = active.closest(PASSING);
  return passing ? (labelOf(passing) ?? lastFocused) : active;
}

const labelOf = (passing: Element): HTMLElement | null =>
  document.getElementById(passing.getAttribute("aria-labelledby") ?? "");

/** The button of the menu an element is in, which labels it; null outside a menu. */
export function menuButton(element: Element): HTMLElement | null {
  const menu = element.closest('[role="menu"]');
  return menu && labelOf(menu);
}

/**
 * Remembers what had focus when `open` turns true, and returns a handler for
 * Radix's `onCloseAutoFocus` that puts focus back there.
 */
export function useReturnFocus(open: boolean): (event: Event) => void {
  const opener = useRef<HTMLElement | null>(null);
  const wasOpen = useRef(false);
  // Read while rendering the opening: by the time effects run, focus has moved into the dialog.
  if (open && !wasOpen.current) {
    opener.current = openerOf(document.activeElement);
  }
  wasOpen.current = open;
  return (event) => {
    // An action that moved focus itself (to what it made) keeps it there.
    if (movedOn()) {
      event.preventDefault();
      return;
    }
    const target = opener.current?.isConnected ? opener.current : withoutOpener();
    if (target) {
      event.preventDefault();
      target.focus({ preventScroll: true });
    }
  };
}

/**
 * Where focus goes when the opener is gone (its row was moved to the trash):
 * the page's main area, so the keyboard carries on from the page rather than
 * from the top of the document. While a dialog is still open over the page,
 * the main area is hidden from assistive technology and that dialog takes it.
 */
function withoutOpener(): HTMLElement | null {
  const main = document.querySelector<HTMLElement>("main[tabindex]");
  if (main && !main.closest('[aria-hidden="true"], [inert]')) return main;
  const layer = upperLayer(document);
  return layer instanceof HTMLElement ? layer : null;
}

/** Puts the focus on the page, for an action that goes to another whose own place is not drawn yet. */
export function focusPage(): void {
  withoutOpener()?.focus({ preventScroll: true });
}

/**
 * Whether focus has gone somewhere since a layer (a dialog, a menu) closed:
 * its content is gone, so focus is on the page's body unless an action put
 * it elsewhere on purpose.
 */
export function movedOn(): boolean {
  const active = document.activeElement;
  return active instanceof HTMLElement && active !== document.body && active.isConnected;
}
