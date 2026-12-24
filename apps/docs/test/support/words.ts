import { FILES, textOf } from "./repository.ts";

/**
 * The words the app shows a person, as its source has them: what is said
 * through `t()`, and the labels the packages and the server give the web
 * app (functions, chart settings, connection and sign-in forms). A word in
 * braces stands for what is filled in.
 */

const STRING = `"((?:[^"\\\\]|\\\\.)*)"`;
/** `t("…")`, also where the call is broken over lines. */
const SAID = new RegExp(`\\bt\\(\\s*${STRING}`, "g");
/** `label: "…"` and the other properties that hold words. */
const LABELLED = new RegExp(
  `\\b(?:label|title|name|displayName|adjective|singular|plural)\\s*:\\s*${STRING}`,
  "g",
);
/** Letters of its own a sentence needs to be told by, whatever is filled in. */
const ENOUGH_LETTERS = 8;

const unquoted = (literal: string): string => JSON.parse(`"${literal}"`) as string;

const isSource = (file: string) =>
  /^(?:apps\/(?:web|server)|packages\/[\w-]+)\/src\/.*\.tsx?$/.test(file);

const whole = new Set<string>();
/** Sentences with something filled in: how they read, and whether their own words are enough. */
const filled: { pattern: RegExp; enough: boolean }[] = [];

for (const file of FILES.filter(isSource)) {
  const text = textOf(file);
  const found = [
    ...text.matchAll(SAID),
    ...(file.startsWith("apps/web/") ? [] : text.matchAll(LABELLED)),
  ];
  for (const match of found) {
    const words = unquoted(match[1] ?? "");
    const parts = words.split(/\{\w+\}/);
    if (parts.length === 1) whole.add(words);
    else {
      const literal = parts.map((part) => part.replace(/[\\^$.*+?()[\]{}|]/g, "\\$&"));
      filled.push({
        pattern: new RegExp(`^${literal.join("(.+)")}$`, "u"),
        enough: parts.join("").replace(/[^\p{L}]/gu, "").length >= ENOUGH_LETTERS,
      });
    }
  }
}

/** An amount or a time, as the app fills one in: `2`, `5 minutes ago`, `now`. */
const isAmount = (words: string) => /^(?:now|[\d,.]+(?: \w+){0,2})$/.test(words);

/**
 * Whether the app has these words, as they are or with something filled
 * in. Where a sentence has few words of its own ("{summary} of…"), what is
 * filled in must be the app's words too, or an amount.
 */
export function isShown(words: string): boolean {
  if (whole.has(words)) return true;
  return filled.some(({ pattern, enough }) => {
    const match = pattern.exec(words);
    if (match === null) return false;
    return enough || match.slice(1).every((each) => whole.has(each) || isAmount(each));
  });
}
