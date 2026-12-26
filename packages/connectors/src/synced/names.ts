import { createHash } from "node:crypto";
import { withHiddenCharactersAs } from "@novi/core/engine";

/**
 * Names in a copy. A service names its tables and columns as it likes (an
 * open table's columns come from its data): the store gives each one a name
 * that people's SQL can use and that no other name of the same table takes,
 * and keeps the service's own as its label where the two differ.
 *
 * A name is kept as the service gave it when it can be: 1 to 63 characters,
 * none of the characters a name people type cannot hold (control and
 * format characters, the ones that change the direction text is shown in;
 * one rule for every name, `withHiddenCharactersAs` in core), not starting
 * with `__novi` (the store's own), and not the same as another name of the
 * table but for case. Otherwise:
 *
 * | The service's name | In the copy |
 * | --- | --- |
 * | Characters a name cannot hold | each one `_` |
 * | Empty | `column` |
 * | Starting with `__novi`, in any case | `x` before it |
 * | Longer than 63 characters | its first 54, `_`, and 8 characters of its hash |
 * | One of several the same but for case | all but the first in code point order end in `_` and 6 characters of its hash |
 *
 * The same names always give the same result, whatever order they come in.
 */

/** The longest name the copy gives a table or column. */
export const NAME_MAX = 63;

/** The prefix of names the store keeps for itself; no table or column of a kind is given one. */
export const RESERVED_PREFIX = "__novi";

/**
 * A name as SQL over the copy matches it: DuckDB reads the letters A to Z in either case, and
 * every other letter only as it is spelled, so `qty` finds a column `QTY` and `coût` finds no
 * column `COÛT`. (Two names of one table differ by more than the case of any letter, `copyNames`.)
 */
export const nameInCopySql = (name: string): string =>
  name.replace(/[A-Z]/g, (letter) => letter.toLowerCase());

const hash = (text: string, length: number) =>
  createHash("sha256").update(text, "utf8").digest("hex").slice(0, length);

/** Cut to at most `max` characters, never inside a surrogate pair. */
function cut(text: string, max: number): string {
  const chars = Array.from(text);
  return chars.length <= max ? text : chars.slice(0, max).join("");
}

/** A name on its own made allowed: see the module comment. */
export function allowedName(name: string): string {
  let clean = withHiddenCharactersAs(name, "_");
  if (clean === "") clean = "column";
  if (clean.toLowerCase().startsWith(RESERVED_PREFIX)) clean = `x${clean}`;
  if (Array.from(clean).length > NAME_MAX) {
    clean = `${cut(clean, NAME_MAX - 9)}_${hash(name, 8)}`;
  }
  return clean;
}

/** `clean` with `suffix` after it, cut so the whole is at most `NAME_MAX` characters. */
const withSuffix = (clean: string, suffix: string) =>
  `${cut(clean, NAME_MAX - Array.from(suffix).length)}${suffix}`;

/**
 * Names for `names` (the service's, each once), distinct from each other
 * and from `taken` ignoring case: the service's name to the copy's.
 * `taken` are names already in the copy that keep theirs (the columns an
 * open table had before a batch brought more).
 */
export function copyNames(
  names: readonly string[],
  taken: Iterable<string> = [],
): Map<string, string> {
  const used = new Set([...taken].map((name) => name.toLowerCase()));
  const groups = new Map<string, string[]>();
  for (const name of new Set(names)) {
    const folded = allowedName(name).toLowerCase();
    const group = groups.get(folded) ?? [];
    group.push(name);
    groups.set(folded, group);
  }
  const out = new Map<string, string>();
  for (const [folded, group] of groups) {
    group.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    group.forEach((name, index) => {
      const clean = allowedName(name);
      let chosen =
        index === 0 && !used.has(folded) ? clean : withSuffix(clean, `_${hash(name, 6)}`);
      // A suffix that meets another name still: longer hashes until it does not.
      for (let length = 10; used.has(chosen.toLowerCase()) && length <= 64; length += 4) {
        chosen = withSuffix(clean, `_${hash(name, length)}`);
      }
      used.add(chosen.toLowerCase());
      out.set(name, chosen);
    });
  }
  return out;
}
