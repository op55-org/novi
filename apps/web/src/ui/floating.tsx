import { createContext, type ReactNode, useContext, useEffect, useState } from "react";

const Container = createContext<HTMLElement | null>(null);

/**
 * Where the floating parts inside it (popovers, menus, dialogs, tooltips,
 * selects, comboboxes) attach: `element`, or the document's body when it
 * is null. A page that shows part of itself full screen provides that
 * part while it is, since full screen shows nothing outside it.
 */
export function FloatingContainer({
  element,
  children,
}: {
  element: HTMLElement | null;
  children: ReactNode;
}) {
  return <Container.Provider value={element}>{children}</Container.Provider>;
}

/** The element floating parts attach to here, for a portal's `container`; undefined for the body. */
export function useFloatingContainer(): HTMLElement | undefined {
  return useContext(Container) ?? undefined;
}

/**
 * The element shown full screen, or null. What floats above every page
 * (toasts) moves into it, since full screen shows nothing outside it.
 */
export function useFullScreenElement(): Element | null {
  const [element, setElement] = useState<Element | null>(() =>
    typeof document === "undefined" ? null : document.fullscreenElement,
  );
  useEffect(() => {
    const change = () => setElement(document.fullscreenElement);
    document.addEventListener("fullscreenchange", change);
    return () => document.removeEventListener("fullscreenchange", change);
  }, []);
  return element;
}
