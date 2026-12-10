import type { Expr, Json, StructuredQuery } from "@novi/core";
import { call, col, custom, lit } from "@novi/core";
import { describe, expect, it } from "vitest";
import {
  addCustomColumn,
  addJoin,
  builtinFunctions,
  type EditContext,
  type FormulaColumn,
  type FormulaTarget,
  formulaColumns,
  formulaCompletions,
  formulaName,
  formulaOf,
  parseFormula,
  printFormula,
  readFormula,
  sameExpr,
} from "../src/index.ts";
import { metadata, ordersQuery } from "./fixtures.ts";

const context: EditContext = { metadata };
const custom0: FormulaTarget = { stage: 0, clause: "custom" };
const summary: FormulaTarget = { stage: 0, clause: "aggregations" };

const columns = (query: StructuredQuery = ordersQuery(), target = custom0) =>
  formulaColumns(query, target, context);

/** Reads a formula over orders' columns. */
const read = (text: string, query: StructuredQuery = ordersQuery(), target = custom0) =>
  parseFormula(text, columns(query, target));

/** The text a problem points at. */
const at = (text: string, problem: { from: number; to: number }) =>
  text.slice(problem.from, problem.to);

describe("names", () => {
  it("names functions in camel case, and operators by their display names", () => {
    const names = Object.fromEntries(
      builtinFunctions()
        .list()
        .map((def) => [def.name, formulaName(def)]),
    );
    expect(names).toMatchObject({
      sum: "sum",
      "count-distinct": "countDistinct",
      "time-bucket": "timeBucket",
      "to-number": "toNumber",
      "+": "add",
      "<=": "atMost",
      "!=": "isNot",
    });
    // Every function has a name of its own.
    expect(new Set(Object.values(names).map((name) => name.toLowerCase())).size).toBe(
      Object.keys(names).length,
    );
  });

  it("names columns by their labels, through keys and joins too, and hidden ones as well", () => {
    const joined = addJoin(
      ordersQuery(),
      0,
      {
        source: { type: "table", schema: "public", table: "people" },
        strategy: "left",
        on: (alias) => call("=", [col("user_id"), col("id", { join: alias })]),
      },
      context,
    ).query;
    const names = columns(joined).map((column) => column.name);
    expect(names).toContain("Total");
    expect(names).toContain("People → Email");
    expect(names).toContain("Product → Category");
    // A column hidden from lists can still be named, but is not offered.
    const secret = columns(joined).find((column) => column.name === "Secret");
    expect(secret?.offered).toBe(false);
  });

  it("tells apart two columns with one label by their own names", () => {
    const withTotal = addCustomColumn(
      ordersQuery(),
      0,
      call("*", [col("total"), lit(2)]),
      "Total",
      context,
    ).query;
    const names = columns(withTotal, { stage: 0, clause: "aggregations" }).filter((column) =>
      column.name.startsWith("Total"),
    );
    expect(names.map((column) => column.name)).toEqual(["Total", "Total (total_2)"]);
    const text = formulaOf(withTotal, summary, call("sum", [custom("total_2")]), context);
    expect(text).toBe("sum([Total (total_2)])");
    expect(parseFormula(text, columns(withTotal, summary)).expr).toEqual(
      call("sum", [custom("total_2")]),
    );
  });
});

