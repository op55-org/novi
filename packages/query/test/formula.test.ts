import type { Expr, Json, StructuredQuery } from "@novi/core";
import { call, col, custom, exprSchema, lit } from "@novi/core";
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
  functionSupport,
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

  it("says where it cannot be read, and what to write instead", () => {
    const cases: [string, string, string][] = [
      ["[Totl] + 1", "[Totl]", "There is no column named “Totl” here: did you mean [Total]?"],
      [
        "[Nothing like it] + 1",
        "[Nothing like it]",
        "There is no column named “Nothing like it” here: type [ to see the columns there are.",
      ],
      [
        "[Total] +",
        "",
        "The formula ends where a value should follow: write a column, a number, or a function after “+”.",
      ],
      ["([Total] + 1", "(", "This parenthesis is not closed: write ) where what it holds ends."],
      [
        "[Total] + 1)",
        ")",
        "This closing parenthesis has no opening one: remove it, or write ( where what it closes starts.",
      ],
      ["[Total", "[Total", "This column's name has no closing bracket: write ] after it."],
      ['"abc', '"abc', 'This text has no closing quotation mark: write " after it.'],
      [
        '"a\\q"',
        '"a\\q"',
        'This text has a backslash that cannot be read: write \\\\ for a backslash, and \\" for a quotation mark.',
      ],
      [
        "1 < [Total] < 3",
        "<",
        "Compare two values at a time: write 1 < [Total] and [Total] < … to compare three.",
      ],
      ["Total + 1", "Total", "Columns are written in brackets: write [Total]."],
      ["Totl + 1", "Totl", "Columns are written in brackets: write [Total]."],
      [
        "sume + 1",
        "sume",
        "There is no function named sume: did you mean sum(…)? Columns are written in brackets.",
      ],
      [
        "Frobnicate + 1",
        "Frobnicate",
        "There is no function or column named Frobnicate: write columns in brackets, and type a function's first letters to see the functions there are.",
      ],
      [
        "sum + 1",
        "sum",
        "sum is a function: write what it takes in parentheses after it, as sum(value).",
      ],
      ["round([Total], , 2)", ",", "A value is missing here: write one, or remove the comma."],
      [
        "[Total] [Quantity]",
        "[Quantity]",
        "“[Quantity]” follows a value with nothing between them: write an operator, such as + or *, between them, or a comma between a function's values.",
      ],
      [
        "* 2",
        "*",
        "A value should come before “*”: write a column, a number, or a function there.",
      ],
      [
        'timeBucket([Created at], unit: "month", unit: "year")',
        "unit",
        "unit is given twice: write it once.",
      ],
      [
        'timeBucket(unit: "month", [Created at])',
        "[Created at]",
        "Values come before named options: move this value before them.",
      ],
      [
        "round([Total]",
        "round(",
        "The parentheses after round are not closed: write ) after its last value.",
      ],
      [
        "attribute(1)",
        "attribute(1)",
        'attribute(…) takes a name written as text, such as attribute("region").',
      ],
      [
        "timeBucket([Created at], unit: [x])",
        "[x]",
        "This option's value cannot be read: write text in quotation marks, a number, true, false, or null.",
      ],
      [
        "1234567890123456789012345678901234567890",
        "1234567890123456789012345678901234567890",
        "This number has more digits than a database holds (38): write it with 38 digits or fewer.",
      ],
      [
        "[Total] # 2",
        "#",
        "“#” cannot be read in a formula: write columns in brackets, text in quotation marks, and functions by name.",
      ],
      [
        "",
        "",
        "Write a formula: columns in brackets, numbers, text in quotation marks, and functions by name.",
      ],
    ];
    for (const [text, where, message] of cases) {
      const parsed = read(text);
      expect(parsed.expr, text).toBeUndefined();
      expect(parsed.problems[0]?.message, text).toBe(message);
      expect(at(text, parsed.problems[0] ?? { from: 0, to: 0 }), text).toBe(where);
    }
  });
});

