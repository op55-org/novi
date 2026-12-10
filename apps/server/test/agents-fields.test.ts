import { holds } from "@novi/core";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { builtinTools } from "../src/agents/builtin.ts";
import { unclassified, withhold } from "../src/agents/disclosure.ts";
import { createToolRegistry, defineTool } from "../src/agents/registry.ts";

/**
 * Every field of every tool's answer that can hold text says what it holds
 * (`holds` in `@novi/core`), so the one rule of what names and structure
 * alone leave out (`agents/disclosure.ts`) decides it. The registry
 * refuses a tool with a field nobody marked, or with content that cannot
 * be left out (is not nullable), before it could give either out.
 */

describe("every tool's answer", () => {
  for (const tool of builtinTools()) {
    it(`${tool.name}: every field that can hold text says what it holds`, () => {
      expect(unclassified(tool.output)).toEqual([]);
    });
  }

  it("is refused at registration with a field nobody marked, or content that cannot be left out", () => {
    expect(unclassified(z.strictObject({ said: z.string(), kind: z.enum(["a"]) }))).toEqual([
      "said: can hold text, and says nothing of what it holds (string)",
    ]);
    const tool = (output: z.ZodType) =>
      defineTool({
        name: "tells_more",
        title: "Tells more",
        description: "A tool whose answer says nothing of what a field holds.",
        scope: "content:read",
        discloses: "metadata",
        effects: { readOnly: true, idempotent: true },
        input: z.strictObject({}),
        output,
        handler: async () => ({}),
      });
    expect(() =>
      createToolRegistry([tool(z.strictObject({ data: z.strictObject({ said: z.string() }) }))]),
    ).toThrow(/data\.said: can hold text/);
    expect(() =>
      createToolRegistry([tool(z.strictObject({ said: holds("content", z.string()) }))]),
    ).toThrow(/said: holds content, but is not nullable/);
    expect(() =>
      createToolRegistry([tool(z.strictObject({ said: holds("name", z.string()) }))]),
    ).not.toThrow();
  });
});

describe("the one rule of names and structure alone", () => {
  const output = z.strictObject({
    name: holds("name", z.string()),
    words: holds("content", z.string().nullable()),
    queries: z.array(holds("query", z.unknown())),
    parts: z.array(
      z.discriminatedUnion("kind", [
        z.strictObject({ kind: z.literal("a"), text: holds("content", z.string().nullable()) }),
        z.strictObject({ kind: z.literal("b"), text: holds("name", z.string()) }),
      ]),
    ),
  });

  it("leaves out what a person wrote and SQL, and keeps names, structure, and built queries", () => {
    const shown = withhold(output, {
      name: "Board",
      words: "Written",
      queries: [{ type: "native", text: "SELECT 1" }, { type: "structured" }],
      parts: [
        { kind: "a", text: "Written too" },
        { kind: "b", text: "A heading" },
      ],
    });
    expect(shown.value).toEqual({
      name: "Board",
      words: null,
      queries: [null, { type: "structured" }],
      parts: [
        { kind: "a", text: null },
        { kind: "b", text: "A heading" },
      ],
    });
    expect(shown.paths).toEqual(["words", "queries[0]", "parts[0].text"]);
  });
});
