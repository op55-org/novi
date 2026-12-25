import { call, col, custom, keyMatch, metadataFrom, type Stage } from "@novi/core";
import { drills, joinCondition, joinSides, outputColumns, resolve, scope } from "@novi/query";
import { expect } from "vitest";
import { compile } from "../src/index.ts";
import { isLacking, storedNonFinite } from "./engines/descriptor.ts";
import { DUCKDB } from "./engines/duckdb.ts";
import { POSTGRES } from "./engines/postgres.ts";
import { SQLITE } from "./engines/sqlite.ts";
import { type Engine, forEachEngine, run } from "./engines.ts";
import { nativeTable, tableQuery } from "./fixtures.ts";
import { lookup } from "./key-lookup.ts";
import { info } from "./text-columns.ts";

const groupedId = "0193a000-0000-7000-8000-000000000002";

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
        ...metadataFrom(tables, {
          [groupedId]: { name: "By code", columns: outputColumns(inner) },
        }),
        keyTypes: e.dialect.keyTypes,
      };
      const next = (stage: Stage) => ({
        ...tableQuery(e.id, "refs", stage),
        source: { type: "question" as const, questionId: groupedId },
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
      const message = resolve(via, saved).diagnostics[0]?.message;
      expect.soft(message).toMatch(/before grouping/i);
      expect.soft(message).not.toMatch(/administrator/i);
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

forEachEngine(({ engines, it, descriptor: d }) => {
  it("adding a lookup after grouping preserves the groups and counts", async () => {
    for (const engine of engines) {
      const { schema, types } = d;
      const { keyTypes } = engine.dialect;
      const text = info("code", "string", types.text);
      const asText = !!keyMatch(text, text, keyTypes);
      const code = asText ? text : info("code", "integer", types.integer);
      const [a, b, c] = asText ? (["A", "a", "B"] as const) : ([1, 2, 3] as const);
      const target = { schema, table: "names", column: "code" };
      const field = { ...code, exactGrouping: true as const, foreignKey: target };
      const tables = [
        { schema, name: "sales", displayName: "Sales", columns: [field] },
        {
          schema,
          name: "names",
          displayName: "Names",
          columns: [code, info("label", "integer", types.integer)],
        },
      ];
      const metadata = { ...metadataFrom(tables), keyTypes };
      const type = asText ? types.text : types.integer;
      await engine.create("sales", [["code", type]], [[a], [a], [b], [c]]);
      await engine.create(
        "names",
        [
          ["code", type],
          ["label", types.integer],
        ],
        [
          [a, 11],
          [b, 22],
          [c, 33],
        ],
      );
      for (const counted of [true, false]) {
        const stage: Stage = {
          breakouts: [{ name: "code", expr: col("code") }],
          ...(counted ? { aggregations: [{ name: "n", expr: call("count", []) }] } : {}),
        };
        const columns = [col("code"), ...(counted ? [col("n")] : [])];
        const grouped = resolve(tableQuery(engine.id, "sales", stage), metadata);
        expect(grouped.diagnostics).toEqual([]);
        const saved = {
          ...metadataFrom(tables, {
            [groupedId]: { name: "By code", columns: outputColumns(grouped) },
          }),
          keyTypes,
        };
        const read = async (withLabel: boolean) => {
          const query = {
            ...tableQuery(engine.id, "sales", {
              fields: withLabel ? [...columns, col("label", { via: ["code"] })] : columns,
            }),
            source: { type: "question" as const, questionId: groupedId },
          };
          if (withLabel) {
            expect(scope(query, 0, "fields", saved).some((group) => group.kind === "via")).toBe(
              true,
            );
            expect(
              joinCondition(
                query,
                0,
                { type: "table", schema, table: "names" },
                { metadata: saved },
              ),
            ).toBeDefined();
          }
          const resolved = resolve(query, saved);
          expect(resolved.diagnostics).toEqual([]);
          const { request, decoding } = compile(resolved, engine.dialect, {
            reportTimeZone: "UTC",
            questions: { [groupedId]: { type: "structured", resolved: grouped } },
            weekStart: 1,
          });
          expect(request.text).toMatch(/GROUP BY|DISTINCT/);
          expect(request.text.includes("LEFT JOIN")).toBe(withLabel);
          const rows = await run(engine, request, decoding, {
            reportTimeZone: "UTC",
            sourceTimeZone: "UTC",
          });
          return rows.sort(([x], [y]) => (String(x) < String(y) ? -1 : 1));
        };
        const bare = await read(false);
        const withLabel = await read(true);
        expect(withLabel.map((row) => row.slice(0, -1))).toEqual(bare);
        expect(withLabel).toEqual(
          [
            [a, ...(counted ? [2] : []), 11],
            [c, ...(counted ? [1] : []), 33],
            [b, ...(counted ? [1] : []), 22],
          ].sort(([x], [y]) => (String(x) < String(y) ? -1 : 1)),
        );
      }
    }
  }, 60000);
});

/**
 * A step that groups by a key and, beside it, by a time kept as it is
 * stored. The times are grouped as stored and then once more as they read,
 * so what a later join reads of the key has to come through both.
 */
forEachEngine(({ engines, it, descriptor: d }) => {
  it("joins a grouped key where a time that may read as blank is grouped beside it", async () => {
    const { schema, types, keys, textTypes } = d;
    const uid = isLacking(textTypes)
      ? undefined
      : textTypes.find((each) => /^uuid$/i.test(each.type));
    const [one, two] = uid ? (uid.values as [string, string]) : ["A", "B"];
    const type = uid?.type ?? types.text;
    const at = "2024-01-01 00:00:00";
    const blank = typeof keys.blankCalendar === "string" ? null : keys.blankCalendar[2];
    for (const engine of engines) {
      const { keyTypes } = engine.dialect;
      const key = info("code", "string", type);
      if (!keyMatch(key, key, keyTypes)) continue;
      const target = { schema, table: "labels", column: "code" };
      const tables = [
        {
          schema,
          name: "entries",
          displayName: "Entries",
          columns: [
            { ...key, exactGrouping: true as const, foreignKey: target },
            {
              ...info("stamp", "datetime", keys.clockType ?? types.instant),
              temporalStorage: "instant" as const,
            },
          ],
        },
        {
          schema,
          name: "labels",
          displayName: "Labels",
          columns: [key, info("label", "integer", types.integer)],
        },
      ];
      await engine.create(
        "entries",
        [
          ["code", type],
          ["stamp", keys.clockType ?? types.instant],
        ],
        [
          [one, at],
          [one, at],
          [one, blank],
          [one, null],
          [two, blank],
        ],
      );
      await engine.create(
        "labels",
        [
          ["code", type],
          ["label", types.integer],
        ],
        [
          [one, 11],
          [two, 22],
        ],
      );
      const expected = [
        [one, Date.parse(`${at}Z`), 2, 11],
        [one, null, 2, 11],
        [two, null, 1, 22],
      ];
      const metadata = { ...metadataFrom(tables), keyTypes };
      const labels = { type: "table" as const, schema, table: "labels" };
      const joins = [
        {
          source: labels,
          alias: "l",
          strategy: "left" as const,
          on: call("=", [col("code"), col("code", { join: "l" })]),
        },
      ];
      const shown = [col("code"), col("stamp"), col("n")];
      const joined: Stage = { joins, fields: [...shown, col("label", { join: "l" })] };
      const lookedUp: Stage = { fields: [...shown, col("label", { via: ["code"] })] };
      const same = { custom: [{ name: "same", expr: col("code") }] };
      // With a limit, the first groups may be found another way (`Dialect.keyAbsent`).
      for (const [how, first] of [
        ["the key", { breakouts: [{ name: "code", expr: col("code") }] }],
        ["the key, limited", { breakouts: [{ name: "code", expr: col("code") }], limit: 9 }],
        ["a column of one's own", { ...same, breakouts: [{ name: "code", expr: custom("same") }] }],
      ] as const) {
        const grouped: Stage = {
          ...first,
          breakouts: [...first.breakouts, { name: "stamp", expr: col("stamp") }],
          aggregations: [{ name: "n", expr: call("count", []) }],
        };
        const alone = resolve(tableQuery(engine.id, "entries", grouped), metadata);
        const saved = {
          ...metadataFrom(tables, {
            [groupedId]: { name: "By code", columns: outputColumns(alone) },
          }),
          keyTypes,
        };
        const overSaved = (next: Stage) => ({
          ...tableQuery(engine.id, "entries", next),
          source: { type: "question" as const, questionId: groupedId },
        });
        for (const [form, resolved] of [
          [
            "joined, a step later",
            resolve(tableQuery(engine.id, "entries", grouped, joined), metadata),
          ],
          ["joined to a saved question", resolve(overSaved(joined), saved)],
          ["looked up from a saved question", resolve(overSaved(lookedUp), saved)],
        ] as const) {
          const label = `${engine.name}, ${how}, ${form}`;
          expect(resolved.diagnostics, label).toEqual([]);
          const { request, decoding } = compile(resolved, engine.dialect, {
            reportTimeZone: "UTC",
            questions: { [groupedId]: { type: "structured", resolved: alone } },
            weekStart: 1,
          });
          const rows = await run(engine, request, decoding, {
            reportTimeZone: "UTC",
            sourceTimeZone: "UTC",
          });
          expect
            .soft(
              rows.sort((a, b) => Number(a[3]) - Number(b[3]) || Number(b[1]) - Number(a[1])),
              label,
            )
            .toEqual(expected);
        }
      }
    }
  }, 60_000);

  it("keeps one blank group where the time is itself what a later join reads", async () => {
    const { schema, types, keys } = d;
    const blank = typeof keys.blankCalendar === "string" ? null : keys.blankCalendar[0];
    const day = { ...info("day", "date", types.date), temporalStorage: "date" as const };
    for (const engine of engines) {
      const { keyTypes } = engine.dialect;
      if (!keyMatch(day, day, keyTypes)) continue;
      const metadata = {
        ...metadataFrom([
          {
            schema,
            name: "facts",
            displayName: "Facts",
            columns: [info("id", "integer", types.integer), day],
          },
          {
            schema,
            name: "days",
            displayName: "Days",
            columns: [day, info("label", "integer", types.integer)],
          },
        ]),
        keyTypes,
      };
      await engine.create(
        "facts",
        [
          ["id", types.integer],
          ["day", types.date],
        ],
        [
          [1, "2024-01-01"],
          [2, "2024-01-01"],
          [3, blank],
          [4, null],
        ],
      );
      await engine.create(
        "days",
        [
          ["day", types.date],
          ["label", types.integer],
        ],
        [["2024-01-01", 11]],
      );
      const joined: Stage = {
        joins: [
          {
            source: { type: "table", schema, table: "days" },
            alias: "d",
            strategy: "left",
            on: call("=", [col("day"), col("day", { join: "d" })]),
          },
        ],
        fields: [col("day"), col("n"), col("label", { join: "d" })],
      };
      const passed: Stage = { fields: [col("id"), col("day")] };
      // Groups of groups merge a count, and not an average.
      for (const [measure, sizes] of [
        [call("count", []), [2, 2]],
        [call("avg", [col("id")]), [1.5, 3.5]],
      ] as const) {
        const aggregations = [{ name: "n", expr: measure }];
        const grouped: Stage = { breakouts: [{ name: "day", expr: col("day") }], aggregations };
        const renamed: Stage = {
          custom: [{ name: "same", expr: col("day") }],
          breakouts: [{ name: "day", expr: custom("same") }],
          aggregations,
        };
        for (const [before, by, limited] of [
          [[], grouped, {}],
          [[passed], grouped, {}],
          [[passed], renamed, {}],
          [[], grouped, { limit: 9 }],
          [[passed], grouped, { limit: 9 }],
        ] as const) {
          const label = `${engine.name}, ${measure.fn}, ${before.length} steps before${by === renamed ? ", renamed" : ""}, ${JSON.stringify(limited)}`;
          const resolved = resolve(
            tableQuery(engine.id, "facts", ...before, { ...by, ...limited }, joined),
            metadata,
          );
          // Where grouping can bring two spellings of a day together, a later join is refused.
          const [refused] = resolved.diagnostics;
          if (refused !== undefined) {
            expect(refused.message, label).toMatch(/cannot be matched exactly/);
            continue;
          }
          const { request, decoding } = compile(resolved, engine.dialect, {
            reportTimeZone: "UTC",
            weekStart: 1,
          });
          const zones = { reportTimeZone: "UTC", sourceTimeZone: "UTC" };
          const rows = await run(engine, request, decoding, zones);
          expect
            .soft(
              rows.sort((a, b) => Number(b[0]) - Number(a[0])),
              label,
            )
            .toEqual([
              [Date.UTC(2024, 0, 1), sizes[0], 11],
              [null, sizes[1], null],
            ]);
        }
      }
    }
  }, 60_000);
});

/** A double that is not finite reads as missing, and is grouped with what is. */
forEachEngine(({ engines, it, descriptor: d }) => {
  it("keeps one group of missing numbers where a later join reads a double grouped before", async (context) => {
    const { schema, types } = d;
    const nonFinite = storedNonFinite(d);
    if (nonFinite.length === 0) return context.skip("Its tables hold no double that is not finite");
    const size = info("size", "float", types.double);
    const joined: Stage = {
      joins: [
        {
          source: { type: "table", schema, table: "sizes" },
          alias: "s",
          strategy: "left",
          on: call("=", [col("size"), col("size", { join: "s" })]),
        },
      ],
      fields: [col("size"), col("n"), col("label", { join: "s" })],
    };
    const aggregations = [{ name: "n", expr: call("count", []) }];
    const passed: Stage = { fields: [col("size")] };
    const grouped: Stage = { breakouts: [{ name: "size", expr: col("size") }], aggregations };
    const renamed: Stage = {
      custom: [{ name: "same", expr: col("size") }],
      breakouts: [{ name: "size", expr: custom("same") }],
      aggregations,
    };
    for (const engine of engines) {
      const { keyTypes } = engine.dialect;
      if (!keyMatch(size, size, keyTypes)) continue;
      const columns = (label: string) => [info(label, "integer", types.integer), size];
      const metadata = {
        ...metadataFrom([
          { schema, name: "measured", displayName: "Measured", columns: columns("id") },
          { schema, name: "sizes", displayName: "Sizes", columns: columns("label") },
        ]),
        keyTypes,
      };
      const make = (table: string, first: string, rows: unknown[][]) =>
        engine.create(
          table,
          [
            [first, types.integer],
            ["size", types.double],
          ],
          rows as never,
        );
      await make("measured", "id", [
        [1, 1.5],
        [2, 1.5],
        [3, null],
      ]);
      await make("sizes", "label", [[11, 1.5]]);
      for (const [index, value] of nonFinite.entries())
        await engine.raw(
          `INSERT INTO ${nativeTable(engine, "measured")} VALUES (${index + 4}, ${value})`,
          [],
        );
      for (const stages of [
        [grouped, joined],
        [passed, grouped, joined],
        [passed, renamed, joined],
      ]) {
        const resolved = resolve(tableQuery(engine.id, "measured", ...stages), metadata);
        expect(resolved.diagnostics).toEqual([]);
        const { request, decoding } = compile(resolved, engine.dialect, {
          reportTimeZone: "UTC",
          weekStart: 1,
        });
        const zones = { reportTimeZone: "UTC", sourceTimeZone: "UTC" };
        const rows = await run(engine, request, decoding, zones);
        expect
          .soft(
            rows.sort((a, b) => Number(b[0]) - Number(a[0])),
            `${engine.name}, ${stages.length} steps`,
          )
          .toEqual([
            [1.5, 2, 11],
            [null, 1 + nonFinite.length, null],
          ]);
      }
    }
  }, 60_000);
});
