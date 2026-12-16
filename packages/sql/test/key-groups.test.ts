import { call, col, metadataFrom, type Stage } from "@novi/core";
import { drills, joinCondition, joinSides, outputColumns, resolve, scope } from "@novi/query";
import { expect } from "vitest";
import { compile } from "../src/index.ts";
import { DUCKDB } from "./engines/duckdb.ts";
import { POSTGRES } from "./engines/postgres.ts";
import { SQLITE } from "./engines/sqlite.ts";
import { type Engine, forEachEngine } from "./engines.ts";
import { nativeTable, tableQuery } from "./fixtures.ts";
import { lookup } from "./key-lookup.ts";
import { info } from "./text-columns.ts";

async function checkGroups(e: Engine, fold: string, folds: boolean, collate?: () => Promise<void>) {
  const { schema, types } = e.descriptor;
  await e.create(
    "refs",
    [
      ["id", types.integer],
      ["ref", fold],
    ],
    [
      [1, "A"],
      [2, "a"],
      [3, "B"],
    ],
  );
  await e.create(
    "targets",
    [
      ["label", types.integer],
      ["code", fold],
    ],
    [
      [11, "A"],
      [22, "a"],
      [33, "B"],
    ],
  );
  try {
    await collate?.();
    const direct = lookup(e, "string", types.text);
    const rows = await e.raw(direct.text, direct.params, direct.kinds);
    expect(rows.map((r) => r.map(Number)).sort()).toEqual([
      [1, 11],
      [2, 22],
      [3, 33],
    ]);
    const field = {
      ...info("ref", "string", types.text),
      foreignKey: { schema, table: "targets", column: "code" },
    };
    const tables = [
      { schema, name: "refs", displayName: "Refs", columns: [field] },
      {
        schema,
        name: "targets",
        displayName: "Targets",
        columns: [info("label", "integer", types.integer), info("code", "string", types.text)],
      },
    ];
    const options = { reportTimeZone: "UTC", weekStart: 1 as const };
    const metadata = { ...metadataFrom(tables), keyTypes: e.dialect.keyTypes };
    const only = { breakouts: [{ name: "ref", expr: col("ref") }] };
    const counted = { ...only, aggregations: [{ name: "total", expr: call("count", []) }] };
    for (const stages of [
      [counted],
      [only],
      [only, counted],
      [counted, { fields: [col("ref")] }],
    ]) {
      const inner = resolve(tableQuery(e.id, "refs", ...stages), metadata);
      const { request } = compile(inner, e.dialect, options);
      expect(request.text).toMatch(/GROUP BY|DISTINCT/);
      const groups = await e.raw(request.text, request.params, request.kinds);
      if (folds) {
        expect(groups).toHaveLength(2);
        if (stages.length === 1 && stages[0] === counted)
          expect(groups.map((row) => Number(row[1])).sort()).toEqual([1, 2]);
      }
      const saved = {
        ...metadataFrom(tables, { saved: { name: "By code", columns: outputColumns(inner) } }),
        keyTypes: e.dialect.keyTypes,
      };
      const next = (stage: Stage) => ({
        ...tableQuery(e.id, "refs", stage),
        source: { type: "question" as const, questionId: "saved" },
      });
      const target = { type: "table" as const, schema, table: "targets" };
      const via = next({ fields: [col("ref"), col("label", { via: ["ref"] })] });
      const join = next({
        joins: [
          {
            source: target,
            alias: "t",
            strategy: "left",
            on: call("=", [col("ref"), col("code", { join: "t" })]),
          },
        ],
      });
      expect.soft(scope(via, 0, "fields", saved).some((g) => g.kind === "via")).toBe(false);
      expect.soft(joinCondition(via, 0, target, { metadata: saved })).toBeUndefined();
      const sides = joinSides(join, 0, { index: 0 }, { metadata: saved });
      const left = sides?.left[0]?.columns[0],
        right = sides?.right.find((c) => c.name === "code");
      if (!left || !right) throw Error("missing sides");
      expect.soft(sides?.fits(left, right)).toBe(false);
      for (const query of [via, join]) {
        expect.soft(resolve(query, saved).diagnostics[0]?.message).toMatch(/exactly/);
        expect
          .soft(drills(query, [{ column: "ref", value: "A" }], saved).filter((d) => d.query))
          .toEqual([]);
      }
    }
  } finally {
    for (const name of ["refs", "targets"]) await e.raw(`DROP TABLE ${nativeTable(e, name)}`, []);
  }
}
forEachEngine(
  ({ engines, it }) => {
    it("ends the link when a NOCASE grouping can combine codes", async () => {
      for (const e of engines) {
        const fold = e.descriptor.keys.folded;
        if (!fold) throw Error("missing folding collation");
        await checkGroups(e, fold, true);
      }
    });
  },
  { of: [SQLITE, DUCKDB] },
);

forEachEngine(
  ({ engines, it }) => {
    it("ends the link when an ICU grouping can combine codes", async (ctx) => {
      for (const e of engines) {
        if (!(await e.raw("SELECT 1 FROM pg_collation WHERE collprovider='i' LIMIT 1", [])).length)
          return ctx.skip("no ICU");
        await e.raw(
          "CREATE COLLATION folded (provider=icu,locale='und-u-ks-level1',deterministic=false)",
          [],
        );
        try {
          await checkGroups(e, "text", !e.inProcess, async () => {
            await e.raw("ALTER TABLE refs ALTER COLUMN ref TYPE text COLLATE folded", []);
            await e.raw("ALTER TABLE targets ALTER COLUMN code TYPE text COLLATE folded", []);
          });
        } finally {
          await e.raw("DROP COLLATION folded", []);
        }
      }
    });
  },
  { of: [POSTGRES] },
);
