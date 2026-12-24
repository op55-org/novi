import { DOMParser } from "@xmldom/xmldom";

/**
 * Reading XML that came from elsewhere: SAML responses, and what identity
 * providers publish. One parser reads all of it (`@xmldom/xmldom`, the one
 * `xml-crypto` verifies signatures with). What it reports as an error or
 * would mend is refused, and so is more than SAML has a use for:
 *
 * - No document type declaration, so no entity but XML's own five is ever
 *   expanded, and nothing is read from anywhere else. It is refused by the
 *   text, before the parser reads it.
 * - No processing instruction within the document.
 * - Bounded: characters, tags, and attributes, counted in the text, since
 *   the parser's own work grows faster than what it reads; and depth.
 * - No ID given to two elements, and no character XML does not allow.
 */

export const SAML = "urn:oasis:names:tc:SAML:2.0:assertion";
export const SAMLP = "urn:oasis:names:tc:SAML:2.0:protocol";
export const SAML_METADATA = "urn:oasis:names:tc:SAML:2.0:metadata";
export const DSIG = "http://www.w3.org/2000/09/xmldsig#";

/** SAML's deepest path, a signature's transform in an assertion, is 8 deep; attribute values may nest some. */
const MAX_DEPTH = 40;
/** Tags, those that end an element too: thousands of attribute values fit. */
const MAX_TAGS = 20_000;
const MAX_ATTRIBUTES = 20_000;

/** What no XML 1.0 document holds, written out or by number: C0 controls but tab and line ends. */
const NOT_XML = /(?![\t\n\r\u007f-\u009f])\p{Cc}/u;

// Node types, as the DOM numbers them.
const ELEMENT = 1;
const TEXT = 3;
const CDATA = 4;
const COMMENT = 8;

/** Why a text is not XML Novi reads. */
export type XmlProblem = "malformed" | "doctype" | "too-large" | "repeated-id";

export class XmlError extends Error {
  readonly problem: XmlProblem;
  constructor(problem: XmlProblem) {
    super(`The XML was refused: ${problem}.`);
    this.name = "XmlError";
    this.problem = problem;
  }
}

/** The document element of `text`, held to the rules above. Throws an `XmlError`. */
export function parseXml(text: string, maxLength: number): Element {
  if (
    text.length > maxLength ||
    countOf(text, /</g) > MAX_TAGS ||
    countOf(text, /=\s*["']/g) > MAX_ATTRIBUTES
  ) {
    throw new XmlError("too-large");
  }
  // Every `<!` but a comment's and a CDATA section's is a declaration.
  if (/<!(?!--|\[CDATA\[)/.test(text)) throw new XmlError("doctype");
  const refuse = () => {
    throw new XmlError("malformed");
  };
  let root: Element | null;
  try {
    const parser = new DOMParser({
      errorHandler: { warning: refuse, error: refuse, fatalError: refuse },
    });
    root = parser.parseFromString(text, "text/xml").documentElement;
  } catch {
    // The parser's own errors quote the text.
    throw new XmlError("malformed");
  }
  if (!root) throw new XmlError("malformed");
  checkParts(root);
  return root;
}

function countOf(text: string, pattern: RegExp): number {
  let count = 0;
  for (const _ of text.matchAll(pattern)) count++;
  return count;
}

/** Holds everything in `root` to the rules, walking without recursion: the depth is what is being checked. */
function checkParts(root: Element): void {
  const ids = new Set<string>();
  const open: { element: Element; depth: number }[] = [{ element: root, depth: 1 }];
  for (let next = open.pop(); next; next = open.pop()) {
    const { element, depth } = next;
    if (depth > MAX_DEPTH) throw new XmlError("too-large");
    for (const attribute of Array.from(element.attributes)) {
      if (NOT_XML.test(attribute.value)) throw new XmlError("malformed");
      if ((attribute.localName ?? attribute.name).toLowerCase() !== "id") continue;
      if (ids.has(attribute.value)) throw new XmlError("repeated-id");
      ids.add(attribute.value);
    }
    for (let node = element.firstChild; node; node = node.nextSibling) {
      if (node.nodeType === ELEMENT) open.push({ element: node as Element, depth: depth + 1 });
      else if (![TEXT, CDATA, COMMENT].includes(node.nodeType)) throw new XmlError("doctype");
      else if (NOT_XML.test(node.nodeValue ?? "")) throw new XmlError("malformed");
    }
  }
}

/** Whether an element is `name` in `namespace`. */
export const isNamed = (element: Element, namespace: string, name: string): boolean =>
  element.namespaceURI === namespace && element.localName === name;

/** The elements directly in `parent`. */
export function elementsIn(parent: Element): Element[] {
  const out: Element[] = [];
  for (let node = parent.firstChild; node; node = node.nextSibling) {
    if (node.nodeType === ELEMENT) out.push(node as Element);
  }
  return out;
}

/** The elements directly in `parent` that are `name` in `namespace`. */
export const childrenOf = (parent: Element, namespace: string, name: string): Element[] =>
  elementsIn(parent).filter((element) => isNamed(element, namespace, name));

/** The one element directly in `parent` that is `name` in `namespace`; null for none, or several. */
export function onlyChild(parent: Element, namespace: string, name: string): Element | null {
  const found = childrenOf(parent, namespace, name);
  return found.length === 1 ? (found[0] ?? null) : null;
}

/** Every element within `root`, itself among them, that is `name` in `namespace`. */
export function everyElement(root: Element, namespace: string, name: string): Element[] {
  const out: Element[] = [];
  const open = [root];
  for (let element = open.pop(); element; element = open.pop()) {
    if (isNamed(element, namespace, name)) out.push(element);
    open.push(...elementsIn(element).reverse());
  }
  return out;
}

/**
 * An element's whole text, blanks and all, or null when it holds elements.
 * A comment within is passed over, so what stands on both its sides is one
 * text: it cannot cut a name short.
 */
export function textOf(element: Element): string | null {
  let text = "";
  for (let node = element.firstChild; node; node = node.nextSibling) {
    if (node.nodeType === ELEMENT) return null;
    if (node.nodeType !== COMMENT) text += node.nodeValue ?? "";
  }
  return text;
}

/** An attribute without a namespace, or null when the element lacks it. */
export const attributeOf = (element: Element, name: string): string | null =>
  element.hasAttribute(name) ? element.getAttribute(name) : null;

/** Whether `element` holds a comment at any depth. */
export function holdsComment(element: Element): boolean {
  const open: Element[] = [element];
  for (let next = open.pop(); next; next = open.pop()) {
    for (let node = next.firstChild; node; node = node.nextSibling) {
      if (node.nodeType === COMMENT) return true;
      if (node.nodeType === ELEMENT) open.push(node as Element);
    }
  }
  return false;
}

/** Text as it stands in an element or a quoted attribute. */
export const escapeXml = (text: string): string =>
  text.replace(/[&<>"']/g, (char) => `&#${char.charCodeAt(0)};`);
