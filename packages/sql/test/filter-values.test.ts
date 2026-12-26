import {
  type Expr,
  lit,
  type NativeQuery,
  PARAMETER_COMPARISONS,
  type Parameter,
  type ParameterValue,
  type Stage,
  type TemplateTag,
} from "@novi/core";
import { applyParameters, type ParameterWiring, parameterValuesFor } from "@novi/query";
import { describe, expect, it as unit } from "vitest";
import { renderNative } from "../src/index.ts";
import { forEachEngine } from "./engines.ts";
import { DATASOURCE, nativeTable, relations, schemaOf, tableQuery } from "./fixtures.ts";
import { everywhere } from "./harness.ts";

/**
 * A dashboard filter asks the database for the value its button shows: for
 * every kind of filter and every comparison it makes, the default as it was
 * saved (text, an exponent, a period as the address spells it) keeps the
 * rows its words name, and the same rows as that value chosen in the
 * control and sent through the address.
 */

type Row = {
  type: Parameter["type"];
  operator: NonNullable<Parameter["operator"]>;
  multiple?: true;
  /** The default as an agent or the API saved it. */
  value: Exclude<ParameterValue, null>;
  words: string;
  table: "orders" | "people";
  column: string;
  /** The ids of the rows it keeps. */
  keeps: number[];
};

const DAYS = ["2025-12-31", "2026-03-08"];
const text = { type: "text", table: "orders", column: "status" } as const;
const number = { type: "number", table: "orders", column: "total" } as const;
const yes = { type: "boolean", table: "people", column: "active" } as const;
const date = { type: "date", table: "people", column: "signed_up" } as const;
const period = { type: "date-range", table: "people", column: "signed_up" } as const;

const ROWS: Row[] = [
  { ...text, operator: "equals", value: "pending", words: "pending", keeps: [3] },
  {
    ...text,
    operator: "equals",
    multiple: true,
    value: ["pending", "refunded"],
    words: "pending and 1 more",
    keeps: [3, 6],
  },
  { ...text, operator: "not-equals", value: "paid", words: "Not paid", keeps: [3, 5, 6, 8] },
  {
    ...text,
    operator: "not-equals",
    multiple: true,
    value: ["paid", "Paid"],
    words: "Not paid and 1 more",
    keeps: [3, 5, 6],
  },
  { ...text, operator: "contains", value: "end", words: "Contains end", keeps: [3] },
  {
    ...text,
    operator: "contains",
    multiple: true,
    value: ["end", "fund"],
    words: "Contains end and 1 more",
    keeps: [3, 6],
  },
  { ...text, operator: "starts-with", value: "ref", words: "Starts with ref", keeps: [6] },
  {
    ...text,
    operator: "starts-with",
    multiple: true,
    value: ["ref", "pend"],
    words: "Starts with ref and 1 more",
    keeps: [3, 6],
  },
  { ...number, operator: "equals", value: "2e1", words: "20", keeps: [2] },
  {
    ...number,
    operator: "equals",
    multiple: true,
    value: ["2.00e1", 100],
    words: "20 and 1 more",
    keeps: [2, 5],
  },
  {
    ...number,
    operator: "not-equals",
    value: "0.1e3",
    words: "Not 100",
    keeps: [1, 2, 3, 4, 6, 7, 8],
  },
  {
    ...number,
    operator: "not-equals",
    multiple: true,
    value: ["1e2", "20.0"],
    words: "Not 100 and 1 more",
    keeps: [1, 3, 4, 6, 7, 8],
  },
  { ...number, operator: "greater-than", value: "4.2e1", words: "More than 42", keeps: [5] },
  { ...number, operator: "less-than", value: "525e-2", words: "Less than 5.25", keeps: [8] },
  {
    ...number,
    operator: "between",
    value: ["1.05e1", 42],
    words: "10.5 – 42",
    keeps: [1, 2, 7],
  },
  { ...number, operator: "between", value: "4.2e1", words: "At least 42", keeps: [5, 7] },
  { ...yes, operator: "equals", value: "true", words: "Yes", keeps: [1] },
  // Is not Yes keeps the row whose answer is missing, which No does not.
  { ...yes, operator: "not-equals", value: "true", words: "Not Yes", keeps: [2, 3] },
  { ...yes, operator: "equals", value: false, words: "No", keeps: [2] },
  { ...date, operator: "equals", value: DAYS[1] ?? "", words: "Mar 8, 2026", keeps: [2] },
  {
    ...date,
    operator: "equals",
    multiple: true,
    value: DAYS,
    words: "Dec 31, 2025 and 1 more",
    keeps: [1, 2],
  },
  {
    ...date,
    operator: "not-equals",
    value: DAYS[1] ?? "",
    words: "Not Mar 8, 2026",
    keeps: [1, 3],
  },
  {
    ...date,
    operator: "not-equals",
    multiple: true,
    value: DAYS,
    words: "Not Dec 31, 2025 and 1 more",
    keeps: [3],
  },
  {
    ...date,
    operator: "greater-than",
    value: DAYS[0] ?? "",
    words: "After Dec 31, 2025",
    keeps: [2],
  },
  { ...date, operator: "less-than", value: DAYS[1] ?? "", words: "Before Mar 8, 2026", keeps: [1] },
  {
    ...date,
    operator: "between",
    value: ["2025-12-31", "2026-01-01"],
    words: "Dec 31, 2025 – Jan 1, 2026",
    keeps: [1],
  },
  { ...date, operator: "between", value: "2026-01-01", words: "From Jan 1, 2026", keeps: [2] },
  {
    ...period,
    operator: "between",
    value: "2026-03-01~2026-03-31",
    words: "Mar 1, 2026 – Mar 31, 2026",
    keeps: [2],
  },
  {
    ...period,
    operator: "between",
    value: ["2026-03-01~2026-03-31"],
    words: "Mar 1, 2026 – Mar 31, 2026",
    keeps: [2],
  },
  {
    ...period,
    operator: "equals",
    value: { type: "absolute", from: "2025-12-31", to: "2025-12-31" },
    words: "Dec 31, 2025 – Dec 31, 2025",
    keeps: [1],
  },
  { ...period, operator: "between", value: "2026-01-01~", words: "From Jan 1, 2026", keeps: [2] },
  { ...period, operator: "between", value: "~2026-01-01", words: "Until Jan 1, 2026", keeps: [1] },
];

