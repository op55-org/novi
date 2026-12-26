import {
  call,
  col,
  custom,
  type Expr,
  lit,
  metadataFrom,
  type Stage,
  type StructuredQuery,
} from "@novi/core";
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
    column("sent", "datetime", { displayName: "Sent" }),
  ],
});
const metadata = metadataFrom([table("boxes"), table("crates"), table("boxes\u200d")]);

type Options = NonNullable<StructuredQuery["options"]>;

/** What the outputs of a question on `from` calculate. */
function calculations(stages: Stage[], from = "boxes", options?: Options): Calculation[] {
  const resolved = resolve(
    {
      type: "structured",
      version: 1,
      datasourceId: DATASOURCE,
      source: { type: "table", schema: "public", table: from },
      stages,
      ...(options ? { options } : {}),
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
    const over = (by: number, city?: string) => {
      const saved = resolve(
        {
          type: "structured",
          version: 1,
          datasourceId: DATASOURCE,
          source: { type: "table", schema: "public", table: "boxes" },
          stages: [
            {
              custom: adjusted(by).custom ?? [],
              fields: [custom("adjusted"), col("city")],
              filters: city === undefined ? [] : [call("=", [col("city"), lit(city)])],
            },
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
    // Two saved questions of one name, told apart by the rows each of them keeps.
    expect(words([over(1, "York"), over(1, "Bath")])).toEqual([
      'Sum of Adjusted (Units + 1) from Boxes · City = "York"',
      'Sum of Adjusted (Units + 1) from Boxes · City = "Bath"',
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
    expect(one[0]?.fuller[0]?.().length).toBeLessThan(1_000);
    expect(one[0]?.definition().length).toBeLessThan(5_000);
    const told = words([one, two]);
    expect(told[0]).toContain("(Units + 1)");
    expect(told[1]).toContain("(Units + 2)");
  });

  it("say which rows a total is over only where another is over others", () => {
    const units = sum(col("units"));
    const among = (...cities: string[]): Stage => ({
      ...units,
      filters: [call("in", [col("city"), ...cities.map((city) => lit(city))])],
    });
    const [all, york] = [calculations([units]), calculations([among("York")])];
    const byCity = calculations([{ ...units, breakouts: [{ name: "city", expr: col("city") }] }]);
    expect(words([york])).toEqual(["Sum of Units"]);
    expect(words([york, calculations([among("York")])])).toEqual(["Sum of Units", "Sum of Units"]);
    expect(words([all, york, byCity])).toEqual([
      "Sum of Units from boxes",
      "Sum of Units from boxes where City is York",
      "Sum of Units from boxes by City",
    ]);
    expect(words([all, calculations([units], "crates")])).toEqual([
      "Sum of Units from boxes",
      "Sum of Units from crates",
    ]);
    // A sentence counts a long list. Its values are what tells two of one length apart.
    const north = calculations([among("York", "Leeds", "Hull", "Ripon", "Selby")]);
    const south = calculations([among("Bath", "Truro", "Wells", "Exeter", "Poole")]);
    expect(words([north, south])).toEqual([
      expect.stringMatching(/^Sum of Units from boxes where City is one of 5 values · .*"York"/),
      expect.stringMatching(/^Sum of Units from boxes where City is one of 5 values · .*"Bath"/),
    ]);
  });

  it("say the clock a question reads its days on where that is the only difference", () => {
    const daily: Stage = {
      ...sum(col("units")),
      breakouts: [{ name: "day", expr: call("time-bucket", [col("sent")], { unit: "day" }) }],
    };
    const told = words([
      calculations([daily], "boxes", { timeZone: "Europe/London" }),
      calculations([daily], "boxes", { timeZone: "Asia/Tokyo", weekStart: 1 }),
    ]);
    // The day itself, and the total of each.
    for (const text of told.slice(0, 2)) expect(text).toMatch(/ · days in Europe\/London$/);
    for (const text of told.slice(2))
      expect(text).toMatch(/ · days in Asia\/Tokyo · weeks from Monday$/);
    expect(told[1]).toMatch(/^Sum of Units from boxes by Sent/);
    expect(told).toHaveLength(4);
  });

  it("say the groups an earlier step made its totals in", () => {
    const largest: Stage = { aggregations: [{ name: "top", expr: call("max", [col("total")]) }] };
    const by = (name: string): Stage => ({
      ...sum(col("units")),
      breakouts: [{ name, expr: col(name) }],
    });
    expect(
      words([calculations([by("city"), largest]), calculations([by("units"), largest])]),
    ).toEqual([
      "Sum of Units from boxes by City, then Maximum of Sum of Units",
      "Sum of Units from boxes by Units, then Maximum of Sum of Units",
    ]);
  });

  it("say how a join matches where that is the only difference", () => {
    const beside = (name: string): Stage => ({
      joins: [
        {
          alias: "crate",
          source: { type: "table", schema: "public", table: "crates" },
          strategy: "left",
          on: call("=", [col(name), col(name, { join: "crate" })]),
        },
      ],
      ...sum(col("units", { join: "crate" })),
    });
    const told = words([calculations([beside("city")]), calculations([beside("units")])]);
    expect(told[0]).toMatch(/^Sum of (.*) → Units from boxes with \1 · City = \1 → City$/);
    expect(told[1]).toMatch(/^Sum of (.*) → Units from boxes with \1 · Units = \1 → Units$/);
  });

  it("are numbered where nothing they say shows a difference", () => {
    const [one, other] = [
      calculations([sum(col("units"))]),
      calculations([sum(col("units"))], "boxes\u200d"),
    ];
    expect(one[0]?.definition()).not.toBe(other[0]?.definition());
    expect(words([one, other, one])).toEqual([
      "Sum of Units from boxes, 1st",
      "Sum of Units from boxes\u200d, 2nd",
      "Sum of Units from boxes, 1st",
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
  expect(definition(adjusted(2))).not.toBe(one);
  // The rows a total is over are part of it, wherever they are chosen.
  const filters = [call("=", [col("city"), lit("York")])];
  const york = definition({ ...adjusted(1), filters });
  expect(york).not.toBe(one);
  expect(definition({ filters }, adjusted(1))).toBe(york);
  // A value worked out row by row is the same whichever rows are shown.
  const doubled: Stage = {
    custom: [{ name: "doubled", expr: call("*", [col("units"), lit(2)]) }],
    fields: [custom("doubled")],
  };
  expect(definition({ ...doubled, filters })).toBe(definition(doubled));
});