describe("reading", () => {
  it("reads arithmetic as people expect it to bind", () => {
    expect(read("[Total] - [Quantity] * 2 + 1").expr).toEqual(
      call("+", [call("-", [col("total"), call("*", [col("quantity"), lit(2)])]), lit(1)]),
    );
    expect(read("([Total] - [Quantity]) * 2").expr).toEqual(
      call("*", [call("-", [col("total"), col("quantity")]), lit(2)]),
    );
    expect(read("[Total] + [Quantity] + 1").expr).toEqual(
      call("+", [col("total"), col("quantity"), lit(1)]),
    );
    expect(read("-[Total] * -2").expr).toEqual(call("*", [call("-", [col("total")]), lit(-2)]));
  });

  it("reads conditions, comparisons, and constants", () => {
    expect(
      read('[Status] = "paid" and not [Total] < 10 or [Created at] >= date("2026-01-15")').expr,
    ).toEqual(
      call("or", [
        call("and", [
          call("=", [col("status"), lit("paid")]),
          call("not", [call("<", [col("total"), lit(10)])]),
        ]),
        call(">=", [col("created_at"), lit("2026-01-15", "date")]),
      ]),
    );
    expect(read("NULL").expr).toEqual(lit(null));
    expect(read("TRUE").expr).toEqual(lit(true));
    expect(read('"say \\"hi\\"\\n"').expr).toEqual(lit('say "hi"\n'));
  });

  it("reads functions in any case, with their options named last", () => {
    expect(read('TimeBucket([Created at], unit: "month")').expr).toEqual(
      call("time-bucket", [col("created_at")], { unit: "month" }),
    );
    expect(read("COUNTDISTINCT([Status])", ordersQuery(), summary).expr).toEqual(
      call("count-distinct", [col("status")]),
    );
    expect(read("count()", ordersQuery(), summary).expr).toEqual(call("count", []));
  });

  it("reads columns in any case, and -> for an arrow", () => {
    expect(read("[product -> category]").expr).toEqual(col("category", { via: ["product_id"] }));
    expect(read("[TOTAL]").expr).toEqual(col("total"));
  });

  it("keeps digits a double would change", () => {
    expect(read("9007199254740993").expr).toEqual(lit("9007199254740993", "number"));
    expect(read("-0.12345678901234567891").expr).toEqual(lit("-0.12345678901234567891", "number"));
    expect(read("1e3").expr).toEqual(lit(1000));
  });

  it("says where it cannot be read, in words", () => {
    const cases: [string, string, string][] = [
      ["[Totl] + 1", "[Totl]", "There is no column named “Totl” here."],
      ["[Total] +", "", "The formula ends where a value should follow."],
      ["([Total] + 1", "(", "A closing parenthesis is missing."],
      ["[Total] + 1)", ")", "This closing parenthesis has no opening one."],
      ["[Total", "[Total", "This column's name has no closing bracket."],
      ["1 < [Total] < 3", "<", "Compare two values at a time; join comparisons with and."],
      [
        "Total + 1",
        "Total",
        "There is no function named Total. Columns are written in brackets: [Total].",
      ],
      ["sum + 1", "sum", "sum is a function: write what it takes in parentheses after it."],
      ["round([Total], , 2)", ",", "A value is missing here."],
      ["[Total] # 2", "#", "“#” cannot be read in a formula."],
      ["", "", "Write a formula."],
    ];
    for (const [text, where, message] of cases) {
      const parsed = read(text);
      expect(parsed.expr, text).toBeUndefined();
      expect(parsed.problems[0]?.message, text).toBe(message);
      expect(at(text, parsed.problems[0] ?? { from: 0, to: 0 }), text).toBe(where);
    }
  });
});

describe("checking a formula where it goes", () => {
  it("says the type of the result", () => {
    expect(readFormula(ordersQuery(), custom0, "[Total] * [Quantity]", context).type).toBe(
      "decimal",
    );
    expect(readFormula(ordersQuery(), custom0, 'concat([Status], "!")', context).type).toBe(
      "string",
    );
    expect(readFormula(ordersQuery(), summary, "sum([Total]) / count()", context).type).toBe(
      "float",
    );
  });

  it("says the library's diagnostics at the place they are", () => {
    const check = (text: string, target = custom0, extra: Partial<EditContext> = {}) => {
      const reading = readFormula(ordersQuery(), target, text, { ...context, ...extra });
      return reading.problems.map((problem) => [at(text, problem), problem.message]);
    };
    expect(check('[Total] + "x"')).toEqual([['"x"', "Add needs a number."]]);
    expect(check("round([Total], [Quantity])")).toEqual([
      ["[Quantity]", "The digits of Round must be a constant."],
    ]);
    expect(check("1 + sum([Total])")).toEqual([
      ["sum([Total])", "Sum is a summary: use it in the summarize step."],
    ]);
    expect(check("frobnicate([Total])")).toEqual([
      ["frobnicate([Total])", "There is no function named frobnicate."],
    ]);
    expect(check("[Total] + 1", summary)).toEqual([
      ["[Total]", "Total must be inside a summary such as Sum or Count."],
      ["[Total] + 1", "A summary needs an aggregate such as Count or Sum."],
    ]);
    expect(check("median([Total])", summary, { supports: new Set(["sum", "count"]) })).toEqual([
      ["median([Total])", "This data source cannot compute Median."],
    ]);
    expect(check('timeBucket([Created at], unit: "fortnight")')).toEqual([
      ['unit: "fortnight"', expect.stringContaining("Truncate has an invalid option")],
    ]);
  });

  it("checks a column of one's own against the columns before it only", () => {
    const query = addCustomColumn(
      addCustomColumn(ordersQuery(), 0, call("*", [col("total"), lit(2)]), "Double", context).query,
      0,
      call("+", [custom("double"), lit(1)]),
      "Plus one",
      context,
    ).query;
    // The first may not read the second, which comes after it.
    const first = readFormula(
      query,
      { stage: 0, clause: "custom", index: 0 },
      "[Plus one]",
      context,
    );
    expect(first.expr).toBeUndefined();
    expect(first.problems[0]?.message).toBe("There is no column named “Plus one” here.");
    const second = readFormula(
      query,
      { stage: 0, clause: "custom", index: 1 },
      "[Double] * 3",
      context,
    );
    expect(second.problems).toEqual([]);
    expect(second.expr).toEqual(call("*", [custom("double"), lit(3)]));
  });

  it("warns at a summary that a join repeats rows of", () => {
    const joined = addJoin(
      ordersQuery(),
      0,
      {
        source: { type: "table", schema: "public", table: "people" },
        strategy: "left",
        on: (alias) => call("=", [col("user_id"), col("email", { join: alias })]),
      },
      context,
    ).query;
    const reading = readFormula(joined, summary, "sum([Total])", context);
    expect(reading.problems).toEqual([
      expect.objectContaining({ severity: "warning", from: 0, to: "sum([Total])".length }),
    ]);
  });
});

