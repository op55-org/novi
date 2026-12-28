import { zonedToEpoch } from "@novi/core";
import { displayOf } from "herceg/fields";
import { describe, expect, it } from "vitest";
import { type ColumnSpec, makeResult, revenueByMonth } from "../src/fixtures.ts";
import {
  DISTINCT_CAP,
  fieldKind,
  fieldRules,
  fieldRulesWithIssues,
  resultStats,
  toHercegTable,
  type VizColumn,
  valueWriter,
} from "../src/index.ts";
import { draw, render } from "./helpers.ts";

const BERLIN = "Europe/Berlin";

/** A result with one column of every encoding, and a missing value in each. */
function everyEncoding() {
  return makeResult(
    [
      { name: "amount", baseType: "float", kind: "aggregation" },
      { name: "at", baseType: "datetime" },
      { name: "status", baseType: "string", encoding: "dict" },
      { name: "note", baseType: "string" },
      { name: "paid", baseType: "boolean" },
    ],
    [
      [12.5, Date.UTC(2026, 0, 1), "Paid", "first", true],
      [null, null, null, null, null],
      [-3, Date.UTC(2026, 0, 2), "Pending", "third", false],
    ],
  );
}

describe("toHercegTable", () => {
  it("makes each encoding the Herceg field it reads as, with missing values Herceg understands", () => {
    const table = toHercegTable(everyEncoding());
    expect(table.length).toBe(3);
    expect(table.kind("amount")).toBe("number");
    expect(table.kind("at")).toBe("time");
    expect(table.kind("status")).toBe("category");
    expect(table.kind("note")).toBe("category");
    expect(table.kind("paid")).toBe("category");

    expect([...table.numbers("amount")]).toEqual([12.5, Number.NaN, -3]);
    expect(table.value("at", 0)).toBe(Date.UTC(2026, 0, 1));
    expect(table.value("at", 1)).toBeNull();
    expect([0, 1, 2].map((row) => table.value("status", row))).toEqual(["Paid", null, "Pending"]);
    expect([0, 1, 2].map((row) => table.value("note", row))).toEqual(["first", null, "third"]);
    expect([0, 1, 2].map((row) => table.value("paid", row))).toEqual(["true", null, "false"]);
  });

  it("keeps a dictionary's codes, and treats codes outside it as missing", () => {
    const result = makeResult([{ name: "status", baseType: "string", encoding: "dict" }], []);
    const withCodes = {
      ...result,
      rowCount: 4,
      data: [{ codes: [1, 0, -1, 7], dictionary: ["Paid", "Pending"] }],
    };
    const table = toHercegTable(withCodes);
    expect([0, 1, 2, 3].map((row) => table.value("status", row))).toEqual([
      "Pending",
      "Paid",
      null,
      null,
    ]);
  });

  it("makes an empty result an empty table with the same fields", () => {
    const table = toHercegTable(makeResult([{ name: "status", baseType: "string" }], []));
    expect(table.length).toBe(0);
    expect(table.kind("status")).toBe("category");
  });

  it("makes a result's table once, and only for that result", () => {
    const result = revenueByMonth();
    expect(toHercegTable(result)).toBe(toHercegTable(result));
    expect(toHercegTable(revenueByMonth())).not.toBe(toHercegTable(result));
    // The same run read again may hold other rows: it gets its own table.
    const again = { ...result, rowCount: 1 };
    expect(toHercegTable(again).length).toBe(1);
    expect(toHercegTable(result).length).toBe(result.rowCount);
  });
});

function column(spec: ColumnSpec): VizColumn {
  const [made] = makeResult([spec], []).columns;
  if (!made) throw new Error("no column");
  return made;
}

/** A value of a column written by its field rules, as Herceg writes it. */
function written(
  spec: ColumnSpec,
  value: number | string | null,
  settings: { timeZone?: string; locale?: string } = {},
) {
  const made = column(spec);
  return valueWriter(fieldRules([made]), made, { locale: "en-US", ...settings }).text(value);
}

describe("valueWriter", () => {
  it("reads the rules that can apply to its column, and no other column's", () => {
    const columns = ["total", "tax", "tip"].map((name) => column({ name, baseType: "float" }));
    const read: string[] = [];
    const named = fieldRules(columns).map(
      (rule) =>
        new Proxy(rule, {
          ownKeys(target) {
            read.push(String(target.match));
            return Reflect.ownKeys(target);
          },
        }),
    );
    const every = [
      ...named,
      { match: { kind: "number" as const }, format: { minimumFractionDigits: 1 } },
      { match: { regex: "^t" }, label: "Of the bill" },
    ];
    const [, tax] = columns;
    if (tax === undefined) throw new Error("No tax.");
    const writer = valueWriter(every, tax, { locale: "en-US" });
    expect([writer.label, writer.text(2)]).toEqual(["Of the bill", "2.0"]);
    expect(new Set(read)).toEqual(new Set(["tax"]));
  });
});

