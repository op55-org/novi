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
 * gives it to the scroll lock that dialogs and menus use (`get-nonce`) and
 * to every `<style>` element the page's scripts make from then on.
 */
export function adoptStyleNonce(page: Document): void {
  const meta = page.querySelector<HTMLMetaElement>('meta[property="csp-nonce"]');
  // Browsers hide the nonce attribute from scripts and keep it in the
  // property; the attribute is for where the property is missing.
  nonce = meta?.nonce || meta?.getAttribute("nonce") || undefined;
  if (nonce) {
    setNonce(nonce);
    stampCreatedStyles(page, nonce);
  }
}

/**
 * Has each `<style>` element made with `page.createElement` carry the
 * nonce. Herceg's grid adds its stylesheets that way and takes no nonce,
 * and without them a table is drawn as one column of values. Only scripts
 * the policy already trusts (`script-src 'self'`) can make an element so;
 * a `<style>` that arrives as markup is not made here and stays refused,
 * which is what the policy is for.
 */
function stampCreatedStyles(page: Document, value: string): void {
  const create = page.createElement.bind(page);
  const stamping = (...made: Parameters<typeof create>) => {
    const element = create(...made);
    if (element.localName === "style") element.nonce = value;
    return element;
  };
  page.createElement = stamping as Document["createElement"];
}

/** The page's style nonce, for a part that adds a `<style>` element and takes a `nonce`. */
export function styleNonce(): string | undefined {
  return nonce;
}
