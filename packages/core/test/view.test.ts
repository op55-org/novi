import { describe, expect, it } from "vitest";
import {
  TABLE_VIEW_VERSION,
  tableViewSchema,
  VIEW_WINDOW_MAX_ROWS,
  viewAggregates,
  viewColumnProblem,
  viewWindowAnswerSchema,
  viewWindowSchema,
} from "../src/index.ts";

const view = {
  version: TABLE_VIEW_VERSION,
  sort: [{ column: "amount", direction: "desc" }],
  groups: {
    by: [{ kind: "value", column: "category" }],
    aggregates: [
      { name: "rows", of: { kind: "rows" } },
      { name: "total", of: { kind: "column", function: "sum", column: "amount" } },
    ],
    sort: [{ by: { kind: "aggregate", name: "total" }, direction: "desc" }],
  },
  totals: [{ name: "sum", of: { kind: "column", function: "sum", column: "amount" } }],
};

describe("a table view", () => {
  it("is read with its sort, groups, and totals", () => {
    expect(tableViewSchema.parse(view)).toEqual(view);
  });

  it("refuses a version it does not know", () => {
    expect(tableViewSchema.safeParse({ ...view, version: 2 }).success).toBe(false);
  });

  it("refuses a grouping of a kind not yet built", () => {
    const bucket = { kind: "bucket", column: "placed", unit: "month" };
    const groups = { ...view.groups, by: [bucket] };
    expect(tableViewSchema.safeParse({ ...view, groups }).success).toBe(false);
  });

  it("refuses an aggregate name Novi would not make", () => {
    const totals = [{ name: "sum of amount", of: { kind: "rows" } }];
    expect(tableViewSchema.safeParse({ ...view, totals }).success).toBe(false);
  });

  it("refuses what it does not describe", () => {
    expect(tableViewSchema.safeParse({ ...view, filter: [] }).success).toBe(false);
  });
});

describe("a window", () => {
  const rows = { part: "rows", parent: [], after: null, skip: 0, limit: 1000 };

  it("is rows or groups from a place, or totals", () => {
    expect(viewWindowSchema.parse(rows)).toEqual(rows);
    const groups = { ...rows, part: "groups", parent: ["c42", null], after: "sealed" };
    expect(viewWindowSchema.parse(groups)).toEqual(groups);
    expect(viewWindowSchema.parse({ part: "totals" })).toEqual({ part: "totals" });
  });

  it("holds at most the most rows a window may", () => {
    expect(viewWindowSchema.safeParse({ ...rows, limit: VIEW_WINDOW_MAX_ROWS }).success).toBe(true);
    expect(viewWindowSchema.safeParse({ ...rows, limit: VIEW_WINDOW_MAX_ROWS + 1 }).success).toBe(
      false,
    );
    expect(viewWindowSchema.safeParse({ ...rows, limit: 0 }).success).toBe(false);
    expect(viewWindowSchema.safeParse({ ...rows, skip: -1 }).success).toBe(false);
  });

  it("is answered with its rows, whether more follow, and where the next starts", () => {
    const answer = {
      reading: {
        token: "sealed",
        startedAt: "2026-12-11T15:04:00.000Z",
        estimate: 1.2e9,
        maxSkip: 100_000,
      },
      result: {
        version: 1,
        runId: "run",
        timeZone: "UTC",
        columns: [
          {
            name: "category",
            displayName: "Category",
            baseType: "string",
            kind: "breakout",
            role: "dimension",
            encoding: "string",
          },
        ],
        data: [["c00", "c01"]],
        rowCount: 2,
        truncated: false,
        durationMs: 3,
        computedAt: "2026-12-11T15:04:00.000Z",
        fromCache: false,
      },
      more: true,
      next: "sealed-place",
      groups: { rows: [500_000, 499_000], children: [500_000, 499_000] },
    };
    expect(viewWindowAnswerSchema.parse(answer)).toEqual(answer);
  });
});

