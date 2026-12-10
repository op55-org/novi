import { describe, expect, it } from "vitest";
import { engineLanguageSchema, newId, querySchema } from "../src/index.ts";

const saved = {
  type: "native",
  version: 1,
  datasourceId: newId(),
  text: "SELECT 1",
  tags: [],
};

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
