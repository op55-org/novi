import { lex, templateTags } from "@novi/query";
import { describe, expect, it } from "vitest";
import { type Dialect, type NativeLanguage, renderNative } from "../src/index.ts";
import { DESCRIPTORS } from "./engines/index.ts";
import { DATASOURCE } from "./fixtures.ts";
import { NESTED } from "./nested-arrays.ts";
import { between, mulberry32, pick } from "./random.ts";

/**
 * Text with no template tag in it is the language's own, and reaches the
 * engine exactly as written: `[[ … ]]` is an optional clause only around a
 * tag. A nested array (`ARRAY[[1,2],[3,4]]`, `[[1]]`, `a[[1]]`) is never
 * read as one, on any engine; generated text, with strings, names,
 * comments, and brackets nested every way, holds it for every language
 * Novi ships.
 */

/** Every language Novi ships, by name: each registered engine's (`EngineDescriptor.languages`). */
const LANGUAGES: [string, Dialect | NativeLanguage][] = DESCRIPTORS.flatMap((descriptor) =>
  descriptor.languages.map((language): [string, Dialect | NativeLanguage] => [
    "target" in language ? language.id : descriptor.id,
    language,
  ]),
);

const options = { reportTimeZone: "UTC", weekStart: 1, now: Date.parse("2026-03-10T15:00:00Z") };

/** `text` as a question in `language` (an engine's SQL where it is a dialect). */
const native = (text: string, language: Dialect | NativeLanguage) => ({
  type: "native" as const,
  version: 1 as const,
  language: "target" in language ? language.id : "sql",
  datasourceId: DATASOURCE,
  text,
  tags: [],
});

/** What reaches the engine for text with no tags, or the refusal's words. */
function rendered(text: string, language: Dialect | NativeLanguage): string {
  try {
    const result = renderNative(native(text, language), {}, language, options);
    expect(result.params).toEqual([]);
    return result.text;
  } catch (error) {
    return `refused: ${error instanceof Error ? error.message : String(error)}`;
  }
}

describe("text with no tag", () => {
  it("is rendered exactly as written in every language", () => {
    for (const [name, language] of LANGUAGES) {
      for (const text of Object.values(NESTED)) {
        expect(rendered(text, language), `${name}: ${text}`).toBe(text);
      }
    }
  });

  it("is never changed by the reader, over generated text in every language", () => {
    // Every fragment is whole: strings, names, comments, and expressions closed, brackets
    // standing alone or doubled, as nested arrays and indexes write them.
    const fragments = [
      "SELECT",
      "a",
      "x1",
      "FROM",
      "t",
      "WHERE",
      "AND",
      "ARRAY",
      "1",
      "2.5",
      " ",
      "\n",
      ",",
      "(",
      ")",
      "+",
      "*",
      "/",
      "=",
      "=~",
      "!~",
      ".",
      "[",
      "]",
      "[[",
      "]]",
      "[ [",
      "] ]",
      "{",
      "}",
      "'it''s [[ x ]]'",
      "'a\\'[[b'",
      '"name [[x]]"',
      "`q [[ ]]`",
      "[col]",
      "-- line [[ x\n",
      "# hash ]]\n",
      "/* block [[ ]] */",
      "/* /* nested */ [[ */",
      "$$ dollar [[x]] $$",
      "$t$ ]] $t$",
      "E'\\' [[ '",
      "/[{1}]/",
      "/a\\/[[b/",
      ";",
    ];
    for (const [name, language] of LANGUAGES) {
      const syntax = language.syntax;
      const seed = name.length * 7919;
      const random = mulberry32(seed);
      for (let index = 0; index < 3000; index++) {
        let text = "";
        const parts = between(random, 1, 14);
        for (let part = 0; part < parts; part++) text += pick(random, fragments);
        if (text.includes("{{")) continue;
        const where = `${name}, seed ${seed}, case ${index}: ${JSON.stringify(text)}`;
        const { tokens } = lex(text, syntax);
        expect(
          tokens.some((token) => token.kind === "open" || token.kind === "close"),
          where,
        ).toBe(false);
        const { diagnostics } = templateTags(text, syntax);
        expect(
          diagnostics.filter((each) => /clause|\]\]/.test(each.message)),
          where,
        ).toEqual([]);
        // Text the reader finds nothing wrong with reaches the engine as written.
        if (diagnostics.length === 0) expect(rendered(text, language), where).toBe(text);
      }
    }
  });
});
