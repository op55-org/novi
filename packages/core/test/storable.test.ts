import { describe, expect, it } from "vitest";
import { z } from "zod";
import {
  addressProblem,
  authRoutes,
  call,
  col,
  decodeAddress,
  type Expr,
  isStorable,
  lit,
  MAX_EXPR_DEPTH,
  meRoutes,
  newId,
  type ParameterValues,
  questionRoutes,
  quotable,
  runRoutes,
  type StructuredQuery,
  textProblems,
  textUse,
} from "../src/index.ts";

const NUL = "Kept words\0";
const HIGH = "Kept words\ud83d";
const LOW = "\ude00Kept words";

/** Where the problems are, as a refusal names them. */
const places = (value: unknown, schema?: z.ZodType) =>
  textProblems(value, schema).map((problem) => problem.path.join("."));

describe("text the application database can hold", () => {
  it("is all text but U+0000 and half a surrogate pair", () => {
    for (const text of [
      "",
      " \t\r\n ",
      "\u0001\u001f\u007f\u0085  ",
      "﻿a�￾￿﷐",
      "😀 👩‍👩‍👧‍👦 \u{10ffff}",
      "é ก็ ‏שלום‫ ⁦x⁩",
      "ž😀x\n".repeat(2_000),
    ])
      expect(isStorable(text), JSON.stringify(text.slice(0, 20))).toBe(true);
    for (const text of ["\0", NUL, HIGH, LOW, "\ud83d😀", "\ude00\ud83d", "a\udfffb"])
      expect(isStorable(text), JSON.stringify(text)).toBe(false);
  });

  it("is told from the rest by every character alone and beside another", () => {
    const wrong: number[] = [];
    for (let code = 0; code <= 0xffff; code++) {
      const held = code !== 0 && (code < 0xd800 || code > 0xdfff);
      if (isStorable(`a${String.fromCharCode(code)}b`) !== held) wrong.push(code);
    }
    expect(wrong).toEqual([]);
  });

  it("is what others' words are quoted as, changed only where they could not be kept", () => {
    expect(quotable("near \0 and \ud83d and \ude00, not 😀 or ﻿")).toBe(
      "near � and � and �, not 😀 or ﻿",
    );
    expect(isStorable(quotable(NUL + HIGH + LOW))).toBe(true);
  });
});

describe("the text of a request that cannot be saved", () => {
  it("is named by its path, in the order it comes, and never repeated", () => {
    const value = {
      name: "Fine",
      description: NUL,
      cards: [{ text: "Fine" }, { text: HIGH, settings: { any: [LOW, 1, null, true] } }],
      last: "\0",
    };
    const problems = textProblems(value);
    expect(problems).toEqual([
      {
        path: ["description"],
        message:
          "This holds a character that cannot be saved: the hidden character U+0000. Remove it, or type the text again.",
      },
      {
        path: ["cards", 1, "text"],
        message:
          "This holds a character that cannot be saved: half of an emoji or of another character. Remove it, or type the text again.",
      },
      { path: ["cards", 1, "settings", "any", 0], message: problems[1]?.message },
      { path: ["last"], message: problems[0]?.message },
    ]);
    expect(JSON.stringify(problems)).not.toContain("Kept words");
  });

  it("may be a name inside what is sent, told by the object that holds it", () => {
    const value = { settings: { [NUL]: { inside: NUL }, fine: HIGH } };
    expect(places(value)).toEqual(["settings", "settings.fine"]);
    expect(JSON.stringify(textProblems(value))).not.toContain("Kept words");
    expect(places({ [HIGH]: 1 })).toEqual([""]);
  });

  it("may be the whole of what is sent, and is nothing in anything else", () => {
    expect(places(NUL)).toEqual([""]);
    for (const value of [undefined, null, 0, true, "", "😀", [], {}, { a: [{ b: "c" }] }])
      expect(textProblems(value)).toEqual([]);
  });

  it("is listed up to a bound, and found at any depth and in any number", () => {
    expect(textProblems(Array.from({ length: 1_000 }, () => NUL))).toHaveLength(20);
    // One that nests without end is named by what holds it, so no path grows with what is sent.
    let deep: unknown = NUL;
    for (let depth = 0; depth < 100_000; depth++) deep = [deep];
    const [problem] = textProblems(deep);
    expect(problem?.path).toEqual(Array.from({ length: 512 }, () => 0));
    const wide = Array.from({ length: 100_000 }, (_, at) => ({ at: at === 99_999 ? NUL : "" }));
    expect(places(wide)).toEqual(["99999.at"]);
  });
});

