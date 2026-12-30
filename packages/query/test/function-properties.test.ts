import type { Stage, StructuredQuery, TextDeparture } from "@novi/core";
import { call, col, lit, metadataFrom } from "@novi/core";
import { describe, expect, it } from "vitest";
import {
  BUILTIN_FUNCTIONS,
  createFunctionRegistry,
  define,
  describe as describeQuery,
  drills,
  type FunctionDef,
  featuredFirst,
  measuresFor,
  operatorsFor,
  type PlanOptions,
  parseFormula,
  plan,
  resolve,
  sentence,
  sentenceText,
} from "../src/index.ts";
import { column, DATASOURCE, metadata, orders, ordersQuery } from "./fixtures.ts";

/**
 * What shared code knows about a function it reads from the function's own
 * definition, so one added to a registry is treated as Novi's own are where
 * it says the same of itself, and safely where it says nothing.
 */

const number = { name: "value", type: "number" } as const;
const condition = { name: "condition", type: "boolean" } as const;

/** An aggregate of one number that says nothing more about itself. */
const aggregate = (name: string, says: Partial<FunctionDef> = {}): FunctionDef =>
  define({
    name,
    kind: "aggregate",
    category: "aggregate",
    displayName: name,
    params: [number],
    returns: "float",
    missing: "no-values",
    ...says,
  });

const registryWith = (...added: FunctionDef[]) =>
  createFunctionRegistry([...BUILTIN_FUNCTIONS, ...added]);

const describedWith = (stage: Stage, ...added: FunctionDef[]) =>
  describeQuery(ordersQuery(stage), metadata, { functions: registryWith(...added) });

describe("what a function declares of itself", () => {
  it("places a summary in the builder's list", () => {
    const functions = registryWith(
      aggregate("last-one"),
      aggregate("early", { listedAt: 1.5 }),
      aggregate("visits", { ofRows: "Visits", params: [] }),
    );
    const names = measuresFor("float", { functions }).map((choice) => choice.fn);
    expect(names.slice(0, 5)).toEqual(["count", "visits", "sum", "early", "avg"]);
    expect(names.at(-1)).toBe("last-one");
    expect(measuresFor("float", { functions })[1]).toEqual({
      fn: "visits",
      displayName: "Visits",
      needsColumn: false,
      counts: true,
    });
  });

  it("places a filter's operator among those listed first for a type", () => {
    const operator = (name: string, listedAt?: { number: number }): FunctionDef =>
      define({
        name,
        category: "comparison",
        displayName: name,
        params: [number, { name: "other", type: "number" }],
        returns: "boolean",
        operator: { families: ["number"], label: name, values: "one", listedAt },
      });
    const listed = (...added: FunctionDef[]) =>
      featuredFirst(operatorsFor("float", { functions: registryWith(...added) })).map(
        (choice) => choice.fn,
      );
    const own = listed();
    expect(own.slice(0, 4)).toEqual(["between", ">=", "<=", "="]);
    expect(listed(operator("about"))).toEqual([...own, "about"]);
    expect(listed(operator("about", { number: 1.5 }))).toEqual([
      "between",
      "about",
      ...own.slice(1),
    ]);
  });

  it("says whether totals may be drawn, and whether a summary keeps its column's meaning", () => {
    const stage: Stage = { aggregations: [{ name: "v", expr: call("added", [col("total")]) }] };
    const [plain] = describedWith(stage, aggregate("added"));
    expect(plain?.name).toBe("v");
    expect(plain?.semanticType).toBeUndefined();
    expect(plain?.additive).not.toBe(true);
    const [said] = describedWith(stage, aggregate("added", { additive: true, keepsMeaning: true }));
    expect(said).toMatchObject({ semanticType: "currency", additive: true });
  });

  it("says a scalar of measures that add up adds up too", () => {
    const twice = (says: Partial<FunctionDef>): FunctionDef =>
      define({
        name: "twice",
        category: "math",
        displayName: "Twice",
        params: [number],
        returns: "decimal",
        ...says,
      });
    const stage: Stage = {
      aggregations: [{ name: "v", expr: call("twice", [call("sum", [col("total")])]) }],
    };
    expect(describedWith(stage, twice({}))[0]?.additive).not.toBe(true);
    expect(describedWith(stage, twice({ additive: true }))[0]?.additive).toBe(true);
  });

  it("names the rows behind its value by its condition", () => {
    const stage: Stage = {
      breakouts: [{ name: "status", expr: col("status") }],
      aggregations: [
        { name: "v", expr: call("rate", [col("quantity"), call(">", [col("total"), lit(10)])]) },
      ],
    };
    const rows = (says: Partial<FunctionDef>): StructuredQuery | undefined => {
      const functions = registryWith(aggregate("rate", { params: [number, condition], ...says }));
      const query = ordersQuery(stage);
      const clicked = [
        { column: "status", value: "paid" },
        { column: "v", value: 1 },
      ];
      const found = drills(query, clicked, metadata, { functions });
      return found.find((drill) => drill.kind === "underlying")?.query;
    };
    const group = call("=", [col("status"), lit("paid")]);
    expect(rows({ rowsWhere: 1 })?.stages[0]?.filters).toEqual([
      group,
      call(">", [col("total"), lit(10)]),
    ]);
    expect(rows({})?.stages[0]?.filters).toEqual([group]);
  });

  it("brackets one sign inside another", () => {
    const sign = (infix: boolean): FunctionDef =>
      define({
        name: "with",
        category: "math",
        displayName: "With",
        params: [number, { name: "other", type: "number" }],
        returns: "decimal",
        infix,
        format: ([a, b]) => `${a} with ${b}`,
      });
    const value = call("with", [call("+", [col("total"), lit(1)]), col("quantity")]);
    const words = (infix: boolean) => {
      const functions = registryWith(sign(infix));
      const query = ordersQuery({ filters: [call(">", [value, lit(1)])] });
      return sentenceText(sentence(query, metadata, { functions }));
    };
    expect(words(true)).toContain("(Total + 1) with Quantity");
    expect(words(false)).toContain("Total + 1 with Quantity");
  });

  it("says what of its answer an engine may give in place of another", () => {
    const elsewhere = "0193a000-0000-7000-8000-000000000002";
    const about = (says: Partial<FunctionDef>): FunctionDef =>
      define({
        name: "about",
        category: "text",
        displayName: "About",
        params: [{ name: "text", type: "string" }],
        returns: "boolean",
        missing: "never",
        ...says,
      });
    /** Whether the filter runs where the orders are, though they are combined with another source's rows. */
    const moves = (fn: FunctionDef, departs: readonly TextDeparture[]) => {
      const functions = registryWith(fn);
      const root = ordersQuery({
        joins: [
          {
            alias: "c",
            strategy: "left",
            source: { type: "table", datasourceId: elsewhere, schema: null, table: "cities" },
            on: call("=", [col("user_id"), col("id", { join: "c" })]),
          },
        ],
        filters: [call("about", [col("status")])],
        fields: [col("total")],
      });
      const cities = {
        schema: null,
        name: "cities",
        displayName: "Cities",
        columns: [column("id", "integer", { primaryKey: true })],
      };
      const provider = metadataFrom(
        [orders],
        {},
        { [elsewhere]: { name: "Other", tables: [cities] } },
      );
      const resolved = resolve(root, provider, { functions });
      const options: PlanOptions = {
        departures: () => new Set(departs),
        combining: new Set<TextDeparture>(),
      };
      const planned = plan(
        { datasourceId: DATASOURCE, root: resolved, questions: new Map() },
        options,
      );
      if (planned.kind !== "combined") throw new Error("expected a combined plan");
      return planned.inputs[0]?.query.stages[0]?.filters?.length === 1;
    };
    // One that does not say may depend on any of the rules an engine breaks.
    expect(moves(about({}), [])).toBe(true);
    expect(moves(about({}), ["text-order"])).toBe(false);
    expect(moves(about({ textRules: () => ["case"] }), ["text-order"])).toBe(true);
    expect(moves(about({ textRules: () => ["case"] }), ["case"])).toBe(false);
  });
});

