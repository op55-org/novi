import { DOMParser, type XmlElement, type XmlNode } from "./library.ts";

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
 * - Bounded in what makes reading it slow, before the parser reads it: its
 *   work, and that of verifying, grows with the square of some of it, and
 *   anyone may send one. Its length, depth, tags, the attributes of each,
 *   and how many different names there are.
 * - No ID given to two elements, and no character XML does not allow.
 */

export const SAML = "urn:oasis:names:tc:SAML:2.0:assertion";
export const SAMLP = "urn:oasis:names:tc:SAML:2.0:protocol";
export const SAML_METADATA = "urn:oasis:names:tc:SAML:2.0:metadata";
export const DSIG = "http://www.w3.org/2000/09/xmldsig#";

/** SAML's deepest path, a signature's transform in an assertion, is 8 deep; attribute values may nest some. */
const MAX_DEPTH = 40;
/** Those that end an element, and comments, too: thousands of attribute values fit. */
const MAX_TAGS = 20_000;
/** Different names of elements, attributes, and namespace prefixes: SAML's own are about a hundred. */
const MAX_NAMES = 200;
/** On one element, the namespaces it declares among them. */
const MAX_ATTRIBUTES = 100;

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
export function parseXml(text: string, maxLength: number): XmlElement {
  if (text.length > maxLength) throw new XmlError("too-large");
  // Every `<!` but a comment's and a CDATA section's is a declaration.
  if (/<!(?!--|\[CDATA\[)/.test(text)) throw new XmlError("doctype");
  checkTags(text);
  const refuse = () => {
    throw new XmlError("malformed");
  };
  let root: XmlElement | null;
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

// Each fails in one pass: a name ends where it must, and what follows is quoted or not.
const OPENING = /<([^\s<>/"'=]+)(?=[\s/>])([^<>"']*(?:(?:"[^<"]*"|'[^<']*')[^<>"']*)*)>/y;
const CLOSING = /<\/([^\s<>/"'=]+)\s*>/y;

/**
 * Walks a text's tags once and holds them to the bounds. Each must end the
 * element that is open, and none may stay open: the parser passes over an
 * end that fits nothing, and a text could be deeper than it seems.
 */
function checkTags(text: string): void {
  const names = new Set<string>();
  const open: string[] = [];
  /** The place after the next `end`. */
  const after = (end: string, from: number): number => {
    const found = text.indexOf(end, from);
    if (found === -1) throw new XmlError("malformed");
    return found + end.length;
  };
  const read = (pattern: RegExp, at: number): RegExpExecArray => {
    pattern.lastIndex = at;
    const found = pattern.exec(text);
    if (!found) throw new XmlError("malformed");
    return found;
  };
  let tags = 0;
  let next: number;
  for (let at = text.indexOf("<"); at !== -1; at = text.indexOf("<", next)) {
    if (++tags > MAX_TAGS) throw new XmlError("too-large");
    if (text.startsWith("<!--", at)) next = after("-->", at + 4);
    else if (text.startsWith("<![CDATA[", at)) next = after("]]>", at + 9);
    else if (text.startsWith("<?", at)) next = after("?>", at + 2);
    else if (text.startsWith("</", at)) {
      const [tag, name] = read(CLOSING, at);
      if (open.pop() !== name) throw new XmlError("malformed");
      next = at + tag.length;
    } else {
      const [tag, name = "", attributes = ""] = read(OPENING, at);
      const attributeNames = attributes.replace(/"[^"]*"|'[^']*'/g, "").match(/[^\s=/]+/g) ?? [];
      for (const one of [name, ...attributeNames]) names.add(one);
      if (!attributes.endsWith("/")) open.push(name);
      if (
        names.size > MAX_NAMES ||
        open.length > MAX_DEPTH ||
        attributeNames.length > MAX_ATTRIBUTES
      ) {
        throw new XmlError("too-large");
      }
      next = at + tag.length;
    }
  }
  if (open.length > 0) throw new XmlError("malformed");
}

/** Holds everything in `root` to the rules only what was parsed can show. */
function checkParts(root: XmlElement): void {
  const ids = new Set<string>();
  const open = [root];
  for (let element = open.pop(); element; element = open.pop()) {
    for (const attribute of Array.from(element.attributes)) {
      if (NOT_XML.test(attribute.value)) throw new XmlError("malformed");
      if ((attribute.localName ?? attribute.name).toLowerCase() !== "id") continue;
      if (ids.has(attribute.value)) throw new XmlError("repeated-id");
      ids.add(attribute.value);
    }
    for (let node = element.firstChild; node; node = node.nextSibling) {
      if (node.nodeType === ELEMENT) open.push(node as XmlElement);
      else if (![TEXT, CDATA, COMMENT].includes(node.nodeType)) throw new XmlError("doctype");
      else if (NOT_XML.test(node.nodeValue ?? "")) throw new XmlError("malformed");
    }
  }
}

/** Whether an element is `name` in `namespace`. */
export const isNamed = (element: XmlElement, namespace: string, name: string): boolean =>
  element.namespaceURI === namespace && element.localName === name;

/** The elements directly in `parent`. */
export function elementsIn(parent: XmlElement): XmlElement[] {
  const out: XmlElement[] = [];
  for (let node = parent.firstChild; node; node = node.nextSibling) {
    if (node.nodeType === ELEMENT) out.push(node as XmlElement);
  }
  return out;
}

/** The elements directly in `parent` that are `name` in `namespace`. */
export const childrenOf = (parent: XmlElement, namespace: string, name: string): XmlElement[] =>
  elementsIn(parent).filter((element) => isNamed(element, namespace, name));

/** The one element directly in `parent` that is `name` in `namespace`; null for none, or several. */
export function onlyChild(parent: XmlElement, namespace: string, name: string): XmlElement | null {
  const found = childrenOf(parent, namespace, name);
  return found.length === 1 ? (found[0] ?? null) : null;
}

/** Every element within `root`, itself among them, that is `name` in `namespace`. */
export function everyElement(root: XmlElement, namespace: string, name: string): XmlElement[] {
  const out: XmlElement[] = [];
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
export function textOf(element: XmlElement): string | null {
  let text = "";
  for (let node = element.firstChild; node; node = node.nextSibling) {
    if (node.nodeType === ELEMENT) return null;
    if (node.nodeType !== COMMENT) text += node.nodeValue ?? "";
  }
  return text;
}

/** An attribute without a namespace, or null when the element lacks it. */
export const attributeOf = (element: XmlElement, name: string): string | null =>
  element.hasAttribute(name) ? element.getAttribute(name) : null;

/** Whether `element` holds a comment at any depth. */
export function holdsComment(element: XmlElement): boolean {
  const open: XmlElement[] = [element];
  for (let next = open.pop(); next; next = open.pop()) {
    for (let node = next.firstChild; node; node = node.nextSibling) {
      if (node.nodeType === COMMENT) return true;
      if (node.nodeType === ELEMENT) open.push(node as XmlElement);
    }
  }
  return false;
}

/** Text as it stands in an element or a quoted attribute. */
export const escapeXml = (text: string): string =>
  text.replace(/[&<>"']/g, (char) => `&#${char.charCodeAt(0)};`);
