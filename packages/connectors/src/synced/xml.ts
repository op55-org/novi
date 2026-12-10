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
 * What it gives, it reads as XML 1.0 does or refuses: one root element and
 * nothing but space, comments, and instructions outside it; names made of
 * the characters XML allows in names; each attribute once, its value
 * quoted, holding no `<`, its references XML's own and naming characters
 * XML allows, its line ends and tabs read as spaces; comments without
 * `--`. Text between elements is passed over: no kind reads it, so it is
 * not checked. Namespaces are not resolved: an element is given by its
 * name without a prefix, and an attribute by its name as written, prefix
 * and all (`x:Name` is not `Name`).
 */

/** An element's start tag, as the scanner gives it. */
export interface XmlStart {
  /** Its name without a namespace prefix (`EntityType` for `edm:EntityType`). */
  name: string;
  /** Its attributes by name as written: a prefixed one keeps its prefix (`x:Name`). */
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
/** The longest a name may be, in UTF-16 code units. */
const MAX_NAME = 256;
/** The longest an attribute's value may be. */
const MAX_VALUE = 64 * 1024;
/** The longest a reference may be between `&` and `;` (`#x10FFFF` and room to spare). */
const MAX_REFERENCE = 12;

const isSpace = (code: number) => code === 0x20 || code === 0x09 || code === 0x0a || code === 0x0d;
const isNameEnd = (code: number) =>
  isSpace(code) || code === 0x3e || code === 0x2f || code === 0x3d || Number.isNaN(code);

/** XML 1.0's `Char`: what a document may hold, written or referred to. */
const isXmlCharacter = (code: number) =>
  code === 0x09 ||
  code === 0x0a ||
  code === 0x0d ||
  (code >= 0x20 && code <= 0xd7ff) ||
  (code >= 0xe000 && code <= 0xfffd) ||
  (code >= 0x10000 && code <= 0x10ffff);

/** XML 1.0's `NameStartChar`. */
const isNameStart = (code: number) =>
  (code >= 0x61 && code <= 0x7a) ||
  (code >= 0x41 && code <= 0x5a) ||
  code === 0x3a ||
  code === 0x5f ||
  (code >= 0xc0 && code <= 0xd6) ||
  (code >= 0xd8 && code <= 0xf6) ||
  (code >= 0xf8 && code <= 0x2ff) ||
  (code >= 0x370 && code <= 0x37d) ||
  (code >= 0x37f && code <= 0x1fff) ||
  code === 0x200c ||
  code === 0x200d ||
  (code >= 0x2070 && code <= 0x218f) ||
  (code >= 0x2c00 && code <= 0x2fef) ||
  (code >= 0x3001 && code <= 0xd7ff) ||
  (code >= 0xf900 && code <= 0xfdcf) ||
  (code >= 0xfdf0 && code <= 0xfffd) ||
  (code >= 0x10000 && code <= 0xeffff);

/** XML 1.0's `NameChar`. */
const isNameCharacter = (code: number) =>
  isNameStart(code) ||
  code === 0x2d ||
  code === 0x2e ||
  (code >= 0x30 && code <= 0x39) ||
  code === 0xb7 ||
  (code >= 0x300 && code <= 0x36f) ||
  code === 0x203f ||
  code === 0x2040;

/** The code point at `index`, or -1 for half a surrogate pair standing alone. */
function codePointAt(text: string, index: number): number {
  const code = text.charCodeAt(index);
  if (code < 0xd800 || code > 0xdfff) return code;
  const low = text.charCodeAt(index + 1);
  if (code <= 0xdbff && low >= 0xdc00 && low <= 0xdfff)
    return (code - 0xd800) * 0x400 + low - 0xdc00 + 0x10000;
  return -1;
}

const isDigits = (text: string, hex: boolean) => {
  if (text === "") return false;
  for (let index = 0; index < text.length; index++) {
    const code = text.charCodeAt(index);
    const digit = code >= 0x30 && code <= 0x39;
    const letter = hex && ((code >= 0x41 && code <= 0x46) || (code >= 0x61 && code <= 0x66));
    if (!digit && !letter) return false;
  }
  return true;
};

const NAMED: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };

/**
 * An attribute's value as XML reads it: references replaced, and each line
 * end (`\r\n`, `\r`, or `\n`) and tab written in it read as one space. Gives
 * why it cannot be read instead, when it holds a `<`, a character XML does
 * not allow, or a reference that is not XML's own.
 */