/** Every built-in says what shared code would otherwise have to assume the worst of. */
describe("Novi's own functions", () => {
  const silent = (applies: (def: FunctionDef) => boolean, says: (def: FunctionDef) => unknown) =>
    BUILTIN_FUNCTIONS.filter((def) => applies(def) && says(def) === undefined).map(
      (def) => def.name,
    );

  it("say what they do with a double that is not finite", () => {
    const mayGiveDouble = (def: FunctionDef) =>
      def.expand === undefined &&
      def.category !== "time" &&
      (typeof def.returns === "function" || def.returns === "float" || def.returns === "same");
    expect(silent(mayGiveDouble, (def) => def.nonFinite)).toEqual([]);
  });

  it("say whether a repeated row changes them, when they are aggregates", () => {
    expect(
      silent(
        (def) => def.kind === "aggregate",
        (def) => def.changedByRepeats,
      ),
    ).toEqual([]);
  });

  it("say which rules for text they depend on, when a filter may give them text", () => {
    const readsText = (def: FunctionDef) => {
      const first = def.params[0]?.type;
      const other = first === "number" || first === "temporal" || first === "boolean";
      return def.kind === "scalar" && first !== undefined && !other;
    };
    expect(silent(readsText, (def) => def.textRules)).toEqual([]);
  });
});

describe("the name formulas call a function by", () => {
  /** A scalar of two numbers. */
  const fee = (name: string, displayName = "With fee"): FunctionDef =>
    define({
      name,
      category: "math",
      displayName,
      params: [number, { name: "fee", type: "number" }],
      returns: "float",
    });

  it("is one function's: a sign's word is not another's to take", () => {
    expect(() => registryWith(fee("add"))).toThrow(
      "The function “add” (With fee) cannot be added: formulas call it add(…), and “+” (Add) by that name already. Give it another.",
    );
    // Under a name of its own it is called, and the sign's word is still the sign's.
    const functions = registryWith(fee("add-fee"));
    expect(parseFormula("addFee(200, 10)", [], functions).expr).toEqual(
      call("add-fee", [lit(200), lit(10)]),
    );
    expect(parseFormula("add(200, 10)", [], functions).expr).toEqual(
      call("+", [lit(200), lit(10)]),
    );
  });

  it.each<[how: string, taken: [name: string, displayName?: string], other: string]>([
    ["in another case", ["Sum"], "“sum” (Sum)"],
    ["with other hyphens", ["count-Distinct"], "“count-distinct”"],
    ["of a word operator", ["AND"], "“and” (And)"],
    ["by the display name of a sign", ["%", "Subtract"], "“-” (Subtract)"],
  ])("is refused where it is another's %s", (_how, [name, displayName], other) => {
    expect(() => registryWith(fee(name, displayName))).toThrow(other);
  });

  it("is refused where formulas read the word as something else, or have none for it", () => {
    for (const word of ["date", "Number", "null", "attribute"]) {
      expect(() => registryWith(fee(word))).toThrow(
        `“${word.toLowerCase()}” has a meaning of its own in formulas.`,
      );
    }
    expect(() => registryWith(fee("%", "%"))).toThrow("formulas have no name for it");
  });

  it("is not taken by the very same function given again", () => {
    const one = fee("add-fee");
    expect(registryWith(one, one).get("add-fee")).toBe(one);
  });
});
