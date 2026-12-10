import { setNonce } from "get-nonce";

/**
 * The style nonce of this page. The server writes a fresh one into each
 * page it serves, and its content security policy admits a `<style>`
 * element only if it carries that nonce; the parts that add one as the app
 * runs are given it. Undefined where the page carries none.
 */
let nonce: string | undefined;

/**
 * Reads the page's style nonce, once, before the app first renders, and
 * gives it to the libraries that add a `<style>` element as the app runs:
 *
 * - the scroll lock that dialogs and menus use, through `get-nonce`;
 * - react-draggable, under the dashboard editor's grid (react-grid-layout
 *   and react-resizable), which adds one as a card is dragged or resized
 *   and reads the nonce from the global `__webpack_nonce__`, by webpack's
 *   convention: react-grid-layout passes it none of its own.
 *
 * Radix parts that take a `nonce` are given it where they are used
 * (`styleNonce`).
 */
export function adoptStyleNonce(page: Document): void {
  const meta = page.querySelector<HTMLMetaElement>('meta[name="novi-style-nonce"]');
  // Browsers hide the nonce attribute from scripts and keep it in the
  // property; the attribute is for where the property is missing.
  nonce = meta?.nonce || meta?.getAttribute("nonce") || undefined;
  if (!nonce) return;
  setNonce(nonce);
  (globalThis as { __webpack_nonce__?: string }).__webpack_nonce__ = nonce;
}

/** The page's style nonce, for a part that adds a `<style>` element and takes a `nonce`. */
export function styleNonce(): string | undefined {
  return nonce;
}
