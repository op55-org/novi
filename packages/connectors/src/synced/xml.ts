import { NoviError } from "@novi/core";

/**
 * A scanner of XML a service sends (Analytics' metadata document), for
 * kinds that need to read one. It reads the text once, front to back:
 * every step moves forward and nothing is read twice, so its time is linear
 * in the text's length whatever the text holds (a tag left open, a
 * thousand unclosed comments). It loads nothing from outside the text: a
 * document type declaration is refused, and only XML's five named
 * entities and numeric character references are read. It is bounded in
 * size, depth, and the length of names and values; past a bound, or at
 * anything not well formed, it stops and the kind fails, saying the
 * service sent what Novi cannot read.
 *
 * It does not check that the document is valid XML beyond what it needs:
 * elements, their attributes, and their ends, in order.
 */

/** An element's start tag, as the scanner gives it. */
export interface XmlStart {
  /** Its name without a namespace prefix (`EntityType` for `edm:EntityType`). */
  name: string;
  attributes: ReadonlyMap<string, string>;
  /** `<x/>`: no end follows. */
  empty: boolean;
  /** How many elements enclose it. */
  depth: number;
}

export interface XmlScanOptions {
  /** The most characters a document may have. */
  maxLength: number;
  /** How deep elements may nest. */
  maxDepth: number;
  /** Told of each element's start. */
  onStart(start: XmlStart): void;
  /** Told of each element's end (also after an empty one's start). */
  onEnd(name: string, depth: number): void;
  /**
   * Counts into `characters` each character the scanner looks at, a
   * refusal's included: its work, which is at most twice the text's length
   * (a value is looked at again to read its references).
   */
  work?: { characters: number } | undefined;
}

/** The most attributes one element may have. */
const MAX_ATTRIBUTES = 64;
/** The longest a name may be. */
const MAX_NAME = 256;
/** The longest an attribute's value may be. */
const MAX_VALUE = 64 * 1024;

const isSpace = (code: number) => code === 0x20 || code === 0x09 || code === 0x0a || code === 0x0d;
const isNameEnd = (code: number) =>
  isSpace(code) || code === 0x3e || code === 0x2f || code === 0x3d || Number.isNaN(code);

const localName = (name: string) => {
  const colon = name.lastIndexOf(":");
  return colon < 0 ? name : name.slice(colon + 1);
};

/** An attribute's text with XML's references replaced; null if a reference is not one XML defines. */
function decode(text: string): string | null {
  if (!text.includes("&")) return text;
  let out = "";
  let index = 0;
  while (index < text.length) {
    const amp = text.indexOf("&", index);
    if (amp < 0) {
      out += text.slice(index);
      break;
    }
    out += text.slice(index, amp);
    const semi = text.indexOf(";", amp);
    if (semi < 0 || semi - amp > 12) return null;
    const name = text.slice(amp + 1, semi);
    switch (name) {
      case "amp":
        out += "&";
        break;
      case "lt":
        out += "<";
        break;
      case "gt":
        out += ">";
        break;
      case "quot":
        out += '"';
        break;
      case "apos":
        out += "'";
        break;
      default: {
        const hex = name.startsWith("#x") || name.startsWith("#X");
        const digits = hex ? name.slice(2) : name.startsWith("#") ? name.slice(1) : null;
        if (digits === null || digits === "") return null;
        const code = Number.parseInt(digits, hex ? 16 : 10);
        if (!Number.isInteger(code) || code < 1 || code > 0x10ffff) return null;
        out += String.fromCodePoint(code);
      }
    }
    index = semi + 1;
  }
  return out;
}

/**
 * Reads `text` front to back, telling `options` of each element's start
 * and end. Returns how many characters it looked at: the work it did
 * (`XmlScanOptions.work`). Throws a `NoviError` naming `what`
 * (the document, in an administrator's words) at anything past a bound or
 * not well formed.
 */
