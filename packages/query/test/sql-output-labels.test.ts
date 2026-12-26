import {
  call,
  col,
  columnExprSchema,
  lit,
  metadataFrom,
  type QueryColumn,
  type StructuredQuery,
} from "@novi/core";
import { expect, it } from "vitest";
import {
  formulaColumns,
  parseFormula,
  printFormula,
  resolve,
  scope,
  sentence,
  suggestName,
} from "../src/index.ts";
import { ordersQuery, QUESTION } from "./fixtures.ts";

const source = { type: "question" as const, questionId: QUESTION };
const previous = `__novi_${"a".repeat(64)}`;
const key = `__novi_${"b".repeat(32)}_${"c".repeat(32)}_amount`;
const metadata = (...labels: string[]) =>
  metadataFrom([], {
    [QUESTION]: {
      name: "Activity",
      columns: labels.map(
        (displayName, i): QueryColumn => ({
          name: `field_${i}`,
          displayName,
          reportedName: displayName,
          kind: "raw",
          role: "measure",
          baseType: "integer",
        }),
      ),
    },
  });
const measure = (name: string): StructuredQuery => ({
  ...ordersQuery({ aggregations: [{ name: "total", expr: call("sum", [col(name)]) }] }),
  source,
});

it("keeps a long joined name usable and distinguishes outputs after the last common character", () => {
  const names = ["a", "b"].map((last) => "x".repeat(254) + last);
  const alias = "report".repeat(10);
  const info = metadataFrom([], {
    [QUESTION]: {
      name: "Amounts",
      columns: names.map(
        (name): QueryColumn => ({
          name,
          displayName: "Amount",
          kind: "raw",
          baseType: "integer",
          role: "measure",
        }),
      ),
    },
  });
  const joined = (keys: string[]) =>
    resolve(
      {
        ...ordersQuery({
          joins: [{ alias, source, strategy: "inner", on: lit(true) }],
          fields: keys.map((name) => col(name, { join: alias })),
        }),
        source,
      },
      info,
    );
  const result = joined(names);
  expect(result.diagnostics).toEqual([]);
  const outputs = result.stages[0]?.outputs.map((o) => o.name) ?? [];
  expect(new Set(outputs).size).toBe(2);
  for (const name of outputs) expect(columnExprSchema.safeParse(col(name)).success).toBe(true);
  expect(joined(names.toReversed()).stages[0]?.outputs.map((o) => o.name)).toEqual(
    outputs.toReversed(),
  );
});

it("uses the output position for repeated choices without taking a real label", () => {
  const info = metadata(
    ...Array.from({ length: 23 }, (_, i) => (i === 0 ? "amount, 2nd" : "amount")),
  );
  const choices = scope(measure("field_1"), 0, "aggregations", info).flatMap((g) =>
    g.columns.map((c) => c.label),
  );
  expect(new Set(choices).size).toBe(23);
  expect(choices[0]).toBe("amount, 2nd");
  expect(choices[1]).toContain("amount, 2nd");
  expect(choices.slice(10, 13)).toEqual(["amount, 11th", "amount, 12th", "amount, 13th"]);
  expect(choices.slice(-3)).toEqual(["amount, 21st", "amount, 22nd", "amount, 23rd"]);
});

it("offers the single surviving label in words, without selecting it", () => {
  const info = metadata("amount", "refunds");
  for (const name of [key, "amount"]) {
    const part = sentence(measure(name), info).find((p) => p.kind === "measure");
    expect.soft(part?.text).toBe("Sum of amount (missing)");
    expect.soft(part?.diagnostics[0]?.message).toMatch(/amount.*missing.*choose.*“amount”/i);
    expect(part?.severity).toBe("error");
    const columns = formulaColumns(
      measure(name),
      { stage: 0, clause: "aggregations" },
      { metadata: info },
    );
    const written = printFormula(col(name), columns);
    expect.soft(written).toMatch(/missing/i);
    expect.soft(parseFormula(written, columns).expr).toBeUndefined();
  }
});

it("keeps an unavailable key out of joins and formulas, even when a real label looks like a missing column", () => {
  const info = metadata("amount (missing)", "missing column");
  for (const name of [key, previous, `orders__${key}`]) {
    const query = {
      ...ordersQuery({
        joins: [{ alias: "j", source, strategy: "inner", on: lit(true) }],
        fields: [col(name, { join: "j" })],
      }),
      source,
    };
    const diagnostics = resolve(query, info).diagnostics;
    expect.soft(diagnostics[0]?.message).toMatch(/missing.*choose/i);
    expect.soft(diagnostics[0]?.message).not.toContain("__novi");
    expect
      .soft(
        sentence(measure(name), info)
          .map((p) => p.text)
          .join(" "),
      )
      .not.toMatch(/novi|a{16}|b{16}/i);
    const columns = formulaColumns(
      measure(name),
      { stage: 0, clause: "aggregations" },
      { metadata: info },
    );
    const written = printFormula(col(name), columns);
    expect.soft(written).not.toContain("__novi");
    expect.soft(written).toMatch(/missing/i);
    expect(parseFormula(written, columns).expr).toBeUndefined();
    expect.soft(suggestName(call("sum", [col(name)]))).not.toMatch(/novi|a{16}|b{16}/i);
  }
});
