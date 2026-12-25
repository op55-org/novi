import { describe, expect, it } from "vitest";
import {
  dashboardDocumentSchema,
  draftQuestionInput,
  engineLanguageSchema,
  newId,
  querySchema,
  questionRoutes,
  type TemplateTag,
} from "../src/index.ts";

const saved = {
  type: "native",
  version: 1,
  datasourceId: newId(),
  text: "SELECT 1",
  tags: [],
};

describe("a variable's default in a save", () => {
  const number: TemplateTag = { name: "x", kind: "value", type: "number" };
  const field = { schema: null, table: "orders", column: "total" };

  /** Where each body that saves a question refuses this variable, and the words of the first. */
  const refused = (tag: TemplateTag) => {
    const query = { ...saved, text: "SELECT {{x}}", tags: [{ ...number, name: "y" }, tag] };
    const name = "Scaled";
    const visualization = { type: "auto", settings: {} };
    const own = { id: newId(), name, description: null, query, visualization };
    const bodies = [
      questionRoutes.create.body?.safeParse({ name, collectionId: newId(), query }),
      questionRoutes.update.body?.safeParse({ revision: 1, query }),
      dashboardDocumentSchema.safeParse({
        revision: 1,
        name,
        description: null,
        parameters: [],
        tabs: [],
        cards: [],
        questions: [own],
      }),
      draftQuestionInput.safeParse({ name, query }),
    ];
    const issues = bodies.map((parsed) => (parsed?.success ? null : parsed?.error.issues[0]));
    return { at: issues.map((issue) => issue?.path.join(".") ?? null), said: issues[0]?.message };
  };

  it.each<[string, TemplateTag]>([
    [
      "a number neither digits nor a double holds",
      { ...number, default: "1.23456789012345678901e-30" },
    ],
    ["a word for a number", { ...number, default: "abc" }],
    ["two numbers where one goes", { ...number, default: ["1", "2"] }],
    ["a word among several numbers", { ...number, multiple: true, default: ["1", "abc"] }],
    ["a day that does not exist", { ...number, type: "date", default: "2026-02-30" }],
    ["a maybe", { ...number, type: "boolean", default: "maybe" }],
    ["a word for a field's number", { ...number, kind: "field-filter", field, default: "abc" }],
  ])("refuses %s at its variable", (_, tag) => {
    expect(refused(tag)).toEqual({
      at: [
        "query.tags.1.default",
        "query.tags.1.default",
        "questions.0.query.tags.1.default",
        "query.tags.1.default",
      ],
      said: "X cannot use its default. Choose another value or clear it.",
    });
    // One saved before opens, to be mended.
    expect(querySchema.safeParse({ ...saved, tags: [tag] }).success).toBe(true);
  });

  it.each<[string, TemplateTag, string, string]>([
    [
      "numbers with a comparison of text",
      { ...number, kind: "field-filter", field, operator: "contains", default: 1 },
      "operator",
      "X cannot compare values this way. Choose another condition.",
    ],
    [
      "a period with less than",
      { ...number, type: "date-range", kind: "field-filter", field, operator: "less-than" },
      "operator",
      "X cannot compare values this way. Choose another condition.",
    ],
    [
      "a period as a plain value",
      { ...number, type: "date-range", default: ["2025-01-01~2025-01-31"] },
      "type",
      "X cannot take a range of dates as a value. Make it a field filter, or choose another type.",
    ],
  ])("refuses %s, whatever its default", (_, tag, place, said) => {
    const { default: _default, ...without } = tag;
    for (const each of [tag, without]) {
      expect(refused(each)).toEqual({
        at: [
          `query.tags.1.${place}`,
          `query.tags.1.${place}`,
          `questions.0.query.tags.1.${place}`,
          `query.tags.1.${place}`,
        ],
        said,
      });
    }
    expect(querySchema.safeParse({ ...saved, tags: [tag] }).success).toBe(true);
  });

  it.each<[string, TemplateTag]>([
    ["2⁻³⁸ in all its digits", { ...number, default: "3.63797880709171295166015625e-12" }],
    ["the same as a number", { ...number, default: 2 ** -38 }],
    ["several numbers", { ...number, multiple: true, default: ["1", 2, "3e4"] }],
    ["a number for text", { ...number, type: "text", default: 7 }],
    ["a date and time", { ...number, type: "date", default: "2026-03-08T10:30" }],
    ["none", { ...number, default: null }],
    ["a cleared one", { ...number, default: "" }],
    [
      "a period on a field",
      { ...number, type: "date-range", kind: "field-filter", field, default: "last-7-day" },
    ],
    [
      "a period by its other name",
      { ...number, type: "date-range", kind: "field-filter", field, operator: "equals" },
    ],
    ["a value, which compares nothing itself", { ...number, operator: "contains", default: 1 }],
  ])("takes %s", (_, tag) => {
    expect(refused(tag).at).toEqual([null, null, null, null]);
  });
});

describe("a native query's language", () => {
  it("is SQL where a query saved without one names none, and is written so from then on", () => {
    const parsed = querySchema.parse(saved);
    expect(parsed).toEqual({ ...saved, language: "sql" });
    // Read again as it is written: the same, naming it.
    expect(querySchema.parse(JSON.parse(JSON.stringify(parsed)))).toEqual(parsed);
  });

  it("is kept when named", () => {
    expect(querySchema.parse({ ...saved, language: "influxql" })).toEqual({
      ...saved,
      language: "influxql",
    });
  });

  it("is an id: lowercase letters, digits, and -, starting with a letter", () => {
    for (const language of ["", "InfluxQL", "1sql", "sql ", "a".repeat(33), "in_fluxql"]) {
      expect(querySchema.safeParse({ ...saved, language }).success, language).toBe(false);
    }
    for (const language of ["sql", "influxql", "flux-2", "a".repeat(32)]) {
      expect(querySchema.safeParse({ ...saved, language }).success, language).toBe(true);
    }
  });

  it("is listed by each engine with the name people see", () => {
    expect(engineLanguageSchema.parse({ id: "influxql", displayName: "InfluxQL" })).toEqual({
      id: "influxql",
      displayName: "InfluxQL",
    });
    expect(engineLanguageSchema.safeParse({ id: "SQL", displayName: "SQL" }).success).toBe(false);
    expect(engineLanguageSchema.safeParse({ id: "sql", displayName: "" }).success).toBe(false);
  });
});
