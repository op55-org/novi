import { lex, templateTags } from "@novi/query";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  clickhouse,
  type Dialect,
  duckdb,
  influxdb,
  influxql,
  mariadb,
  mysql,
  type NativeLanguage,
  postgres,
  redshift,
  renderNative,
  sqlite,
} from "../src/index.ts";
import { type Engine, openEngines } from "./engines.ts";
import { DATASOURCE, type EngineId } from "./fixtures.ts";
import { between, mulberry32, pick } from "./random.ts";

/**
 * Text with no template tag in it is the language's own, and reaches the
 * engine exactly as written: `[[ … ]]` is an optional clause only around a
 * tag. A nested array (`ARRAY[[1,2],[3,4]]`, `[[1]]`, `a[[1]]`) is never
 * read as one, on any engine; generated text, with strings, names,
 * comments, and brackets nested every way, holds it for every language
 * Novi ships.
 */

const LANGUAGES: [string, Dialect | NativeLanguage][] = [
  ["sqlite", sqlite],
  ["duckdb", duckdb],
  ["postgres", postgres],
  ["redshift", redshift],
  ["clickhouse", clickhouse],
  ["mysql", mysql],
  ["mariadb", mariadb],
  ["influxdb", influxdb],
  ["influxql", influxql],
];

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

/** The three texts that were rewritten, each with the engines that run it and their answer. */
const NESTED: { text: string; engines: EngineId[]; answer: unknown }[] = [
  {
    text: "SELECT ARRAY[[1,2],[3,4]] AS a",
    engines: ["duckdb", "postgres", "clickhouse", "influxdb"],
    answer: [
      [
        ["1", "2"],
        ["3", "4"],
      ],
    ],
  },
  {
    text: "SELECT [[1,2],[3,4]] AS a",
    engines: ["duckdb", "clickhouse", "influxdb"],
    answer: [
      [
        ["1", "2"],
        ["3", "4"],
      ],
    ],
  },
  {
    text: "SELECT arr[[1]] AS a FROM (SELECT [5,6] AS arr) AS t",
    engines: ["clickhouse"],
    answer: [["5"]],
  },
  { text: "SELECT [[1]] AS a", engines: ["duckdb", "clickhouse", "influxdb"], answer: [[["1"]]] },
];

describe("text with no tag", () => {
  it("is rendered exactly as written in every language", () => {
    for (const [name, language] of LANGUAGES) {
      for (const { text } of NESTED) {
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

describe("a nested array on the engines that take one", () => {
  let engines: Engine[] = [];
  beforeAll(async () => {
    engines = (await openEngines()).filter((engine) => !engine.standIn);
  }, 300_000);
  afterAll(async () => {
    for (const engine of engines) await engine.close();
  });

  it("answers what the engine answers for the text as written", async () => {
    const leaves = (value: unknown): unknown =>
      Array.isArray(value) ? value.map(leaves) : String(value);
    let ran = 0;
    for (const engine of engines) {
      for (const { text, engines: takes, answer } of NESTED) {
        if (!takes.includes(engine.id)) continue;
        const request = renderNative(native(text, engine.dialect), {}, engine.dialect, options);
        expect(request.text, `${engine.name}: ${text}`).toBe(text);
        const rows = await engine.raw(request.text, request.params, request.kinds);
        expect(rows.map(leaves), `${engine.name}: ${text}`).toEqual([answer]);
        ran += 1;
      }
    }
    // DuckDB and PostgreSQL on PGlite are always here.
    expect(ran).toBeGreaterThanOrEqual(3);
  }, 120_000);
});