function attributeValue(text: string): { value: string } | { refused: string } {
  let out = "";
  let from = 0;
  let index = 0;
  while (index < text.length) {
    const code = codePointAt(text, index);
    if (code === 0x3c) return { refused: "an attribute's value holds a <" };
    if (code < 0 || !isXmlCharacter(code)) {
      return { refused: "a value holds a character XML does not allow" };
    }
    if (code === 0x09 || code === 0x0a || code === 0x0d) {
      out += `${text.slice(from, index)} `;
      index += code === 0x0d && text.charCodeAt(index + 1) === 0x0a ? 2 : 1;
      from = index;
      continue;
    }
    if (code !== 0x26) {
      index += code > 0xffff ? 2 : 1;
      continue;
    }
    let semi = index + 1;
    while (semi < text.length && semi - index <= MAX_REFERENCE && text.charCodeAt(semi) !== 0x3b) {
      semi++;
    }
    if (semi >= text.length || text.charCodeAt(semi) !== 0x3b) {
      return { refused: "an attribute's value holds an unknown reference" };
    }
    const name = text.slice(index + 1, semi);
    let replaced = NAMED[name];
    if (replaced === undefined) {
      // `&#` and decimal digits, or `&#x` and hexadecimal ones: nothing else (XML's `CharRef`).
      const hex = name.startsWith("#x");
      const digits = hex ? name.slice(2) : name.startsWith("#") ? name.slice(1) : "";
      if (!isDigits(digits, hex)) {
        return { refused: "an attribute's value holds an unknown reference" };
      }
      const referred = Number.parseInt(digits, hex ? 16 : 10);
      if (!isXmlCharacter(referred)) {
        return { refused: "a value refers to a character XML does not allow" };
      }
      replaced = String.fromCodePoint(referred);
    }
    out += text.slice(from, index) + replaced;
    index = semi + 1;
    from = index;
  }
  return { value: from === 0 ? text : out + text.slice(from) };
}

const localName = (name: string) => {
  const colon = name.lastIndexOf(":");
  return colon < 0 ? name : name.slice(colon + 1);
};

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
      const code = codePointAt(text, end);
      if (end === from ? !isNameStart(code) : !isNameCharacter(code)) {
        looked(end - from + 1);
        throw refuse("a name holds a character XML does not allow in names");
      }
      end += code > 0xffff ? 2 : 1;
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

  // A byte-order mark a decoder left in place is not text.
  let index = text.charCodeAt(0) === 0xfeff ? 1 : 0;
  let rooted = false;
  while (index < text.length) {
    if (stack.length === 0) {
      // Outside the root element: only space, comments, and instructions.
      index = skipSpace(index);
      if (index >= text.length) break;
      if (text.charCodeAt(index) !== 0x3c) throw refuse("it has text outside its root element");
    }
    const open = find("<", index);
    if (open < 0) break;
    index = open;
    if (text.startsWith("<?", index)) {
      index = past("?>", index + 2, "an instruction is never closed");
      continue;
    }
    if (text.startsWith("<!--", index)) {
      // `--` stands only at a comment's end (XML's `Comment`).
      const dashes = find("--", index + 4);
      if (dashes < 0) throw refuse("a comment is never closed");
      looked(1);
      if (text.charCodeAt(dashes + 2) !== 0x3e) throw refuse("a comment holds --");
      index = dashes + 3;
      continue;
    }
    if (text.startsWith("<![CDATA[", index)) {
      if (stack.length === 0) throw refuse("it has text outside its root element");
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
    if (stack.length === 0 && rooted) throw refuse("it has more than one root element");
    rooted = true;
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
      const read = attributeValue(text.slice(at + 1, close));
      if ("refused" in read) throw refuse(read.refused);
      if (attributes.has(attribute.name)) throw refuse("an element has the same attribute twice");
      if (attributes.size >= MAX_ATTRIBUTES) throw refuse("an element has too many attributes");
      attributes.set(attribute.name, read.value);
      at = close + 1;
      const next = text.charCodeAt(at);
      if (at < text.length && !isSpace(next) && next !== 0x3e && next !== 0x2f) {
        throw refuse("an attribute is not followed by space");
      }
    }
    if (stack.length + 1 > options.maxDepth) throw refuse("its elements nest too deep");
    index = at;
    options.onStart({ name: localName(name), attributes, empty, depth: stack.length });
    if (empty) options.onEnd(localName(name), stack.length);
    else stack.push(name);
  }
  if (stack.length > 0) throw refuse("it ends before its elements are closed");
  if (!rooted) throw refuse("it has no root element");
  return work.characters;
}
