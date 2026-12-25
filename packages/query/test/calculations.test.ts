import { call, col, custom, type Expr, lit, metadataFrom, type Stage } from "@novi/core";
import { describe, expect, it } from "vitest";
import { type Calculation, calculationWords, outputFields, resolve } from "../src/index.ts";
import { column, DATASOURCE, QUESTION } from "./fixtures.ts";

const table = (name: string) => ({
  schema: "public",
  name,
  displayName: name,
  columns: [
    column("units", "integer", { displayName: "Units" }),
    column("city", "string", { displayName: "City" }),
  ],
});
const metadata = metadataFrom([table("boxes"), table("crates")]);

/** What the outputs of a question on `from` calculate. */
function calculations(stages: Stage[], from = "boxes"): Calculation[] {
  const resolved = resolve(
    {
      type: "structured",
      version: 1,
      datasourceId: DATASOURCE,
      source: { type: "table", schema: "public", table: from },
      stages,
    },
    metadata,
  );
  expect(resolved.diagnostics).toEqual([]);
  return outputFields(resolved).flatMap((output) => output.calculation ?? []);
}
/** The words of each question's calculations, for one list that holds them all. */
function words(questions: Calculation[][], limit = 200) {
  const list = questions.flat();
  const told = calculationWords(list, limit);
  return list.map((each) => told.get(each));
}
const sum = (expr: Expr, name = "total"): Stage => ({
  aggregations: [{ name, expr: call("sum", [expr]) }],
});
const adjusted = (by: number): Stage => ({
  custom: [{ name: "adjusted", expr: call("+", [col("units"), lit(by)]) }],
  ...sum(custom("adjusted")),
});

describe("the words of calculations listed together", () => {
  it("spell out a custom column only where two of its name are defined differently", () => {
    const [one, two, plain] = [
      calculations([adjusted(1)]),
      calculations([adjusted(2)]),
      calculations([sum(col("units"))]),
    ];
    expect(words([one, plain])).toEqual(["Sum of Adjusted", "Sum of Units"]);
    expect(words([one, calculations([adjusted(1)])])).toEqual([
      "Sum of Adjusted",
      "Sum of Adjusted",
    ]);
    expect(words([one, two, plain])).toEqual([
      "Sum of Adjusted (Units + 1)",
      "Sum of Adjusted (Units + 2)",
      "Sum of Units",
    ]);
  });

  it("spell out what an earlier step and a saved question calculated", () => {
    const largest: Stage = { aggregations: [{ name: "top", expr: call("max", [col("total")]) }] };
    expect(
      words([calculations([adjusted(1), largest]), calculations([adjusted(2), largest])]),
    ).toEqual(["Maximum of Sum of Adjusted (Units + 1)", "Maximum of Sum of Adjusted (Units + 2)"]);
    const over = (by: number) => {
      const saved = resolve(
        {
          type: "structured",
          version: 1,
          datasourceId: DATASOURCE,
          source: { type: "table", schema: "public", table: "boxes" },
          stages: [
            { custom: adjusted(by).custom ?? [], fields: [custom("adjusted"), col("city")] },
          ],
        },
        metadata,
      );
      const columns = saved.stages[0]?.outputs.map((output) => output.column) ?? [];
      const resolved = resolve(
        {
          type: "structured",
          version: 1,
          datasourceId: DATASOURCE,
          source: { type: "question", questionId: QUESTION },
          stages: [sum(col("adjusted"))],
        },
        metadataFrom([], { [QUESTION]: { name: "Boxes", columns } }),
      );
      expect(resolved.diagnostics).toEqual([]);
      return outputFields(resolved, () => saved).flatMap((output) => output.calculation ?? []);
    };
    expect(words([over(1), over(2)])).toEqual([
      "Sum of Adjusted (Units + 1)",
      "Sum of Adjusted (Units + 2)",
    ]);
  });

  it("show the part that differs, however far into a long calculation it stands", () => {
    const towns = Array.from({ length: 60 }, (_, i) => lit(`Town ${i}`));
    const among = (last: string) =>
      calculations([
        sum(call("case", [call("in", [col("city"), ...towns, lit(last)]), col("units"), lit(0)])),
      ]);
    const alone = words([among("York")]);
    expect(alone[0]).toMatch(/^Sum of Units if City in \("Town 0", .*…$/);
    expect(alone[0]).toHaveLength(201);
    const told = words([among("York"), among("Bath"), among("Bat")]);
    expect(told).toEqual([
      expect.stringMatching(/^Sum of Units if City in \("Town 0".*….*"York"\), else 0$/),
      expect.stringMatching(/^Sum of Units if City in \("Town 0".*….*"Bath"\), else 0$/),
      expect.stringMatching(/^Sum of Units if City in \("Town 0".*….*"Bat"\), else 0$/),
    ]);
    for (const text of told) expect(text?.length).toBeLessThanOrEqual(202);
  });

  it("say each definition once, however often it is used", () => {
    const doubled = (by: number): Stage => ({
      custom: [
        { name: "a0", expr: call("+", [col("units"), lit(by)]) },
        ...Array.from({ length: 40 }, (_, i) => ({
          name: `a${i + 1}`,
          expr: call("+", [custom(`a${i}`), custom(`a${i}`)]),
        })),
      ],
      ...sum(custom("a40")),
    });
    const [one, two] = [calculations([doubled(1)]), calculations([doubled(2)])];
    expect(one[0]?.spelled().length).toBeLessThan(1_000);
    expect(one[0]?.definition().length).toBeLessThan(5_000);
    const told = words([one, two]);
    expect(told[0]).toContain("(Units + 1)");
    expect(told[1]).toContain("(Units + 2)");
  });

  it("are numbered where the same words read other fields", () => {
    const [boxes, crates] = [
      calculations([sum(col("units"))]),
      calculations([sum(col("units"))], "crates"),
    ];
    expect(boxes[0]?.definition()).not.toBe(crates[0]?.definition());
    expect(words([boxes, crates, boxes])).toEqual([
      "Sum of Units, 1st",
      "Sum of Units, 2nd",
      "Sum of Units, 1st",
    ]);
  });
});

it("compares calculations by what they compute, whatever their parts are called", () => {
  const definition = (...stages: Stage[]) => calculations(stages)[0]?.definition();
  const one = definition(adjusted(1));
  const raised: Stage = {
    custom: [{ name: "raised", expr: call("+", [col("units"), lit(1)]) }],
    ...sum(custom("raised"), "all"),
  };
  expect(definition(raised)).toBe(one);
  expect(definition(sum(call("+", [col("units"), lit(1)])))).toBe(one);
  expect(definition({ fields: [col("units")] }, adjusted(1))).toBe(one);
  // Which rows go in is not part of it.
  expect(definition({ ...adjusted(1), filters: [call("=", [col("city"), lit("York")])] })).toBe(
    one,
  );
  expect(definition(adjusted(2))).not.toBe(one);
});
