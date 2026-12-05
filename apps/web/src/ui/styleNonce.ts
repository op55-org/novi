import { setNonce } from "get-nonce";

/**
 * The style nonce of this page. The server writes a fresh one into each
 * page it serves, and its content security policy admits a `<style>`
 * element only if it carries that nonce; libraries that add one as the app
 * runs are given it. Undefined where the page carries none.
 */
let nonce: string | undefined;

/**
 * Reads the page's style nonce, once, before the app first renders, and
 * gives it to the scroll lock that dialogs and menus use (`get-nonce`).
 */
export function adoptStyleNonce(page: Document): void {
  const meta = page.querySelector<HTMLMetaElement>('meta[property="csp-nonce"]');
  // Browsers hide the nonce attribute from scripts and keep it in the
  // property; the attribute is for where the property is missing.
  nonce = meta?.nonce || meta?.getAttribute("nonce") || undefined;
  if (nonce) setNonce(nonce);
}

/** The page's style nonce, for a part that adds a `<style>` element and takes a `nonce`. */
export function styleNonce(): string | undefined {
  return nonce;
}