it("takes the one value of any column a view sorts, whatever its name can carry", () => {
  const of = (baseType: Parameters<typeof viewAggregates>[1]["baseType"], name = "c") =>
    viewAggregates("only", { baseType, name, kind: "raw" });
  for (const type of [
    "string",
    "boolean",
    "integer",
    "decimal",
    "float",
    "date",
    "datetime",
  ] as const)
    expect(of(type), type).toBe(true);
  for (const type of ["json", "unknown"] as const) expect(of(type), type).toBe(false);
  expect(of("string", "")).toBe(false);
});

it("reads a bounded pivot alongside existing views and refuses unknown groupings, totals and windows", () => {
  const pivot = {
    by: [{ kind: "value", column: "customer" }],
    across: { kind: "value", column: "region" },
    aggregates: [{ name: "amount", of: { kind: "column", column: "amount", function: "only" } }],
    totals: { row: false, columns: false },
    sort: [{ by: { kind: "cell", name: "amount", across: null }, direction: "asc" }],
    maxKeys: 1024,
    acrossOrder: "desc",
  };
  const stored = { version: 1, sort: [], pivot };
  expect(tableViewSchema.parse(stored)).toEqual(stored);
  for (const bad of [
    { maxKeys: 1025 },
    { by: [...pivot.by, ...pivot.by] },
    { across: { kind: "bin", column: "region" } },
    { aggregates: Array(7).fill(pivot.aggregates[0]) },
    { totals: true },
  ]) {
    expect(tableViewSchema.safeParse({ ...stored, pivot: { ...pivot, ...bad } }).success).toBe(
      false,
    );
  }
  const keys = [null, "", "9007199254740993"];
  const page = { skip: 0, limit: 100, after: null };
  const reads = (window: object) => viewWindowSchema.safeParse(window);
  for (const window of [
    { part: "pivot", keys, past: "a", ...page },
    { part: "cells", keys, last: true, rows: keys },
  ]) {
    expect(reads(window).data).toEqual(window);
    expect(reads({ ...window, keys: Array(65).fill(null) }).success).toBe(false);
    // What travels with every window is bounded in all, and said so that a person can act on it.
    const long = Array(64).fill("k".repeat(4096));
    expect(reads({ ...window, keys: long }).success).toBe(true);
    expect(reads({ ...window, keys: [...long.slice(1), `${long[0]}k`] }).error?.issues).toEqual([
      expect.objectContaining({ message: expect.stringMatching(/^The headings.*filter it\.$/) }),
    ]);
  }
  expect(reads({ part: "cells", keys, rows: Array(513).fill(null) }).success).toBe(false);
  expect(reads({ part: "cells", keys, rows: ["d".repeat(256 * 1024 + 1)] }).success).toBe(false);
});

it("counts a pivot's columns as the page's own pivot does, the totals' too", () => {
  const columns = (["down", "across", "n"] as const).map((name) => ({
    name,
    displayName: name,
    baseType: name === "n" ? ("integer" as const) : ("string" as const),
    kind: "raw" as const,
    role: "dimension" as const,
  }));
  const problem = (maxKeys: number, measures: number, total: boolean) =>
    viewColumnProblem(
      {
        version: 1,
        sort: [],
        pivot: {
          by: [{ kind: "value", column: "down" }],
          across: { kind: "value", column: "across" },
          aggregates: Array.from({ length: measures }, (_, i) => ({
            name: `m${i}`,
            of: { kind: "column", column: "n", function: "sum" },
          })),
          totals: { row: true, columns: total },
          sort: [],
          maxKeys,
          acrossOrder: "asc",
        },
      },
      columns,
    );
  for (const [kept, measures, total] of [
    [1024, 1, false],
    [1023, 1, true],
    [170, 6, false],
    [169, 6, true],
  ] as const) {
    expect(problem(kept, measures, total)).toBeNull();
    if (kept < 1024) expect(problem(kept + 1, measures, total)).toMatch(/1,024 columns/);
  }
});
