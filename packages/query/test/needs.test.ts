import type { NativeQuery, NativeSyntax, ParameterValues } from "@novi/core";
import { describe, expect, it } from "vitest";
import { applyParameters, filteredNeeds, neededVariables, unmetNeed } from "../src/index.ts";
import { DATASOURCE } from "./fixtures.ts";

/** What SQL cannot run without, and which filter is to give it. */

const SYNTAX: NativeSyntax = {
  optionalClauses: true,
  tagKinds: ["value", "field-filter"],
  strings: [{ quote: "'", backslash: false }],
  escapeStrings: false,
  dollarQuotes: false,
  identifiers: ['"'],
  dashCommentNeedsSpace: false,
  hashComments: false,
  nestedBlockComments: false,
  executableComments: false,
  placeholders: { question: true, dollarNumber: false, named: [] },
};

const query = (text: string, tags: NativeQuery["tags"]): NativeQuery => ({
  type: "native",
  version: 1,
  language: "sql",
  datasourceId: DATASOURCE,
  text,
  tags,
});
const value = { kind: "value", type: "text" } as const;
const filter = (id: string, usual?: string) => ({
  id,
  name: id.toUpperCase(),
  slug: id,
  type: "text" as const,
  ...(usual === undefined ? {} : { default: usual }),
});

it("needs what is marked so and what is used outside every optional part", () => {
  const written = query("SELECT {{shown_as}} [[WHERE a = {{a}} AND b = {{b}}]]", [
    { name: "shown_as", ...value },
    { name: "a", ...value },
    { name: "b", ...value, displayName: "Area", required: true, default: "North" },
  ]);
  expect(neededVariables(written, SYNTAX)).toEqual([
    { name: "shown_as", label: "Shown as", hasDefault: false },
    { name: "b", label: "Area", hasDefault: true },
  ]);
});

describe("a need of a card's", () => {
  const needing = (usual?: string) =>
    query("SELECT {{x}}", [{ name: "x", ...value, ...(usual ? { default: usual } : {}) }]);
  const rows: [
    what: string,
    query: NativeQuery,
    filters: ReturnType<typeof filter>[],
    values: ParameterValues,
    asks: string | null | undefined,
  ][] = [
    ["no filter and no default", needing(), [], {}, null],
    ["its default alone", needing("a"), [], {}, undefined],
    ["a filter left alone", needing(), [filter("p")], {}, "p"],
    ["a filter left alone, and its default", needing("a"), [filter("p")], {}, undefined],
    [
      "a filter cleared, which its default does not stand for",
      needing("a"),
      [filter("p")],
      { p: null },
      "p",
    ],
    ["a filter's own default", needing(), [filter("p", "b")], {}, undefined],
    ["a filter's value of blanks", needing("a"), [filter("p")], { p: " " }, "p"],
    [
      "two filters, the one after given",
      needing(),
      [filter("p"), filter("q")],
      { q: "b" },
      undefined,
    ],
    [
      "two filters, the one after cleared",
      needing(),
      [filter("p"), filter("q")],
      { p: "b", q: null },
      "q",
    ],
  ];
  it.each(rows)("with %s", (_, written, filters, values, asks) => {
    const wiring = filters.map(({ id }) => ({
      parameterId: id,
      target: { type: "tag" as const, name: "x" },
    }));
    const unmet = unmetNeed(
      filteredNeeds(neededVariables(written, SYNTAX), wiring, filters),
      values,
    );
    expect(unmet === null ? undefined : (unmet.filter?.id ?? null)).toBe(asks);
    // As a run binds them: nothing is said to be missing that it would have.
    const { tagValues } = applyParameters(
      written,
      wiring.map(({ target }, i) => ({ parameter: filters[i] ?? filter("p"), target })),
      values,
    );
    const bound = Object.hasOwn(tagValues, "x") ? tagValues.x : written.tags[0]?.default;
    expect(unmet === null).toBe(typeof bound === "string" && bound.trim() !== "");
  });
});
