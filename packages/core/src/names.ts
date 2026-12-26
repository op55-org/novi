import type { z } from "zod";

/**
 * The characters a name people type may hold: one rule for every name in
 * the product (collections, questions, dashboards and their tabs, groups,
 * people, data sources, tables and fields, agents, the site).
 *
 * A name cannot hold control characters (line breaks, tabs), line or
 * paragraph separators, the characters that change the direction text is
 * shown in (the bidirectional embeddings, overrides, isolates, and marks),
 * or other format characters, which are not shown (a zero-width space, a
 * soft hyphen, a word joiner, tags): each can make one name look like
 * another, hide part of it, or break a line where lists show one. Allowed
 * are the joiners that scripts and emoji need (U+200C and U+200D) and the
 * tags that spell a subdivision's flag after 🏴. Names saved before this
 * rule are kept as they are and shown as text.
 */

/** Control, format, and lone surrogate characters, and line and paragraph separators. */
const HIDDEN = /[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u;

/** Zero-width non-joiner and joiner, which scripts and emoji sequences need. */
const JOINERS = new Set(["\u200C", "\u200D"]);

/** Line breaks, tabs, and separators, which a name made from other text has as blanks. */
const BREAKS = /[\p{Cc}\p{Zl}\p{Zp}]/u;

/** A subdivision's flag: 🏴, tag letters and digits, cancel tag. */
const FLAG = "\\u{1F3F4}[\\u{E0030}-\\u{E0039}\\u{E0061}-\\u{E007A}]{1,7}\\u{E007F}";
const FLAG_TAGS = new RegExp(FLAG, "gu");
/** Splits text around each flag, keeping the flags at odd places. */
const AROUND_FLAGS = new RegExp(`(${FLAG})`, "u");

/** What people call the characters a name most often brings by accident. */
const CALLED: ReadonlyMap<number, string> = new Map([
  [0x09, "tab"],
  [0x0a, "line break"],
  [0x0d, "line break"],
  [0xad, "soft hyphen"],
  [0x061c, "Arabic letter mark"],
  [0x200b, "zero-width space"],
  [0x200e, "left-to-right mark"],
  [0x200f, "right-to-left mark"],
  [0x2028, "line separator"],
  [0x2029, "paragraph separator"],
  [0x202a, "left-to-right embedding"],
  [0x202b, "right-to-left embedding"],
  [0x202c, "pop directional formatting"],
  [0x202d, "left-to-right override"],
  [0x202e, "right-to-left override"],
  [0x2060, "word joiner"],
  [0x2066, "left-to-right isolate"],
  [0x2067, "right-to-left isolate"],
  [0x2068, "first strong isolate"],
  [0x2069, "pop directional isolate"],
  [0xfeff, "zero-width no-break space"],
]);

/** The most characters a message names; it says how many more there are. */
const NAMED_AT_MOST = 3;

/** The characters `name` holds that a name cannot, each once, in the order they come. */
function hiddenIn(name: string): string[] {
  const found = new Set<string>();
  for (const character of name.replace(FLAG_TAGS, "")) {
    if (HIDDEN.test(character) && !JOINERS.has(character)) found.add(character);
  }
  return [...found];
}

/** A character as a message names it: what it is called, and its code point. */
function described(character: string): string {
  const point = character.codePointAt(0) ?? 0;
  const code = `U+${point.toString(16).toUpperCase().padStart(4, "0")}`;
  const called = CALLED.get(point);
  return called === undefined ? `the hidden character ${code}` : `the ${called} (${code})`;
}

/**
 * Why `name` cannot be a name, saying what to remove; null when it can.
 * Only the characters are judged: length and blanks are the schema's.
 * `what` names the place it is written in ("The filter's label").
 */
export function nameCharacterProblem(name: string, what = "A name"): string | null {
  const found = hiddenIn(name);
  if (found.length === 0) return null;
  const named = found.slice(0, NAMED_AT_MOST).map(described);
  const more = found.length - named.length;
  const list =
    more > 0
      ? `${named.join(", ")}, and ${more} more like ${more === 1 ? "it" : "them"}`
      : named.length === 1
        ? named[0]
        : `${named.slice(0, -1).join(", ")} and ${named.at(-1)}`;
  return `${what} cannot hold line breaks, tabs, or characters that are not shown or that change the direction of text. Remove ${list}.`;
}

/**
 * `schema` with its text held to the rule for names, a refusal saying
 * `what` it is ("The filter's label"): for names people write, inside a
 * document or out. Only what is written is held to it, through the schemas
 * of input; what is stored is read as it is.
 */
export function heldAsName<S extends z.ZodType<string>>(schema: S, what: string): S {
  return schema.superRefine((name, context) => {
    const problem = nameCharacterProblem(name, what);
    if (problem !== null) context.addIssue({ code: "custom", message: problem });
  }) as S;
}

/** `text` with each character a name cannot hold given by `instead` (flags kept whole). */
function replaceHidden(text: string, instead: (character: string) => string): string {
  return text
    .split(AROUND_FLAGS)
    .map((part, index) => {
      if (index % 2 === 1) return part;
      let kept = "";
      for (const character of part) {
        kept += !HIDDEN.test(character) || JOINERS.has(character) ? character : instead(character);
      }
      return kept;
    })
    .join("");
}

/**
 * `text` without the characters a name cannot hold, each line break or
 * tab a blank: for a name made from what someone else wrote (a sign-in
 * provider's), when nobody is there to ask.
 */
export function withoutHiddenCharacters(text: string): string {
  return replaceHidden(text, (character) => (BREAKS.test(character) ? " " : ""));
}

/**
 * `text` with each character a name cannot hold as `by`: for a name a
 * machine gives (a synced source's service names its tables and columns),
 * where each was stays to be seen and two names that differ only by
 * one stay apart.
 */
export function withHiddenCharactersAs(text: string, by: string): string {
  return replaceHidden(text, () => by);
}

/** Line breaks and tabs, and the letters and marks that are drawn as a blank. */
const DRAWN_BLANK = /[\t\n\v\f\r\u0085\u2800\u3164\uFFA0]/g;

/** Characters of which nothing is drawn: joiners, variation selectors, soft hyphens, marks of direction. */
const DRAWN_NOT = /[\p{Cc}\p{Default_Ignorable_Code_Point}\uFFF9-\uFFFB]/gu;

/** Words of plain characters with one space between them, which look as they are written. */
const PLAIN = /^[!-~]+(?: [!-~]+)*$/;

/**
 * `name` as it looks to whoever reads it: what is not drawn is left out, every blank is one
 * space and none stands at an end, and a character that is another in a different form is that
 * other. Two names a reader cannot tell apart give the same text here; compare names by it
 * wherever a person must know which one is meant, and show the name itself as it is written.
 */
export function asItLooks(name: string): string {
  if (PLAIN.test(name)) return name;
  return name
    .replace(DRAWN_BLANK, " ")
    .replace(DRAWN_NOT, "")
    .normalize("NFKC")
    .replace(/\s+/g, " ")
    .trim();
}
