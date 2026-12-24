import type { TableView, ViewPivot } from "@novi/core";
import { viewProblem } from "@novi/query";
import { makeResult, WindowsFixture } from "@novi/viz/fixtures";
import { expect, it } from "vitest";

const { columns } = makeResult(
  [
    { name: "region", baseType: "string" },
    { name: "day", baseType: "string" },
    { name: "sales", baseType: "integer" },
  ],
  [],
);
const pivot: ViewPivot = {
  by: [{ kind: "value", column: "region" }],
  across: { kind: "value", column: "day" },
  aggregates: [{ name: "revenue", of: { kind: "column", column: "sales", function: "sum" } }],
  totals: { row: true, columns: true },
  maxKeys: 64,
  acrossOrder: "asc",
  sort: [],
};
const cases: [string, TableView][] = [
  ["same axis", { version: 1, sort: [], pivot: { ...pivot, by: [pivot.across] } }],
  [
    "sum of text",
    {
      version: 1,
      sort: [],
      pivot: {
        ...pivot,
        aggregates: [{ name: "total", of: { kind: "column", column: "day", function: "sum" } }],
      },
    },
  ],
  ["ordinary sort", { version: 1, sort: [{ column: "region", direction: "asc" }], pivot }],
  [
    "unknown measure",
    {
      version: 1,
      sort: [],
      pivot: { ...pivot, sort: [{ by: { kind: "total", name: "missing" }, direction: "asc" }] },
    },
  ],
];
it.each(cases)("the fixture and the server both refuse a pivot with %s", (reason, view) => {
  const problem = viewProblem(view, columns);
  expect(problem?.code, reason).toBe("invalid");
  const fixture = new WindowsFixture({ columns, rows: [] });
  expect(() =>
    fixture.answer({
      view,
      window: { part: "across", keys: [], after: null, skip: 0, limit: 64 },
      reading: null,
      fresh: false,
    }),
  ).toThrow(problem?.message);
});