describe("an address", () => {
  it("is read as text, or not at all", () => {
    for (const [written, text] of [
      ["", ""],
      ["plain", "plain"],
      ["caf%C3%A9 %f0%9f%98%80", "café 😀"],
      ["100%25", "100%"],
      ["%25ED%25A0%2580", "%ED%A0%80"],
      ["%2500", "%00"],
      ["a%00b", "a\0b"],
      // A percent sign that begins no escape is itself.
      ["100%", "100%"],
      ["%zz%4", "%zz%4"],
    ] as const)
      expect(decodeAddress(written), written).toBe(text);
    for (const written of [
      "x%ED%A0%80",
      "%ED%BE%80",
      "%ff",
      "caf%E9",
      "%F0%9F%98",
      "%C0%80",
      "%80%C3%A9",
      "%F4%90%80%80",
    ])
      expect(decodeAddress(written), written).toBeNull();
  });

  it("is told by the place that is not text, never by what it holds", () => {
    const route = "/api/v1/dashboards/:id/parameters/:parameterId/values";
    const at = (pathname: string, search = "") => addressProblem(pathname, search, route)?.path;
    expect(at("/api/v1/dashboards/a/parameters/b/values", "?q=1&r=%F0%9F%98%80")).toBeUndefined();
    expect(at("/api/v1/dashboards/%ff/parameters/%ff/values")).toEqual(["params", "id"]);
    expect(at("/api/v1/dashboards/a/parameters/x%ED%A0%80/values")).toEqual([
      "params",
      "parameterId",
    ]);
    expect(at("/api/v1/%ff/a/parameters/b/values")).toEqual(["path"]);
    expect(at("/api/v1/dashboards/a/parameters/b/values", "?q=1&s%20t=%ff")).toEqual([
      "query",
      "s t",
    ]);
    for (const search of ["?%ff=1", "?a%00=%ff", "?=%ff", "?%ff"])
      expect(at("/api/v1/dashboards/a/parameters/b/values", search), search).toEqual(["query"]);
  });
});

describe("what a schema says becomes of its text", () => {
  const compared = textUse("source", z.string());
  const saved = z.object({ value: compared.optional(), name: z.string() });

  it("lets U+0000 go to a data source only from a request nothing of which is saved", () => {
    const sent = { value: NUL, name: NUL };
    expect(places(sent, saved)).toEqual(["value", "name"]);
    expect(
      places(sent, textUse("unsaved", z.object({ value: compared, name: z.string() }))),
    ).toEqual(["name"]);
    // Half a character could only be sent as another, whatever becomes of it.
    const run = textUse("unsaved", z.object({ value: compared }));
    expect(places({ value: HIGH }, run)).toEqual(["value"]);
  });

  it("is read through every kind of schema on the way to the text", () => {
    const tree: z.ZodType = z.lazy(() =>
      z.strictObject({ value: compared.nullable().optional(), children: z.array(tree).optional() }),
    );
    const run = textUse(
      "unsaved",
      z.object({
        tree: tree.refine(() => true),
        byName: z.record(z.string(), z.union([z.number(), z.array(compared.max(10))])).default({}),
        piped: z.preprocess((value) => value, compared).readonly(),
      }),
    );
    const sent = {
      tree: { value: NUL, children: [{ children: [{ value: NUL }] }] },
      byName: { one: [NUL] },
      piped: NUL,
    };
    expect(places(sent, run)).toEqual([]);
    expect(places({ ...sent, other: NUL, byName: { [NUL]: [NUL] } }, run)).toEqual([
      "byName",
      "other",
    ]);
  });

  it("does not take a place a schema does not have for one it does", () => {
    const run = textUse("unsaved", z.object({ value: compared, list: z.array(compared) }));
    expect(places({ constructor: NUL, list: { 0: NUL, length: NUL } }, run)).toEqual([
      "constructor",
      "list.0",
      "list.length",
    ]);
  });
});

describe("the contracts", () => {
  const filtered = (filter: Expr, table = "orders"): StructuredQuery => ({
    type: "structured",
    version: 1,
    datasourceId: newId(),
    source: { type: "table", schema: "public", table },
    stages: [{ filters: [filter] }],
  });
  const query = (value: string, table?: string) =>
    filtered(call("=", [col("region"), lit(value)]), table);
  const VALUE = "query.stages.0.filters.0.args.1.value";

  it("send a run's values and its SQL on, and hold its names to the rule", () => {
    const { body } = runRoutes.adHoc;
    const parameters: ParameterValues = { region: NUL, days: [NUL] };
    expect(places({ query: query(NUL), parameters }, body)).toEqual([]);
    expect(places({ query: query("EMEA", NUL) }, body)).toEqual(["query.source.table"]);
    expect(places({ query: query(HIGH) }, body)).toEqual([VALUE]);
    const native = { type: "native", version: 1, datasourceId: newId(), text: NUL };
    expect(places({ query: native }, body)).toEqual([]);
    expect(places({ query: { ...native, language: NUL } }, body)).toEqual(["query.language"]);
  });

  it("are read as deep as an expression may nest, and past that nothing is let through", () => {
    const nested = (depth: number) => {
      let expr: Expr = lit(NUL);
      for (let at = 1; at < depth; at++) expr = call("not", [expr]);
      return { query: filtered(expr) };
    };
    const { body } = runRoutes.adHoc;
    expect(places(nested(MAX_EXPR_DEPTH), body)).toEqual([]);
    expect(body?.safeParse(nested(MAX_EXPR_DEPTH)).success).toBe(true);
    expect(textProblems(nested(50_000), body)).toHaveLength(1);
  });

  it("hold the same query, saved, to the rule whole", () => {
    const { body } = questionRoutes.create;
    expect(places({ name: "Mine", query: query(NUL) }, body)).toEqual([VALUE]);
    const native = { type: "native", version: 1, datasourceId: newId(), text: NUL };
    expect(places({ name: "Mine", query: native }, body)).toEqual(["query.text"]);
  });

  it("let a password that is checked be told as wrong, and not one that is chosen", () => {
    const password = `${NUL}${HIGH}`;
    expect(places({ email: "a@example.com", password }, authRoutes.signIn.body)).toEqual([]);
    expect(places({ email: NUL, password }, authRoutes.signIn.body)).toEqual(["email"]);
    const change = { currentPassword: password, newPassword: password };
    expect(places(change, meRoutes.changePassword.body)).toEqual(["newPassword"]);
  });
});
