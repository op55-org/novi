import type { QueryColumn } from "@novi/core";
import { builtinVisualizations, createVisualizationRegistry } from "@novi/viz";
import { describe, expect, it } from "vitest";
import { likelyType } from "../../src/features/visualization/index.ts";

/**
 * What a card is expected to show before its answer arrives, from its
 * question's columns alone: the registry's automatic choice with no rows
 * to look at.
 */

const registry = createVisualizationRegistry(builtinVisualizations());

const column = (
  name: string,
  baseType: QueryColumn["baseType"],
  kind: QueryColumn["kind"],
  extra: Partial<QueryColumn> = {},
): QueryColumn => ({
  name,
  displayName: name,
  baseType,
  kind,
  role: kind === "aggregation" ? "measure" : "dimension",
  ...extra,
});

describe("the visualization a card will most likely be drawn as", () => {
  it("is nothing for a question with no columns", () => {
    expect(likelyType(registry, [])).toBeNull();
  });

  it("is a number for one summary, a chart for a grouped one, and rows for records", () => {
    const shape = (columns: QueryColumn[]) => {
      const type = likelyType(registry, columns);
      expect(type, columns.map((each) => each.name).join(", ")).not.toBeNull();
      const skeleton = registry.get(type ?? "")?.skeleton ?? "bars";
      return skeleton === "number" || skeleton === "rows" ? skeleton : "chart";
    };
    expect(shape([column("count", "integer", "aggregation")])).toBe("number");
    expect(
      shape([
        column("created_at", "datetime", "breakout", { unit: "month" }),
        column("count", "integer", "aggregation"),
      ]),
    ).toBe("chart");
    expect(
      shape([column("status", "string", "breakout"), column("count", "integer", "aggregation")]),
    ).toBe("chart");
    expect(shape([column("id", "integer", "raw"), column("status", "string", "raw")])).toBe("rows");
    // A query written by hand says no more of its columns than their types.
    const written = { reportedName: "written" };
    const count = column("count", "integer", "raw", { ...written, role: "measure" });
    expect(shape([count])).toBe("number");
    expect(shape([column("month", "date", "raw", written), count])).toBe("chart");
  });
});
