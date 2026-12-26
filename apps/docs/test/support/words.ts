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
  `\\b(?:label|title|name|displayName|ofRows|adjective|singular|plural)\\s*:\\s*${STRING}`,
  "g",
);
/** Letters of its own a sentence needs to be told by, whatever is filled in. */
const ENOUGH_LETTERS = 8;

const unquoted = (literal: string): string => JSON.parse(`"${literal}"`) as string;

/** The app's source, but for the gallery its developers look at. */
const isSource = (file: string) =>
  /^(?:apps\/(?:web|server)|packages\/[\w-]+)\/src\/.*\.tsx?$/.test(file) &&
  !file.startsWith("apps/web/src/features/dev/");

/**
 * The part of the app a file belongs to: a feature (`questions`), a screen of
 * the administrator's (`admin/people`), a package (`viz`), the server, or
 * `everywhere` for what stands around every screen and what all are made of.
 */
function areaOf(file: string): string {
  const [, feature, screen] =
    /^apps\/web\/src\/features\/([\w-]+)\/(?:([\w-]+)\/)?/.exec(file) ?? [];
  if (feature === "admin") return screen === undefined ? "admin" : `admin/${screen}`;
  if (feature !== undefined) return feature;
  const [, owner = "", name = ""] = /^(apps|packages)\/([\w-]+)\//.exec(file) ?? [];
  return owner === "packages" || name === "server" ? name : "everywhere";
}

/** The words the app says as they are, and the parts of it that say them. */
const whole = new Map<string, Set<string>>();
/** Sentences with something filled in: how they read, whether their own words are enough, and where. */
const filled: { pattern: RegExp; enough: boolean; area: string }[] = [];

for (const file of FILES.filter(isSource)) {
  const text = textOf(file);
  const found = [
    ...text.matchAll(SAID),
    ...(file.startsWith("apps/web/") ? [] : text.matchAll(LABELLED)),
  ];
  for (const match of found) {
    const words = unquoted(match[1] ?? "");
    const parts = words.split(/\{\w+\}/);
    if (parts.length === 1) whole.set(words, (whole.get(words) ?? new Set()).add(areaOf(file)));
    else {
      const literal = parts.map((part) => part.replace(/[\\^$.*+?()[\]{}|]/g, "\\$&"));
      filled.push({
        pattern: new RegExp(`^${literal.join("(.+)")}$`, "u"),
        enough: parts.join("").replace(/[^\p{L}]/gu, "").length >= ENOUGH_LETTERS,
        area: areaOf(file),
      });
    }
  }
}

/** An amount or a time, as the app fills one in: `2`, `5 minutes ago`, `now`. */
const isAmount = (words: string) => /^(?:now|[\d,.]+(?: \w+){0,2})$/.test(words);

/**
 * The parts of the app that have these words, as they are or with something
 * filled in. Where a sentence has few words of its own ("{summary} of…"),
 * what is filled in must be the app's words too, or an amount.
 */
export function areasOf(words: string): string[] {
  const exact = whole.get(words);
  if (exact !== undefined) return [...exact].sort();
  const said = filled.flatMap(({ pattern, enough, area }) => {
    const match = pattern.exec(words);
    if (match === null) return [];
    const holds = enough || match.slice(1).every((each) => whole.has(each) || isAmount(each));
    return holds ? [area] : [];
  });
  return [...new Set(said)].sort();
}

/** Whether the app has these words anywhere. */
export const isShown = (words: string): boolean => areasOf(words).length > 0;