describe("completion", () => {
  const labels = (text: string, cursor = text.length, target = custom0, extra = {}) =>
    formulaCompletions(ordersQuery(), target, text, cursor, { ...context, ...extra }).map(
      (completion) => completion.label,
    );

  it("offers columns in a bracket, by any part of their names", () => {
    expect(labels("[to")).toEqual(["Total"]);
    expect(labels("1 + [categ").slice(0, 1)).toEqual(["Product → Category"]);
    const [first] = formulaCompletions(ordersQuery(), custom0, "[to] + 1", 3, context);
    expect(first).toMatchObject({ insert: "[Total]", from: 0, to: 4 });
  });

  it("offers functions first for a word, then columns, and no summaries for a column of one's own", () => {
    expect(labels("su", 2, summary)[0]).toBe("sum(value)");
    expect(labels("su", 2, custom0)).not.toContain("sum(value)");
    expect(labels("su", 2, custom0)).toContain("substring(text, start, length?)");
    expect(labels("tot")).toEqual(["toText(value)", "Total"]);
    expect(labels("timeb")[0]).toBe("timeBucket(time, unit: …)");
  });

  it("offers only what the data source can compute, and nothing inside text", () => {
    expect(labels("me", 2, summary, { supports: new Set(["sum"]) })).not.toContain("median(value)");
    expect(labels('"to', 3)).toEqual([]);
  });

  it("offers every column and then every function where a value may start", () => {
    const all = labels("", 0, summary);
    expect(all[0]).toBe("ID");
    expect(all).toContain("sum(value)");
    expect(all.indexOf("Total")).toBeLessThan(all.indexOf("sum(value)"));
  });
});

// ---------------------------------------------------------------------------
// Printed and read again, a formula is the same expression
// ---------------------------------------------------------------------------

const CASES = Number(process.env.NOVI_PROPERTY_CASES ?? 400);
const BASE_SEED = 20261210;

/** A seeded source of randomness (mulberry32), so a case can be replayed. */
class Random {
  private state: number;
  constructor(seed: number) {
    this.state = seed >>> 0;
  }
  next(): number {
    this.state = (this.state + 0x6d2b79f5) >>> 0;
    let t = this.state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  }
  int(min: number, max: number): number {
    return min + Math.floor(this.next() * (max - min + 1));
  }
  chance(p: number): boolean {
    return this.next() < p;
  }
  pick<T>(items: readonly T[]): T {
    return items[Math.floor(this.next() * items.length)] as T;
  }
}

const NUMBERS = [0, 1, -1, 2.5, -0.001, 1e21, -1e-7, 2 ** 53, -(2 ** 60), 123456.789, 1e300];
const EXACT = ["9007199254740993", "-0.12345678901234567891", "1.50", "12", "abc", "-0"];
const TEXTS = [
  "",
  "paid",
  'say "hi"',
  "back\\slash",
  "line\nbreak",
  "tab\t",
  "[Total]",
  "→ ünïcode 😀",
  "x".repeat(50),
];
const OPTION_VALUES: Json[] = [
  "month",
  3,
  -2.5,
  true,
  false,
  null,
  { a: [1, "]"] },
  [1, [2, 3]],
  1e21,
];
const FUNCTIONS = builtinFunctions()
  .list()
  .map((def) => def.name);

