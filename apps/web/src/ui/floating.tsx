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

/** The last layer in the portal stack takes focus and covers the page below it. */
export function upperLayer(page: Document): Element | undefined {
  const layers = page.querySelectorAll('[role="dialog"], [role="alertdialog"]');
  return layers[layers.length - 1];
}

type LayerListener = (top: Element | undefined) => void;
const layers = new WeakMap<
  Document,
  { observer: MutationObserver; listeners: Set<LayerListener> }
>();

/**
 * Report when a shell layer covers or uncovers an element, including
 * a non-modal drawer that leaves the rest of the page accessible.
 * All waiting cards share one observation of the page's portals.
 */
export function watchCoverage(
  element: HTMLElement,
  report: (covered: boolean) => void,
): () => void {
  const page = element.ownerDocument;
  let active = layers.get(page);
  if (!active) {
    const listeners = new Set<LayerListener>();
    const observer = new MutationObserver(() => {
      const top = upperLayer(page);
      for (const listener of listeners) listener(top);
    });
    observer.observe(page.body, {
      subtree: true,
      childList: true,
      attributeFilter: ["aria-hidden", "inert", "role"],
    });
    active = { observer, listeners };
    layers.set(page, active);
  }
  let previous: boolean | undefined;
  const read: LayerListener = (top) => {
    const covered =
      !!element.closest('[aria-hidden="true"], [inert]') || !!(top && !top.contains(element));
    if (previous !== covered) report(covered);
    previous = covered;
  };
  active.listeners.add(read);
  read(upperLayer(page));
  return () => {
    active.listeners.delete(read);
    if (!active.listeners.size) {
      active.observer.disconnect();
      layers.delete(page);
    }
  };
}