export function scanXml(text: string, what: string, options: XmlScanOptions): number {
  const refuse = (why: string) =>
    new NoviError(
      "datasource-unavailable",
      `${what} could not be read (${why}), so the sync stopped. Check the address; the copy before is kept.`,
    );
  const work = options.work ?? { characters: 0 };
  const looked = (characters: number) => {
    work.characters += Math.max(0, characters);
  };
  if (text.length > options.maxLength) throw refuse("it is too large");
  const stack: string[] = [];
  let index = 0;
  /** Where `token` begins, looking on from `from`; -1 when it is not there. */
  const find = (token: string, from: number) => {
    const found = text.indexOf(token, from);
    looked((found < 0 ? text.length : found + token.length) - from);
    return found;
  };
  /** The index just past `token`, looking on from `from`; refuses if it is not there. */
  const past = (token: string, from: number, why: string) => {
    const found = find(token, from);
    if (found < 0) throw refuse(why);
    return found + token.length;
  };
  const readName = (from: number): { name: string; end: number } => {
    let end = from;
    while (end < text.length && !isNameEnd(text.charCodeAt(end))) {
      end++;
      if (end - from > MAX_NAME) {
        looked(end - from);
        throw refuse("a name is too long");
      }
    }
    looked(end - from + 1);
    if (end === from) throw refuse("a tag has no name");
    return { name: text.slice(from, end), end };
  };
  const skipSpace = (from: number) => {
    let at = from;
    while (at < text.length && isSpace(text.charCodeAt(at))) at++;
    looked(at - from);
    return at;
  };

  while (index < text.length) {
    const open = find("<", index);
    if (open < 0) break;
    index = open;
    if (text.startsWith("<?", index)) {
      index = past("?>", index + 2, "an instruction is never closed");
      continue;
    }
    if (text.startsWith("<!--", index)) {
      index = past("-->", index + 4, "a comment is never closed");
      continue;
    }
    if (text.startsWith("<![CDATA[", index)) {
      index = past("]]>", index + 9, "a section is never closed");
      continue;
    }
    if (text.startsWith("<!", index)) throw refuse("it declares a document type");
    if (text.startsWith("</", index)) {
      const { name, end } = readName(index + 2);
      const close = skipSpace(end);
      if (text.charCodeAt(close) !== 0x3e) throw refuse("an end tag is never closed");
      const expected = stack.pop();
      if (expected !== name) throw refuse("its elements are not closed in order");
      index = close + 1;
      options.onEnd(localName(name), stack.length);
      continue;
    }
    // A start tag: its name, then attributes until `>` or `/>`.
    const { name, end } = readName(index + 1);
    const attributes = new Map<string, string>();
    let at = end;
    let empty = false;
    for (;;) {
      at = skipSpace(at);
      if (at >= text.length) throw refuse("a tag is never closed");
      const code = text.charCodeAt(at);
      if (code === 0x3e) {
        at++;
        break;
      }
      if (code === 0x2f) {
        if (text.charCodeAt(at + 1) !== 0x3e) throw refuse("a tag is never closed");
        at += 2;
        empty = true;
        break;
      }
      const attribute = readName(at);
      at = skipSpace(attribute.end);
      if (text.charCodeAt(at) !== 0x3d) throw refuse("an attribute has no value");
      at = skipSpace(at + 1);
      const quote = text[at];
      if (quote !== '"' && quote !== "'") throw refuse("an attribute's value is not quoted");
      const close = find(quote, at + 1);
      if (close < 0) throw refuse("an attribute's value is never closed");
      if (close - at > MAX_VALUE) throw refuse("an attribute's value is too long");
      looked(close - at);
      const value = decode(text.slice(at + 1, close));
      if (value === null) throw refuse("an attribute's value holds an unknown reference");
      if (attributes.size >= MAX_ATTRIBUTES) throw refuse("an element has too many attributes");
      attributes.set(localName(attribute.name), value);
      at = close + 1;
    }
    if (stack.length + 1 > options.maxDepth) throw refuse("its elements nest too deep");
    index = at;
    options.onStart({ name: localName(name), attributes, empty, depth: stack.length });
    if (empty) options.onEnd(localName(name), stack.length);
    else stack.push(name);
  }
  if (stack.length > 0) throw refuse("it ends before its elements are closed");
  return work.characters;
}