const filterOf = ({
  type,
  operator,
  multiple,
  value,
}: Omit<Row, "words" | "keeps">): Parameter => ({
  id: "choice",
  name: "Choice",
  slug: "choice",
  type,
  operator,
  ...(multiple ? { multiple } : {}),
  default: value,
});

/** The value a person's control hands on for the default, as the address carries it and gives it back. */
const chosen = (filter: Parameter) => {
  const input = parameterValuesFor(filter);
  const items = input.choices(input.read(filter.default));
  const address = JSON.stringify(input.write(input.selected(items) ?? null));
  return input.read(JSON.parse(address)) ?? null;
};

const idsOf = (rows: readonly unknown[][]) => rows.map((row) => Number(row[0]));

unit("every comparison a kind of filter makes has a row in the table", () => {
  const made = Object.entries(PARAMETER_COMPARISONS).flatMap(([type, comparisons]) =>
    Object.entries(comparisons).flatMap(([operator, { takes }]) =>
      takes === "several"
        ? [`${type} ${operator}`, `${type} ${operator} many`]
        : [`${type} ${operator}`],
    ),
  );
  const held = new Set(
    ROWS.map((row) => `${row.type} ${row.operator}${row.multiple ? " many" : ""}`),
  );
  expect([...held].sort()).toEqual(made.sort());
});

describe("a filter's words", () => {
  unit.each(ROWS)("say “$words” for a $type filter's $operator", (row) => {
    const filter = filterOf(row);
    const input = parameterValuesFor(filter);
    expect(input.words(row.value, "UTC")).toBe(row.words);
    expect(input.words(chosen(filter), "UTC")).toBe(row.words);
  });
});