describe("fieldRules", () => {
  it("labels every column with its display name", () => {
    const made = column({ name: "sum_total", displayName: "Sum of Total", baseType: "float" });
    expect(displayOf(fieldRules([made]), { field: "sum_total", kind: "number" }).label).toBe(
      "Sum of Total",
    );
  });

  it("writes each kind of number as people expect it", () => {
    const money = { name: "total", baseType: "float", semanticType: "currency" } as const;
    expect(written(money, 1234.5)).toBe("1,234.50");
    expect(written({ name: "rate", baseType: "float", semanticType: "percentage" }, 0.1234)).toBe(
      "12.3%",
    );
    expect(written({ name: "id", baseType: "integer", semanticType: "key" }, 120_045)).toBe(
      "120045",
    );
    expect(written({ name: "zip", baseType: "integer", semanticType: "postal-code" }, 10115)).toBe(
      "10115",
    );
    expect(written({ name: "lat", baseType: "float", semanticType: "latitude" }, 42.441234)).toBe(
      "42.4412",
    );
    expect(written({ name: "year", baseType: "integer" }, 2026)).toBe("2026");
    expect(written({ name: "count", baseType: "integer", kind: "aggregation" }, 2026)).toBe(
      "2,026",
    );
    expect(
      written({ name: "quantity", baseType: "integer", role: "measure", kind: "raw" }, 3),
    ).toBe("3");
    expect(written({ name: "average", baseType: "float", kind: "aggregation" }, 61.25)).toBe(
      "61.25",
    );
  });

  it("writes booleans as Yes and No, and text as it is", () => {
    expect(written({ name: "paid", baseType: "boolean" }, "true")).toBe("Yes");
    expect(written({ name: "paid", baseType: "boolean" }, "false")).toBe("No");
    expect(written({ name: "note", baseType: "string" }, "<b>bold</b>")).toBe("<b>bold</b>");
  });

  it("writes a missing value the same way for every kind", () => {
    const texts = [
      written({ name: "n", baseType: "float" }, Number.NaN),
      written({ name: "s", baseType: "string" }, null),
      written({ name: "t", baseType: "datetime" }, Number.NaN),
    ];
    expect(new Set(texts).size).toBe(1);
    expect(texts[0]).not.toMatch(/null|NaN|undefined/);
  });

  it("writes a time bucket in the result's time zone", () => {
    const month = { name: "month", baseType: "datetime", unit: "month" } as const;
    const january = zonedToEpoch({ year: 2024, month: 1, day: 1 }, BERLIN);
    // Midnight in Berlin is still December in UTC.
    expect(written(month, january, { timeZone: BERLIN })).toBe("Jan 2024");
    expect(written(month, january, { timeZone: "UTC" })).toBe("Dec 2023");

    const quarter = { name: "quarter", baseType: "datetime", unit: "quarter" } as const;
    const april = zonedToEpoch({ year: 2026, month: 4, day: 1 }, BERLIN);
    expect(written(quarter, april, { timeZone: BERLIN })).toBe("Q2 2026");

    const day = { name: "day", baseType: "date" } as const;
    expect(written(day, Date.UTC(2026, 11, 5), { timeZone: "UTC" })).toBe("Dec 5, 2026");

    const hour = { name: "hour", baseType: "datetime", unit: "hour" } as const;
    const evening = zonedToEpoch({ year: 2026, month: 3, day: 29, hour: 19 }, BERLIN);
    expect(written(hour, evening, { timeZone: BERLIN })).toBe("Mar 29, 2026 19:00");
  });

  it("links email addresses with mailto", () => {
    const email = column({ name: "email", baseType: "string", semanticType: "email" });
    const result = makeResult([{ ...email }], [["ana@example.com"]]);
    const displayed = displayOf(fieldRules([email]), { field: "email", kind: "category" });
    const link = displayed.link(toHercegTable(result), 0);
    // Herceg encodes a value as one part of the URL; mail programs decode it.
    expect(link?.url).toBe("mailto:ana%40example.com");
  });

  it("applies metadata, then the chart's settings, over the defaults", () => {
    const made = column({
      name: "total",
      baseType: "float",
      semanticType: "currency",
      display: { format: { style: "currency", currency: "EUR" } },
    });
    const writer = (settings?: Parameters<typeof fieldRules>[1]) =>
      valueWriter(fieldRules([made], settings), made, { locale: "en-US" });
    expect(writer().text(12)).toBe("€12.00");
    const chosen = writer({
      total: { title: "Revenue", display: { format: { style: "percent" } } },
    });
    expect(chosen.label).toBe("Revenue");
    expect(chosen.text(0.5)).toBe("50%");
  });

  it("leaves out and reports a display Herceg refuses for the column's kind", () => {
    const made = column({ name: "status", baseType: "string" });
    const { rules, issues } = fieldRulesWithIssues([made], {
      status: { display: { format: { style: "percent" } } },
    });
    expect(issues).toHaveLength(1);
    expect(issues[0]?.column).toBe("status");
    expect(displayOf(rules, { field: "status", kind: "category" }).text("Paid")).toBe("Paid");
  });

  it("reads each base type as the kind Herceg displays", () => {
    expect(fieldKind({ baseType: "integer" })).toBe("number");
    expect(fieldKind({ baseType: "decimal" })).toBe("number");
    expect(fieldKind({ baseType: "date" })).toBe("time");
    expect(fieldKind({ baseType: "datetime" })).toBe("time");
    expect(fieldKind({ baseType: "time" })).toBe("category");
    expect(fieldKind({ baseType: "boolean" })).toBe("category");
    expect(fieldKind({ baseType: "string" })).toBe("category");
    expect(fieldKind({ baseType: "json" })).toBe("category");
    // Integers too large for a double travel as their digits, and are numbers still.
    expect(fieldKind({ baseType: "integer", encoding: "string" })).toBe("number");
    expect(fieldKind({ baseType: "integer", encoding: "f64" })).toBe("number");
  });
});

