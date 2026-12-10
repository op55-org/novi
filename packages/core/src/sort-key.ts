/**
 * The order names are listed in, the same everywhere: in the server's
 * lists, whatever the database's locale, and in the web app's fakes.
 *
 * A name's sort key sets case and accents aside, compares runs of digits
 * by their value ("Report 9" before "Report 10"), and is compared as bytes
 * (UTF-8, which is the order of code points). Two names that differ only
 * by case or accent still have one order: the key ends with the name
 * itself. A key is bounded in length, so a list's cursor that holds one
 * always fits; past the bound, names that agree on everything kept are
 * ordered by what holds them (a list's ties go by id).
 *
 * Accents are the marks a reader passes over when looking a word up: the
 * diacritics on Latin, Greek, and Cyrillic letters, Hebrew's points,
 * Arabic's short vowels, Thai's tone marks, and the voicing marks of kana.
 * Marks that are letters of their script are kept in their place: the
 * vowel signs and viramas of Devanagari, Bengali, Tamil, and the other
 * scripts of India and Southeast Asia, Thai's vowels, Arabic's hamza, and
 * the marks that make й, ў, and ї letters of their own. Katakana is read
 * as the hiragana of the same sound.
 *
 * Within a script, letters then come in Unicode's order, which is the
 * alphabet's for most scripts. Where it is not, names come in Unicode's
 * order (docs/architecture.md, "Names in order", lists where).
 */

/**
 * The version of these rules. A database records the version its keys were
 * written with, and a server whose version is different writes every key
 * again before it answers its first request.
 */
export const SORT_KEY_VERSION = 2;

/** The most bytes, as UTF-8, a name's sort key takes. */
export const MAX_SORT_KEY_BYTES = 512;

/** The most bytes the folded part of a key takes; the rest is the name itself. */
const FOLDED_BYTES = 256;

/**
 * Between the folded name and the name itself: it sorts before every
 * character a folded name holds, so "a" comes before "a b".
 */
const SEPARATOR = "\u0001";

/** Control characters (C0, DEL, C1), which names do not hold. */
export const CONTROL_CHARACTERS = /\p{Cc}/gu;

/** Whether text holds a control character (a line break, a tab, an escape). */
export function hasControlCharacters(text: string): boolean {
  return new RegExp(CONTROL_CHARACTERS.source, "u").test(text);
}

/** A name's sort key; see the module comment. The same text always has the same key. */
export function nameSortKey(name: string): string {
  const plain = name.replace(CONTROL_CHARACTERS, "");
  const folded = truncateUtf8(digitRuns(fold(plain)), FOLDED_BYTES);
  const rest = MAX_SORT_KEY_BYTES - utf8Length(folded) - SEPARATOR.length;
  return `${folded}${SEPARATOR}${truncateUtf8(plain, rest)}`;
}

/**
 * Compares two sort keys as the database compares them (`COLLATE "C"`, in
 * UTF-8): by code point, which JavaScript's `<` on strings does not do for
 * characters outside the Basic Multilingual Plane.
 */
export function compareSortKeys(a: string, b: string): number {
  const left = a[Symbol.iterator]();
  const right = b[Symbol.iterator]();
  for (;;) {
    const x = left.next();
    const y = right.next();
    if (x.done || y.done) return x.done && y.done ? 0 : x.done ? -1 : 1;
    const difference = (x.value.codePointAt(0) ?? 0) - (y.value.codePointAt(0) ?? 0);
    if (difference !== 0) return Math.sign(difference);
  }
}

/** A combining mark. */
const MARK = /\p{M}/u;

/** A mark Unicode counts as a diacritic: accents, points, tones, voicing marks. */
const DIACRITIC = /\p{Diacritic}/u;

/** Letters whose diacritics are accents a reader passes over. */
const ACCENTED =
  /[\p{Script=Latin}\p{Script=Greek}\p{Script=Cyrillic}\p{Script=Hebrew}\p{Script=Arabic}\p{Script=Thai}\p{Script=Hiragana}\p{Script=Katakana}]/u;

/** Letters and the mark that makes them a letter of their own (й, ў, ї), as decomposed. */
const LETTERS_WITH_MARKS = new Set([
  "и\u0306",
  "И\u0306",
  "у\u0306",
  "У\u0306",
  "і\u0308",
  "І\u0308",
]);

/**
 * Letters with a stroke, which Unicode does not decompose, as their letter
 * without it, as accented letters are: after lower-casing.
 */
const STROKED: Readonly<Record<string, string>> = {
  ƀ: "b",
  đ: "d",
  ǥ: "g",
  ħ: "h",
  ɨ: "i",
  ɉ: "j",
  ł: "l",
  ø: "o",
  ŧ: "t",
  ƶ: "z",
};
const STROKED_LETTERS = new RegExp(`[${Object.keys(STROKED).join("")}]`, "gu");

/** Katakana that has a hiragana of the same sound, which is this far below it. */
const KATAKANA = /[\u30A1-\u30F6]/gu;
const KATAKANA_TO_HIRAGANA = 0x60;

/**
 * Case and accents set aside: compatibility decomposition (so "ﬁ" is "fi"
 * and a full-width digit is a digit), accents dropped (see the module
 * comment), katakana read as hiragana, full case folding as upper-casing
 * and lower-casing give it ("ß" is "ss"), and what remains composed again,
 * so a vowel sign written as two marks is one character, as it is typed.
 */
function fold(text: string): string {
  let kept = "";
  let base = "";
  for (const character of text.normalize("NFKD")) {
    if (!MARK.test(character)) {
      base = character;
      kept += character;
    } else if (
      !DIACRITIC.test(character) ||
      !ACCENTED.test(base) ||
      LETTERS_WITH_MARKS.has(base + character)
    ) {
      kept += character;
    }
  }
  return kept
    .replace(KATAKANA, (kana) =>
      String.fromCodePoint((kana.codePointAt(0) ?? 0) - KATAKANA_TO_HIRAGANA),
    )
    .toUpperCase()
    .toLowerCase()
    .replace(STROKED_LETTERS, (letter) => STROKED[letter] ?? letter)
    .normalize("NFC");
}

/**
 * Each run of digits as a key that sorts by its value: its length without
 * leading zeros, then its digits. Up to eight digits, the length is one
 * digit; longer runs take "9" and the length in two digits, and keep their
 * first 99 digits. Any run's key is a digit followed by digits, so runs
 * sort among other characters where digits do.
 */
function digitRuns(text: string): string {
  return text.replace(/[0-9]+/g, (run) => {
    const significant = run.replace(/^0+(?=[0-9])/, "");
    if (significant.length <= 8) return `${significant.length}${significant}`;
    const kept = significant.slice(0, 99);
    return `9${String(kept.length).padStart(2, "0")}${kept}`;
  });
}

/** Bytes text takes as UTF-8. */
function utf8Length(text: string): number {
  let bytes = 0;
  for (const character of text) {
    const point = character.codePointAt(0) ?? 0;
    bytes += point < 0x80 ? 1 : point < 0x800 ? 2 : point < 0x10000 ? 3 : 4;
  }
  return bytes;
}

/** The longest start of `text`, whole characters only, that takes at most `limit` bytes as UTF-8. */
function truncateUtf8(text: string, limit: number): string {
  let bytes = 0;
  let end = 0;
  for (const character of text) {
    const point = character.codePointAt(0) ?? 0;
    const size = point < 0x80 ? 1 : point < 0x800 ? 2 : point < 0x10000 ? 3 : 4;
    if (bytes + size > limit) break;
    bytes += size;
    end += character.length;
  }
  return text.slice(0, end);
}
