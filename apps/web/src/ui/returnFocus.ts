import { useRef } from "react";

/**
 * Where focus goes back to when a dialog closes. Radix returns focus to a
 * dialog's own trigger, but Novi's dialogs are mostly opened from menus and
 * other buttons; without this, focus would fall to the page's body.
 *
 * The element to return to is the last one focused outside a menu or a
 * list, so a dialog opened from a menu item returns to the menu's button.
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

/**
 * Remembers what had focus when `open` turns true, and returns a handler for
 * Radix's `onCloseAutoFocus` that puts focus back there.
 */
export function useReturnFocus(open: boolean): (event: Event) => void {
  const opener = useRef<HTMLElement | null>(null);
  const wasOpen = useRef(false);
  // Read while rendering the opening: by the time effects run, focus has moved into the dialog.
  if (open && !wasOpen.current) {
    const active = document.activeElement;
    opener.current =
      active instanceof HTMLElement && active !== document.body && !active.closest(PASSING)
        ? active
        : lastFocused;
  }
  wasOpen.current = open;
  return (event) => {
    const target = opener.current;
    if (target?.isConnected) {
      event.preventDefault();
      target.focus({ preventScroll: true });
    }
  };
}
