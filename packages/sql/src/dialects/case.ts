import { FOLD_FROM, FOLD_KEEP, FOLD_TO } from "./common.ts";

/**
 * Unicode's simple case mappings as character tables, for engines whose own
 * case functions do not map one character to one (ClickHouse) or whose
 * tables Novi cannot know (Redshift). A dialect writes them into a
 * statement for a function that replaces character by character
 * (`translateUTF8`, `TRANSLATE`), so every engine maps case by the Unicode
 * tables of the Node that runs Novi.
 *
 * The tables hold no quote and no backslash, so they can be written as SQL
 * text in any engine.
 */

/** Characters and what each becomes, position by position. */
export interface CharTable {
  from: string;
  to: string;
}

/** Letters whose full uppercase is several letters, but that have a simple one. */
const SIMPLE_UPPER = new Map<string, string>([
  ["ß", "ẞ"],
  ["ᾳ", "ᾼ"],
  ["ῃ", "ῌ"],
  ["ῳ", "ῼ"],
  // Greek letters with a subscript iota: ᾀ to ᾇ become ᾈ to ᾏ, and so on.
  ...[0x1f80, 0x1f90, 0x1fa0].flatMap((start) =>
    Array.from({ length: 8 }, (_, index): [string, string] => [
      String.fromCodePoint(start + index),
      String.fromCodePoint(start + 8 + index),
    ]),
  ),
]);

/** `İ`'s full lowercase is two characters (`i` and a dot above); its simple one is `i`. */
const SIMPLE_LOWER = new Map<string, string>([["İ", "i"]]);

/**
 * A table of every character `map` changes into exactly one other
 * character. Letters with a case are in the first two planes.
 */
function tableOf(map: (char: string) => string): CharTable {
  let from = "";
  let to = "";
  for (let code = 0; code < 0x20000; code++) {
    if (code >= 0xd800 && code < 0xe000) continue;
    const char = String.fromCodePoint(code);
    const mapped = map(char);
    if (mapped === char || [...mapped].length !== 1) continue;
    from += char;
    to += mapped;
  }
  return { from, to };
}

const simpleUpper = (char: string): string => SIMPLE_UPPER.get(char) ?? char.toUpperCase();
const simpleLower = (char: string): string => SIMPLE_LOWER.get(char) ?? char.toLowerCase();

const FOLDED = new Map([...FOLD_FROM].map((char, index) => [char, [...FOLD_TO][index] as string]));

/** Simple case folding of one character (see `FOLD_FROM`): `İ` stays itself. */
function simpleFold(char: string): string {
  if (char === FOLD_KEEP.from) return char;
  const lower = simpleLower(char);
  return FOLDED.get(lower) ?? lower;
}

let upper: CharTable | undefined;
let lower: CharTable | undefined;
let fold: CharTable | undefined;

/**
 * Every letter with a simple uppercase, and that uppercase. Where Unicode's
 * full mapping gives several letters, the simple one is used (`ß` becomes
 * `ẞ`, as PostgreSQL and DuckDB make it), or the letter stays as it is.
 */
export function upperTable(): CharTable {
  upper ??= tableOf(simpleUpper);
  return upper;
}

/** Every letter with a simple lowercase, and that lowercase (`İ` becomes `i`). */
export function lowerTable(): CharTable {
  lower ??= tableOf(simpleLower);
  return lower;
}

/** Every character Unicode's simple case folding changes, and what it folds to. */
export function foldTable(): CharTable {
  fold ??= tableOf(simpleFold);
  return fold;
}
