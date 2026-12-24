import type { TableView, ViewPivot } from "@novi/core";
import { viewProblem } from "@novi/query";
import { makeResult, WindowsFixture } from "@novi/viz/fixtures";
import { expect, it } from "vitest";
import { keptView } from "../../src/features/visualization/keptView.ts";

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

it.each([
  ["a first loss", ["lost 1"], false],
  ["a loss heard from the card and its expanded view", ["lost 1", "lost 1"], false],
  ["the retry that loses too", ["lost 1", "lost 2"], true],
  ["a retry heard twice", ["lost 1", "lost 2", "lost 2"], true],
  ["a loss after a reading that drew", ["lost 1", "drew 2", "lost 3"], false],
  ["a loss of the reading that drew", ["lost 1", "drew 2", "lost 2"], false],
  [
    "three losses, a reading drawn after each",
    ["lost 1", "drew 2", "lost 2", "drew 3", "lost 3"],
    false,
  ],
  ["the retry of a second loss", ["lost 1", "drew 2", "lost 2", "lost 3"], true],
  ["the lost reading's own rows, drawn before", ["lost 1", "drew 1", "lost 2"], true],
])("blames a pivot's headings, or not, after %s", (_, told, blamed) => {
  const kept = keptView();
  let run = "";
  for (const each of told) {
    const [what, of = ""] = each.split(" ");
    run = of;
    if (what === "drew") kept.drew("axes", of);
    else kept.lost("axes", of);
  }
  expect(kept.bounded("axes", run)).toBe(blamed);
  // Nor is another pivot's heading blamed, nor another answer's.
  expect(kept.bounded("other axes", run)).toBe(false);
  expect(kept.bounded("axes", "later")).toBe(false);
});
