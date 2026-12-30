import { useSyncExternalStore } from "react";

/** Whether a media query matches, following it as the window changes. */
export function useMediaQuery(query: string): boolean {
  return useSyncExternalStore(
    (listener) => {
      const list = window.matchMedia(query);
      list.addEventListener("change", listener);
      return () => list.removeEventListener("change", listener);
    },
    () => window.matchMedia(query).matches,
    () => false,
  );
}

/** A finger is the primary pointer: what is pressed is at least 44 px (docs/design.md). */
export const TOUCH = "(pointer: coarse)";

/** The window widths the shell changes at (docs/design.md, "Layout"). */
export const NARROW = "(max-width: 1023px)";
/** A header beside the sidebar has no room for a name and every action a wide one shows. */
export const CRAMPED = "(max-width: 1239px)";
export const PHONE = "(max-width: 639px)";
