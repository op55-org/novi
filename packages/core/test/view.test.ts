import { describe, expect, it } from "vitest";
import {
  TABLE_VIEW_VERSION,
  tableViewSchema,
  VIEW_WINDOW_MAX_ROWS,
  viewAggregates,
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
    aggregates: [{ name: "amount", of: { kind: "column", function: "only", column: "amount" } }],
    totals: { row: false, columns: false },
    sort: [{ by: { kind: "cell", name: "amount", across: null }, direction: "asc" }],
    maxKeys: 64,
    acrossOrder: "desc",
  };
  const stored = { version: 1, sort: [], pivot };
  expect(tableViewSchema.parse(stored)).toEqual(stored);
  for (const bad of [
    { maxKeys: 65 },
    { by: [...pivot.by, ...pivot.by] },
    { across: { kind: "bin", column: "region" } },
    { aggregates: Array(7).fill(pivot.aggregates[0]) },
    { totals: true },
  ]) {
    expect(tableViewSchema.safeParse({ ...stored, pivot: { ...pivot, ...bad } }).success).toBe(
      false,
    );
  }
  for (const part of ["across", "pivot"]) {
    const page = { part, keys: [null, "", "9007199254740993"], skip: 0, limit: 100, after: null };
    expect(viewWindowSchema.parse(page)).toEqual(page);
    expect(viewWindowSchema.safeParse({ ...page, keys: Array(65).fill(null) }).success).toBe(false);
  }
});
