import {
  createContext,
  type ReactNode,
  useContext,
  useEffect,
  useState,
  useSyncExternalStore,
} from "react";

const Container = createContext<HTMLElement | null>(null);

/**
 * Where the floating parts inside it (popovers, menus, dialogs, tooltips,
 * selects, comboboxes) attach: `element`, or where they would without this
 * when it is null.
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

/**
 * The element floating parts attach to here, for a portal's `container`:
 * the one a `FloatingContainer` gives, else what is shown full screen,
 * since full screen shows nothing outside it; undefined for the body.
 * Every part that floats asks this, so a page that shows itself full
 * screen need do nothing for what opens over it.
 *
 * A part that says whether it is `open` stays where it opened until it is
 * opened again, unless full screen begins elsewhere and would hide it:
 * moved, it would start over, and lose the focus and what was typed in it.
 * So a dialog open as full screen ends is still open in the page. Where
 * the place itself goes, as when another page is opened under a dialog of
 * the app's own, the dialog is opened again in the place there is now.
 */
export function useFloatingContainer(open?: boolean): HTMLElement | undefined {
  const given = useContext(Container);
  const shown = useFullScreenElement();
  const now = given ?? (shown instanceof HTMLElement ? shown : null);
  const [held, setHeld] = useState<{ open: boolean; in: HTMLElement | null }>({
    open: false,
    in: null,
  });
  useEffect(() => {
    const place = held.open ? held.in : null;
    if (!place) return;
    const watch = new MutationObserver(() => {
      if (!place.isConnected) setHeld({ open: false, in: null });
    });
    watch.observe(place.ownerDocument.body, { childList: true, subtree: true });
    return () => watch.disconnect();
  }, [held]);
  if (open === undefined) return now ?? undefined;
  const hidden = shown !== null && !(held.in !== null && shown.contains(held.in));
  const place = open && (!held.open || hidden) ? now : held.in;
  if (open !== held.open || place !== held.in) setHeld({ open, in: place });
  return place ?? undefined;
}

function onFullScreenChange(changed: () => void): () => void {
  document.addEventListener("fullscreenchange", changed);
  return () => document.removeEventListener("fullscreenchange", changed);
}

/**
 * The element shown full screen, or null. What floats above every page
 * (toasts) moves into it, since full screen shows nothing outside it.
 */
export function useFullScreenElement(): Element | null {
  return useSyncExternalStore(
    onFullScreenChange,
    () => document.fullscreenElement ?? null,
    () => null,
  );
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
 * a non-modal drawer that leaves the rest of the page accessible. What is
 * inert beside such a layer and still looked at says so (`data-in-view`).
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
      !!element.closest('[aria-hidden="true"], [inert]:not([data-in-view])') ||
      !!(top && !top.contains(element));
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
