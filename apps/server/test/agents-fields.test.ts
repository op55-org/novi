import { holds } from "@novi/core";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { builtinTools } from "../src/agents/builtin.ts";
import { innerOf, markOf, withhold } from "../src/agents/disclosure.ts";

/**
 * Every field of every tool's answer that can hold text says what it holds
 * (`holds` in `@novi/core`), so the one rule of what names and structure
 * alone leave out (`agents/disclosure.ts`) decides it: a field nobody
 * marked fails here, before a tool could give it out. A field that holds
 * what a person wrote beyond names can be left out: it is nullable.
 */

/** Paths of fields that can hold text and say nothing of what they hold. */
function unmarked(schema: z.ZodType, path: string, found: string[], depth = 0): void {
  if (depth > 40) return;
  if (markOf(schema) !== undefined) return;
  const inner = innerOf(schema);
  if (inner) {
    unmarked(inner, path, found, depth + 1);
    return;
  }
  const def = schema._zod.def as {
    type: string;
    shape?: Record<string, z.ZodType>;
    element?: z.ZodType;
    options?: readonly z.ZodType[];
  };
  switch (def.type) {
    case "object":
      for (const [key, field] of Object.entries(def.shape ?? {})) {
        unmarked(field, path === "" ? key : `${path}.${key}`, found, depth + 1);
      }
      return;
    case "array":
      if (def.element) unmarked(def.element, `${path}[]`, found, depth + 1);
      return;
    case "union":
      for (const option of def.options ?? []) unmarked(option, path, found, depth + 1);
      return;
    case "string":
    case "unknown":
    case "any":
    case "record":
    case "map":
    case "lazy":
    case "custom":
      found.push(`${path} (${def.type})`);
      return;
    default:
      // Numbers, booleans, enums, literals, null: they hold no one's words.
      return;
  }
}

/** Paths of fields marked to hold content that cannot be left out. */
function contentNotNullable(schema: z.ZodType, path: string, found: string[], depth = 0): void {
  if (depth > 40) return;
  const mark = markOf(schema);
  if (mark === "content") {
    if (!schema.safeParse(null).success) found.push(path);
    return;
  }
  if (mark !== undefined) return;
  const inner = innerOf(schema);
  if (inner) {
    contentNotNullable(inner, path, found, depth + 1);
    return;
  }
  const def = schema._zod.def as {
    type: string;
    shape?: Record<string, z.ZodType>;
    element?: z.ZodType;
    options?: readonly z.ZodType[];
  };
  if (def.type === "object") {
    for (const [key, field] of Object.entries(def.shape ?? {})) {
      contentNotNullable(field, path === "" ? key : `${path}.${key}`, found, depth + 1);
    }
  } else if (def.type === "array" && def.element) {
    contentNotNullable(def.element, `${path}[]`, found, depth + 1);
  } else if (def.type === "union") {
    for (const option of def.options ?? []) contentNotNullable(option, path, found, depth + 1);
  }
}

describe("every tool's answer", () => {
  for (const tool of builtinTools()) {
    it(`${tool.name}: every field that can hold text says what it holds`, () => {
      const found: string[] = [];
      unmarked(tool.output, "", found);
      expect(found).toEqual([]);
      const stuck: string[] = [];
      contentNotNullable(tool.output, "", stuck);
      expect(stuck).toEqual([]);
    });
  }

  it("fails for a field nobody marked", () => {
    const found: string[] = [];
    unmarked(z.strictObject({ said: z.string(), kind: z.enum(["a"]) }), "", found);
    expect(found).toEqual(["said (string)"]);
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