forEachEngine(({ engines, it }) => {
  const answer = async (
    row: Pick<Row, "table"> & { filter: Parameter; stage?: Stage; column: Expr },
  ) => {
    const wiring: ParameterWiring[] = [
      {
        parameter: row.filter,
        target: { type: "column", stage: 0, column: row.column as never },
      },
    ];
    const stage: Stage = {
      ...row.stage,
      fields: [{ type: "column", name: "id" }],
      orderBy: [{ by: { type: "column", name: "id" }, direction: "asc" }],
    };
    const ask = (values: Record<string, ParameterValue>) =>
      everywhere(engines, (engine) => {
        const applied = applyParameters(tableQuery(engine, row.table, stage), wiring, values);
        expect(applied.diagnostics).toEqual([]);
        if (applied.query.type !== "structured") throw new Error("A built question.");
        return applied.query;
      });
    return {
      untouched: idsOf(await ask({})),
      sent: idsOf(await ask({ choice: chosen(row.filter) })),
    };
  };

  for (const row of ROWS) {
    it(`${row.type} ${row.operator}${row.multiple ? " (several)" : ""} ${JSON.stringify(row.value)} keeps the rows its words name`, async () => {
      const filter = filterOf(row);
      const rows = await answer({
        table: row.table,
        filter,
        column: { type: "column", name: row.column },
      });
      expect(rows).toEqual({ untouched: row.keeps, sent: row.keeps });
    });
  }

  /** What a filter compares, and how: its type, its operator, and whether it takes several values. */
  const comparisonOf = (row: Row) => `${row.type} ${row.operator} ${row.multiple === true}`;

  // One filter over a built card and a SQL one never says two things: a field filter that
  // compares as it does keeps the same rows, and one that compares otherwise is refused.
  for (const row of ROWS) {
    it(`${row.type} ${row.operator}${row.multiple ? " (several)" : ""} ${JSON.stringify(row.value)} keeps the same rows of a SQL question, or does not run`, async () => {
      const filter = filterOf(row);
      for (const engine of engines) {
        const info = relations(engine.id)
          .find((relation) => relation.name === row.table)
          ?.columns.find((column) => column.name === row.column);
        const ask = (tag: Pick<TemplateTag, "operator" | "multiple">) => {
          const query: NativeQuery = {
            type: "native",
            version: 1,
            language: "sql",
            datasourceId: DATASOURCE,
            text: `select id from ${nativeTable(engine, row.table)} where {{choice}} order by id`,
            tags: [
              {
                name: "choice",
                kind: "field-filter",
                type: row.type,
                field: { schema: schemaOf(engine.id), table: row.table, column: row.column },
                ...tag,
              },
            ],
          };
          const applied = applyParameters(
            query,
            [{ parameter: filter, target: { type: "tag", name: "choice" } }],
            {},
          );
          return { query, applied };
        };
        const { query, applied } = ask({
          operator: row.operator,
          ...(row.multiple ? { multiple: true } : {}),
        });
        expect(applied.diagnostics).toEqual([]);
        const rendered = renderNative(query, applied.tagValues, engine.dialect, {
          reportTimeZone: "UTC",
          weekStart: 1,
          now: 0,
          field: () => info,
        });
        const kept = idsOf(await engine.raw(rendered.text, rendered.params, rendered.kinds));
        expect({ engine: engine.name, kept }).toEqual({ engine: engine.name, kept: row.keeps });

        // What does not fit is told by the comparisons, whatever the value.
        if (ROWS.find((each) => comparisonOf(each) === comparisonOf(row)) !== row) continue;
        const others = Object.keys(PARAMETER_COMPARISONS[row.type]) as Row["operator"][];
        for (const operator of others) {
          // A period's two names are one comparison.
          if (operator === row.operator || row.type === "date-range") continue;
          const other = ask({ operator, ...(row.multiple ? { multiple: true } : {}) }).applied;
          expect(other.tagValues).toEqual({});
          expect(other.diagnostics.map(({ message }) => message)).toEqual([
            expect.stringMatching(/“Choice” does not fit this card/),
          ]);
        }
      }
    });
  }

  // 2^53 and the whole number after it, which one double stands for.
  it("an exponent asks for every digit its button shows, not for the number beside it", async () => {
    const filter = (value: string) => filterOf({ ...number, operator: "equals", value });
    for (const [value, keeps] of [
      ["9.007199254740993e15", []],
      ["9007199254740993", []],
      ["9.007199254740992e15", [1, 2, 3, 4, 5, 6, 7, 8]],
    ] as const) {
      const rows = await answer({
        table: "orders",
        filter: filter(value),
        stage: { custom: [{ name: "large", expr: lit("9007199254740992", "number") }] },
        column: { type: "custom", name: "large" },
      });
      expect({ value, rows }).toEqual({ value, rows: { untouched: keeps, sent: keeps } });
    }
  });

  it("a number variable of a SQL question reads its default as a filter does", async () => {
    for (const engine of engines) {
      const query = (tag: Partial<TemplateTag>): NativeQuery => ({
        type: "native",
        version: 1,
        language: "sql",
        datasourceId: DATASOURCE,
        text: `select id from ${nativeTable(engine, "orders")} where total in ({{amount}}) order by id`,
        tags: [{ name: "amount", kind: "value", type: "number", ...tag }],
      });
      const options = { reportTimeZone: "UTC", weekStart: 1, now: 0 };
      const rendered = renderNative(
        query({ multiple: true, default: ["2e1", "1.0e2"] }),
        {},
        engine.dialect,
        options,
      );
      expect(idsOf(await engine.raw(rendered.text, rendered.params))).toEqual([2, 5]);
      const params = (value: string) =>
        renderNative(query({ default: value }), {}, engine.dialect, options).params;
      expect(params("9.007199254740993e15")).toEqual(params("9007199254740993"));
      expect(params("9.007199254740993e15")).not.toEqual(params("9007199254740992"));
    }
  });
});
