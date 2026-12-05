import { useRef } from "react";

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
  if (!passing) return active;
  const label = passing.getAttribute("aria-labelledby");
  const button = label ? document.getElementById(label) : null;
  return button ?? lastFocused;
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
    // When the opener is gone (its row was moved to the trash), the page's
    // main area takes focus, so the keyboard carries on from the page rather
    // than from the top of the document.
    const target = opener.current?.isConnected
      ? opener.current
      : document.querySelector<HTMLElement>("main[tabindex]");
    if (target) {
      event.preventDefault();
      target.focus({ preventScroll: true });
    }
  };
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