function literal(r: Random): Expr {
  switch (r.int(0, 7)) {
    case 0:
      return lit(r.pick(NUMBERS));
    case 1:
      return lit(r.pick(EXACT), "number");
    case 2:
      return lit(r.pick(TEXTS));
    case 3:
      return lit(r.chance(0.5));
    case 4:
      return lit(null);
    case 5:
      return lit(r.pick(["2026-01-15", "2026-02-30", "soon"]), "date");
    case 6:
      return lit(
        r.pick(["2026-01-15T10:00:00Z", 3, null, true]),
        r.pick(["datetime", "date", "number"]),
      );
    default:
      return lit(r.int(0, 100));
  }
}

function expression(r: Random, refs: readonly FormulaColumn[], depth: number): Expr {
  if (depth <= 0 || r.chance(0.3)) {
    return r.chance(0.5) ? (r.pick(refs).ref as Expr) : literal(r);
  }
  const args = (min: number, max: number) =>
    Array.from({ length: r.int(min, max) }, () => expression(r, refs, depth - 1));
  switch (r.int(0, 5)) {
    case 0:
      return call(r.pick(["+", "*", "and", "or"]), args(0, 4));
    case 1:
      return call(r.pick(["-", "/", "=", "!=", "<", "<=", ">", ">="]), args(0, 3));
    case 2:
      return call(r.pick(["-", "not"]), args(1, 1));
    case 3: {
      const options: Record<string, Json> = {};
      for (let i = r.int(1, 2); i > 0; i--) {
        options[r.pick(["unit", "p", "caseSensitive", "width", "garbage"])] = r.pick(OPTION_VALUES);
      }
      return call(r.pick(FUNCTIONS), args(0, 3), options);
    }
    default:
      return call(r.pick(FUNCTIONS), args(0, 3));
  }
}

describe("printed and read again", () => {
  it("is the same expression, for generated expressions", () => {
    const query = addJoin(
      ordersQuery(),
      0,
      {
        source: { type: "table", schema: "public", table: "people" },
        strategy: "left",
        on: (alias) => call("=", [col("user_id"), col("id", { join: alias })]),
      },
      context,
    ).query;
    const withCustom = addCustomColumn(
      query,
      0,
      call("*", [col("total"), lit(2)]),
      "Weird ] name \\ here",
      context,
    ).query;
    const refs = columns(withCustom, summary);
    for (let index = 0; index < CASES; index++) {
      const seed = BASE_SEED + index;
      const r = new Random(seed);
      const expr = expression(r, refs, r.int(1, 5));
      const text = printFormula(expr, refs);
      const parsed = parseFormula(text, refs);
      if (!parsed.expr || !sameExpr(parsed.expr, expr)) {
        throw new Error(
          `Case ${seed}: ${JSON.stringify(expr)} printed as ${text} read back as ${JSON.stringify(parsed.expr ?? parsed.problems)}`,
        );
      }
      // And the text it prints is stable.
      expect(printFormula(parsed.expr, refs)).toBe(text);
    }
  });

  it("prints formulas as people write them", () => {
    const refs = columns();
    const cases: [Expr, string][] = [
      [call("/", [call("sum", [col("total")]), call("count", [])]), "sum([Total]) / count()"],
      [call("*", [call("+", [col("total"), lit(1)]), lit(2)]), "([Total] + 1) * 2"],
      [call("+", [call("+", [col("total"), lit(1)]), lit(2)]), "([Total] + 1) + 2"],
      [call("-", [call("-", [col("total"), lit(1)]), lit(2)]), "[Total] - 1 - 2"],
      [call("-", [col("total"), call("-", [lit(1), lit(2)])]), "[Total] - (1 - 2)"],
      [call("-", [lit(5)]), "-(5)"],
      [lit(-5), "-5"],
      [call("not", [call("and", [lit(true), lit(false)])]), "not (true and false)"],
      [call("and", [lit(true)]), "and(true)"],
      [
        call("time-bucket", [col("created_at")], { unit: "month" }),
        'timeBucket([Created at], unit: "month")',
      ],
      [lit("1.50", "number"), 'number("1.50")'],
      [lit(2 ** 53), "9.007199254740992e+15"],
    ];
    for (const [expr, text] of cases) {
      expect(printFormula(expr, refs)).toBe(text);
      expect(parseFormula(text, refs).expr).toEqual(expr);
    }
  });
});
