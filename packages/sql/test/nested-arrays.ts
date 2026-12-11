import { expect } from "vitest";
import { renderNative } from "../src/index.ts";
import type { Engine } from "./engines.ts";
import { DATASOURCE } from "./fixtures.ts";

/**
 * Nested arrays, which `[[ … ]]` around no tag must never be read as: the
 * text of each, which every language renders exactly as written
 * (`template-text.test.ts`), and the answer an engine that takes it gives
 * (each engine's own test says which it takes).
 */
export const NESTED = {
  literal: "SELECT ARRAY[[1,2],[3,4]] AS a",
  brackets: "SELECT [[1,2],[3,4]] AS a",
  index: "SELECT arr[[1]] AS a FROM (SELECT [5,6] AS arr) AS t",
  one: "SELECT [[1]] AS a",
} as const;

/** What each text answers where the engine takes it, its leaves as text. */
const ANSWERS: Record<keyof typeof NESTED, unknown> = {
  literal: [
    [
      ["1", "2"],
      ["3", "4"],
    ],
  ],
  brackets: [
    [
      ["1", "2"],
      ["3", "4"],
    ],
  ],
  index: [["5"]],
  one: [[["1"]]],
};

/** Holds an engine to each of `texts`: sent as written, and answered as the engine answers it. */
export async function expectNested(
  engine: Engine,
  texts: readonly (keyof typeof NESTED)[],
): Promise<void> {
  const leaves = (value: unknown): unknown =>
    Array.isArray(value) ? value.map(leaves) : String(value);
  const options = { reportTimeZone: "UTC", weekStart: 1, now: 0 };
  for (const name of texts) {
    const text = NESTED[name];
    const query = {
      type: "native" as const,
      version: 1 as const,
      language: "sql",
      datasourceId: DATASOURCE,
      text,
      tags: [],
    };
    const request = renderNative(query, {}, engine.dialect, options);
    expect(request.text, `${engine.name}: ${text}`).toBe(text);
    const rows = await engine.raw(request.text, request.params, request.kinds);
    expect(rows.map(leaves), `${engine.name}: ${text}`).toEqual([ANSWERS[name]]);
  }
}