describe("a formula past what an expression may hold", () => {
  const deep =
    "This formula nests more than 64 levels deep: write part of it as a column of your own, and use that column here.";

  it("is read up to the depth the server takes, and refused past it, in words", () => {
    const deepest = read(`[Total]${" - 0".repeat(63)}`);
    expect(deepest.problems).toEqual([]);
    expect(exprSchema.safeParse(deepest.expr).success).toBe(true);
    const past = read(`[Total]${" - 0".repeat(64)}`);
    expect(past.expr).toBeUndefined();
    expect(past.problems[0]?.message).toBe(deep);
  });

  it("is refused without coming near the stack's limit, however it nests", () => {
    for (const text of [
      `[Total]${" - 0".repeat(100_000)}`,
      `${"(".repeat(100_000)}1${")".repeat(100_000)}`,
      `${"-".repeat(100_000)}[Total]`,
      `${"not ".repeat(50_000)}true`,
      `${"abs(".repeat(50_000)}1${")".repeat(50_000)}`,
    ]) {
      const parsed = read(text);
      expect(parsed.expr, text.slice(0, 20)).toBeUndefined();
      expect(parsed.problems[0]?.message, text.slice(0, 20)).toBe(deep);
    }
  });

  it("takes as many values in one call as the server does, and says so past them", () => {
    const most = read(`[Total]${" + 0".repeat(999)}`);
    expect(most.problems).toEqual([]);
    expect(exprSchema.safeParse(most.expr).success).toBe(true);
    const past = read(`[Total]${" + 0".repeat(1000)}`);
    expect(past.problems[0]?.message).toBe(
      "This gives more than 1,000 values at once: write some of them as a column of your own, and use that column here.",
    );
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

  it("says the library's diagnostics at the place they are, in the formula's words, with what to write", () => {
    const check = (text: string, target = custom0, extra: Partial<EditContext> = {}) => {
      const reading = readFormula(ordersQuery(), target, text, { ...context, ...extra });
      return reading.problems.map((problem) => [at(text, problem), problem.message]);
    };
    const cases: [string, FormulaTarget, Partial<EditContext>, [string, string][]][] = [
      [
        '[Total] - "x"',
        custom0,
        {},
        [
          [
            '"x"',
            '“-” needs a number on each side, and "x" is text: write a number, such as 10, or a column of numbers.',
          ],
        ],
      ],
      [
        '[Total] - "12"',
        custom0,
        {},
        [
          [
            '"12"',
            '“-” needs a number on each side, and "12" is text: write it without quotation marks, as 12.',
          ],
        ],
      ],
      [
        "[Total] - [Status]",
        custom0,
        {},
        [
          [
            "[Status]",
            "“-” needs a number on each side, and “[Status]” is text: write a number, such as 10, or a column of numbers, or toNumber([Status]) for the number its text holds.",
          ],
        ],
      ],
      [
        "lower([Total])",
        custom0,
        {},
        [
          [
            "[Total]",
            'lower(…) needs text, and “[Total]” is a number: write text in quotation marks, such as "paid", or toText([Total]).',
          ],
        ],
      ],
      [
        "countIf([Total])",
        summary,
        {},
        [
          [
            "[Total]",
            "countIf(…) needs a condition (true or false), and “[Total]” is a number: write a comparison, such as [Total] > 0.",
          ],
        ],
      ],
      [
        'coalesce([Total], "x")',
        custom0,
        {},
        [
          [
            '"x"',
            'coalesce(…) needs values of one kind, and "x" is text where the others are a number: write a number here.',
          ],
        ],
      ],
      [
        "round([Total], [Quantity])",
        custom0,
        {},
        [
          [
            "[Quantity]",
            "The digits of round(…) must be the same for every row, and “[Quantity]” changes from row to row: write a number, such as 2.",
          ],
        ],
      ],
      [
        "round()",
        custom0,
        {},
        [
          [
            "round()",
            "round(…) takes 1 to 2 values, and none is given: write it as round(value, digits?).",
          ],
        ],
      ],
      [
        "sum([Total], [Quantity])",
        summary,
        {},
        [
          [
            "sum([Total], [Quantity])",
            "sum(…) takes 1 value, and 2 are given: write it as sum(value).",
          ],
        ],
      ],
      [
        "1 + sum([Total])",
        custom0,
        {},
        [
          [
            "sum([Total])",
            "“sum([Total])” adds up many rows, and a column of your own has a value for each row: write it as a summary instead, or leave out sum(…).",
          ],
        ],
      ],
      [
        "sum(count())",
        summary,
        {},
        [
          [
            "count()",
            "“count()” is a summary inside another, which a summary cannot hold: write the summaries side by side instead, such as sum([Total]) / count().",
          ],
        ],
      ],
      [
        "frobnicate([Total])",
        summary,
        {},
        [
          [
            "frobnicate([Total])",
            "There is no function named frobnicate: type its first letters to see the functions there are.",
          ],
        ],
      ],
      [
        "sume([Total])",
        summary,
        {},
        [["sume([Total])", "There is no function named sume: did you mean sum(…)?"]],
      ],
      [
        "[Total] + 1",
        summary,
        {},
        [
          [
            "[Total] + 1",
            "A summary adds up many rows, and this formula has nothing that does: write it inside a function that does, such as sum([Total] + 1), or use count().",
          ],
        ],
      ],
      [
        "sum([Total]) + [Quantity]",
        summary,
        {},
        [
          [
            "[Quantity]",
            "“[Quantity]” has a value for each row, and a summary has one for many: write it inside a function that adds rows up, such as sum([Quantity]) or max([Quantity]).",
          ],
        ],
      ],
      [
        "median([Total])",
        summary,
        { supports: new Set(["sum", "count"]) },
        [
          [
            "median([Total])",
            "This data source's database cannot work out median(…): write the formula without it.",
          ],
        ],
      ],
      [
        "median(sqrt([Total]))",
        summary,
        { supports: functionSupport(["sum", "median", "sqrt"], { median: ["float"] }) },
        [
          [
            "median(sqrt([Total]))",
            "This data source's database cannot work out median(…) of floating-point numbers: write the formula without it.",
          ],
        ],
      ],
      [
        'timeBucket([Created at], unit: "fortnight")',
        custom0,
        {},
        [
          [
            'unit: "fortnight"',
            'timeBucket(…)\'s option unit cannot be "fortnight": write one of "minute", "hour", "day", "week", "month", "quarter", "year".',
          ],
        ],
      ],
      [
        "percentile([Total], p: 2)",
        summary,
        {},
        [["p: 2", "percentile(…)'s option p cannot be 2: write a number up to 1."]],
      ],
      [
        "percentile([Total])",
        summary,
        {},
        [
          [
            "percentile([Total])",
            "percentile(…) needs its option p: write percentile([Total], p: …).",
          ],
        ],
      ],
      [
        "round([Total], digits: 2)",
        custom0,
        {},
        [["digits: 2", "round(…) takes no options: remove “digits: 2”."]],
      ],
      [
        'date("2026-13-45")',
        custom0,
        {},
        [
          [
            'date("2026-13-45")',
            '"2026-13-45" is not a date: write a year, a month, and a day, such as date("2026-01-15").',
          ],
        ],
      ],
      [
        "case([Total], 1, 2)",
        custom0,
        {},
        [
          [
            "case([Total], 1, 2)",
            'Value 1 of a case is where a condition goes, and Total is a number: write a comparison there, such as [Status] = "paid".',
          ],
        ],
      ],
      [
        'attribute("region")',
        custom0,
        {},
        [
          [
            'attribute("region")',
            "attribute(…) is for row policies: in a question, write a value or a column instead.",
          ],
        ],
      ],
    ];
    for (const [text, target, extra, said] of cases) {
      expect(check(text, target, extra), text).toEqual(said);
    }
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
    expect(first.problems[0]?.message).toBe(
      "There is no column named “Plus one” here: type [ to see the columns there are.",
    );
    const second = readFormula(
      query,
      { stage: 0, clause: "custom", index: 1 },
      "[Double] * 3",
      context,
    );
    expect(second.problems).toEqual([]);
    expect(second.expr).toEqual(call("*", [custom("double"), lit(3)]));
  });

  it("leaves a join that repeats rows to the join's own warning", () => {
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
    // The join names the summaries it changes; the summary's formula is not wrong.
    const reading = readFormula(joined, summary, "sum([Total])", context);
    expect(reading.problems).toEqual([]);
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
