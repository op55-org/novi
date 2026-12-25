import { createRoot, type Root } from "react-dom/client";

/**
 * The root a published page is drawn in. React writes what a boundary
 * caught to the browser's console, and a drawing's error can name a column
 * of the answer, or hold a value of it, that the page does not show. A
 * visitor's browser is told no more of it than the page tells them
 * (`Failure`); whoever is signed in reads why on the page.
 */
export function publicRoot(element: Element): Root {
  return createRoot(element, { onCaughtError: () => {} });
}