describe("a column declared whole", () => {
  const raw = { name: "n", baseType: "integer", kind: "raw", role: "measure" } as const;
  /** The cells of a table whose one column is `spec`. */
  const cells = async (spec: ColumnSpec, values: (number | string | null)[]) => {
    const result = makeResult(
      [spec],
      values.map((value) => [value]),
    );
    return render((await draw("table", result)).drawing, result)
      .split("\n")
      .slice(1);
  };

  it.each([
    ["doubles", raw, [3, 1e-7, null, 2.5, 2000], ["3", "0.0000001", "", "2.5", "2,000"]],
    [
      "digits",
      { ...raw, encoding: "string" },
      ["9223372036854775807", "0.0000001"],
      ["9,223,372,036,854,775,807", "0.0000001"],
    ],
    // Two groups, "2.5" and "3", not "3" twice.
    ["a grouping", { ...raw, role: "dimension" }, [2.5, 3], ["2.5", "3"]],
  ] as [string, ColumnSpec, (number | string | null)[], string[]][])(
    "shows the fractions it holds, as a decimal column does: %s",
    async (_name, spec, values, shown) => {
      expect(await cells(spec, values)).toEqual(shown);
      expect(await cells({ ...spec, baseType: "decimal" }, values)).toEqual(shown);
    },
  );

  it.each([
    ["whole numbers only", raw, [3, 2000, null], ["3", "2,000", ""]],
    ["a grouping by whole numbers", { ...raw, role: "dimension" }, [2026, 7], ["2026", "7"]],
    ["a key", { ...raw, semanticType: "key" }, [120_045, 2.5], ["120045", "3"]],
    ["a foreign key", { ...raw, semanticType: "foreign-key" }, [120_045, 2.5], ["120045", "3"]],
    ["a postal code", { ...raw, semanticType: "postal-code" }, [10_115, 2.5], ["10115", "3"]],
    [
      "a format from the data model",
      { ...raw, display: { format: { maximumFractionDigits: 0 } } },
      [2000, 2.5],
      ["2,000", "3"],
    ],
  ] as [string, ColumnSpec, (number | null)[], string[]][])(
    "keeps its own format: %s",
    async (_name, spec, values, shown) => {
      expect(await cells(spec, values)).toEqual(shown);
    },
  );

  it("keeps a format chosen in the chart's settings", async () => {
    const result = makeResult([raw], [[2000], [2.5]]);
    const { drawing } = await draw("table", result, {
      columns: { n: { display: { format: { maximumFractionDigits: 0 } } } },
    });
    expect(render(drawing, result).split("\n").slice(1)).toEqual(["2,000", "3"]);
  });
});

describe("resultStats", () => {
  it("counts distinct values, missing shares, and ranges", () => {
    const stats = resultStats(everyEncoding());
    expect(stats.rowCount).toBe(3);
    expect(stats.columns.amount).toMatchObject({ distinct: 2, min: -3, max: 12.5 });
    expect(stats.columns.amount?.missing).toBeCloseTo(1 / 3);
    expect(stats.columns.status).toMatchObject({ distinct: 2, distinctCapped: false });
    expect(stats.columns.paid).toMatchObject({ distinct: 2 });
  });

  it("says which columns hold a fraction", () => {
    const spec = (name: string): ColumnSpec => ({ name, baseType: "integer" });
    const stats = resultStats(
      makeResult(
        [spec("whole"), spec("half"), { ...spec("digits"), encoding: "string" }, spec("infinite")],
        [
          [1, 1, "9223372036854775807", 1],
          [null, 0.5, "0.0000001", Number.POSITIVE_INFINITY],
        ],
      ),
    );
    const found = Object.keys(stats.columns).filter((name) => stats.columns[name]?.fractions);
    expect(found).toEqual(["half", "digits"]);
  });

  it("stops counting distinct values at the cap", () => {
    const rows = Array.from({ length: DISTINCT_CAP + 50 }, (_, index) => [`name ${index}`]);
    const stats = resultStats(makeResult([{ name: "name", baseType: "string" }], rows));
    expect(stats.columns.name).toMatchObject({ distinct: DISTINCT_CAP, distinctCapped: true });
  });
});
