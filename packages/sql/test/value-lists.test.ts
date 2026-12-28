import {
  call,
  col,
  lit,
  metadataFrom,
  type RelationInfo,
  type Stage,
  type StructuredQuery,
} from "@novi/core";
import { resolve } from "@novi/query";
import { beforeAll, describe, expect, it as unit } from "vitest";
import { type CompileOptions, compile, type Dialect, postgres } from "../src/index.ts";
import { DESCRIPTORS } from "./engines/index.ts";
import { POSTGRES } from "./engines/postgres.ts";
import { forEachEngine, run, type Value } from "./engines.ts";
import { DATASOURCE, describedColumn } from "./fixtures.ts";
import { between, mulberry32, pick } from "./random.ts";

/**
 * A list of values to filter by, on an engine that reads the whole table
 * before `SELECT DISTINCT` gives its first (`Dialect.valuesLook`): the
 * values of the first rows it comes to where they are enough, else the
 * list as every engine is asked for it.
 */

const notes = (rowEstimate: number | null, name: string): RelationInfo => ({
  schema: "public",
  name,
  displayName: "Notes",
  rowEstimate,
  columns: [
    describedColumn("id", "integer", "int8"),
    describedColumn("word", "string", null),
    describedColumn("team", "integer", "int8"),
    {
      ...describedColumn("above", "integer", "int8"),
      foreignKey: { schema: "public", table: "notes", column: "id" },
    },
  ],
});

/** Far more rows than any look takes. */
const LARGE = 1e9;
const present = call("not-null", [col("word")]);
const holding = (text: string, caseSensitive = false) =>
  call("contains", [col("word"), lit(text)], { caseSensitive });
const listed: Stage = { filters: [present], breakouts: [{ name: "value", expr: col("word") }] };

interface Asked {
  stages?: Stage[];
  estimate?: number | null;
  table?: string;
  options?: Partial<CompileOptions>;
}

function written(dialect: Dialect, { stages = [], estimate = LARGE, options, ...asked }: Asked) {
  const table = notes(estimate, asked.table ?? "notes");
  const query: StructuredQuery = {
    type: "structured",
    version: 1,
    datasourceId: DATASOURCE,
    source: { type: "table", schema: table.schema, table: table.name },
    stages,
  };
  const resolved = resolve(query, metadataFrom([table]));
  expect(resolved.diagnostics).toEqual([]);
  return compile(resolved, dialect, {
    reportTimeZone: "UTC",
    weekStart: 1,
    choices: true,
    ...options,
  });
}

/** `dialect` as it is without a look, which writes every list as other engines' are. */
const plain = (dialect: Dialect): Dialect => ({ ...dialect, valuesLook: undefined });

describe("a list of values is looked for in a large table's first rows", () => {
  unit("which its search is asked of, and which are read for that column alone", () => {
    const { text, params } = written(postgres, {
      stages: [{ ...listed, filters: [present, holding("7", true)], limit: 21 }],
    }).request;
    expect(text).toBe(
      [
        'WITH g1 AS (SELECT DISTINCT t0."word" AS c0',
        'FROM (SELECT "word"',
        'FROM "public"."notes"',
        "LIMIT 50000) AS t0",
        `WHERE (t0."word" IS NOT NULL) AND (t0."word" LIKE CAST($1 AS text) ESCAPE '!')`,
        "LIMIT 21)",
        "SELECT c0 FROM g1 WHERE (SELECT COUNT(*) FROM g1) >= 21",
        "UNION ALL",
        'SELECT c0 FROM (SELECT DISTINCT t0."word" AS c0',
        'FROM "public"."notes" AS t0',
        `WHERE (t0."word" IS NOT NULL) AND (t0."word" LIKE CAST($1 AS text) ESCAPE '!')`,
        "LIMIT 21) AS t2 WHERE (SELECT COUNT(*) FROM g1) < 21",
      ].join("\n"),
    );
    expect(params).toEqual(["%7%"]);
  });

  unit("a number's too, searched as text", () => {
    const number = call("contains", [call("to-text", [col("team")]), lit("9")]);
    const stage: Stage = {
      filters: [call("not-null", [col("team")]), number],
      breakouts: [{ name: "value", expr: col("team") }],
      limit: 21,
    };
    expect(written(postgres, { stages: [stage] }).request.text).toContain("LIMIT 50000");
  });

  const limited = { ...listed, limit: 21 };
  const elsewhere: [string, Asked][] = [
    ["a question's own values", { stages: [limited], options: { choices: undefined } }],
    ["a table of few rows", { stages: [limited], estimate: 60_000 }],
    ["a view, or a table nobody counted", { stages: [limited], estimate: null }],
    [
      "values in an order",
      {
        stages: [
          { ...limited, orderBy: [{ by: { type: "output", name: "value" }, direction: "asc" }] },
        ],
      },
    ],
    [
      "values beside others",
      {
        stages: [
          {
            ...limited,
            breakouts: [
              { name: "a", expr: col("word") },
              { name: "b", expr: col("team") },
            ],
          },
        ],
      },
    ],
    [
      "values computed from a column",
      {
        stages: [
          { ...limited, breakouts: [{ name: "value", expr: call("lower", [col("word")]) }] },
        ],
      },
    ],
    [
      "values of another table's rows",
      { stages: [{ ...limited, filters: [call("=", [col("team", { via: ["above"] }), lit(1)])] }] },
    ],
    ["values of a later step", { stages: [{ fields: [col("word")], limit: 100 }, limited] }],
    // Conditions the engine may leave partitions, or most of an index, unread by.
    [
      "the values a row policy lets a person see",
      { stages: [limited], options: { rowPolicy: () => call("=", [col("team"), lit(7)]) } },
    ],
    [
      "the values another filter leaves",
      { stages: [{ ...limited, filters: [present, call("=", [col("team"), lit(7)])] }] },
    ],
    [
      "values compared with one",
      { stages: [{ ...limited, filters: [present, call(">", [col("word"), lit("m")])] }] },
    ],
    [
      "values something made from them is there for",
      { stages: [{ ...limited, filters: [call("not-null", [call("lower", [col("word")])])] }] },
    ],
  ];
  unit.each(elsewhere)("and not for %s", (_, asked) => {
    expect(written(postgres, asked).request).toEqual(written(plain(postgres), asked).request);
  });
});

forEachEngine(
  ({ engines, it }) => {
    const words = ["", " ", "a", "A", "ab", "Ab ", "b", "ba", "ß", "aab", "zz", "%", "_"];
    /** A table for each seed: 400 rows, the last seed's of many words, the others' in long runs of one. */
    const tables = [11, 12, 13].map((seed) => {
      const random = mulberry32(seed);
      const run = between(random, 30, 60);
      const rows = Array.from({ length: 400 }, (_, id) => {
        const word =
          seed === 13
            ? `${pick(random, words)}${between(random, 1, 200)}`
            : (words[Math.floor(id / run)] ?? null);
        return [id, random() < 0.2 ? null : word];
      });
      return { name: `notes_${seed}`, random, rows };
    });

    beforeAll(async () => {
      for (const engine of engines) {
        const { text, integer } = engine.descriptor.types;
        const columns: [string, string][] = [
          ["id", integer],
          ["word", text],
        ];
        for (const { name, rows } of tables) await engine.create(name, columns, rows);
      }
    });

    it("gives a whole list whole, and any values of a longer one, however few rows it looks at", async () => {
      for (const engine of engines) {
        const listOf = async (dialect: Dialect, asked: Asked): Promise<Value[]> => {
          const { request, decoding } = written(dialect, asked);
          const zones = { reportTimeZone: "UTC", sourceTimeZone: "UTC" };
          return (await run(engine, request, decoding, zones)).map(([value]) => value ?? null);
        };
        for (const { name, random } of tables) {
          for (let round = 0; round < 40; round++) {
            const filters = [
              // A list of a filter leaves missing values out; one that does not counts them too.
              ...(random() < 0.8 ? [present] : []),
              ...(random() < 0.5 ? [holding(pick(random, ["a", "b", "z", "1", "%", "none"]))] : []),
            ];
            const limit = between(random, 1, 16);
            const valuesLook = between(random, 1, 120);
            const asked = (most: number): Asked => ({
              table: name,
              stages: [{ ...listed, filters, limit: most }],
            });
            const every = await listOf(plain(engine.dialect), asked(1_000));
            const found = await listOf({ ...engine.dialect, valuesLook }, asked(limit));
            const which = JSON.stringify({ name, round, limit, valuesLook, filters });
            expect(new Set(found).size, which).toBe(Math.min(limit, every.length));
            expect(found, which).toHaveLength(Math.min(limit, every.length));
            expect(every, which).toEqual(expect.arrayContaining(found));
          }
        }
      }
    });
  },
  { of: DESCRIPTORS.filter((each) => each.dialect.valuesLook !== undefined), every: true },
);

forEachEngine(
  ({ engines, it }) => {
    it("reads no more of the table than the look, or the look and the table once", async () => {
      interface Node {
        "Relation Name"?: string;
        "Actual Rows": number;
        "Actual Loops": number;
        "Rows Removed by Filter"?: number;
        Plans?: Node[];
      }
      /** How many rows each scan that ran read of its table. */
      const reads = (node: Node): number[] => [
        ...(node["Relation Name"] !== undefined && node["Actual Loops"] > 0
          ? [node["Actual Rows"] + (node["Rows Removed by Filter"] ?? 0)]
          : []),
        ...(node.Plans ?? []).flatMap(reads),
      ];
      const rows = Array.from({ length: 400 }, (_, id) => [id, `word ${id}`]);
      for (const engine of engines) {
        const { text, integer } = engine.descriptor.types;
        await engine.create(
          "notes",
          [
            ["id", integer],
            ["word", text],
          ],
          rows,
        );
        const readFor = async (search: string): Promise<number[]> => {
          const { request } = written(
            { ...engine.dialect, valuesLook: 50 },
            { stages: [{ ...listed, filters: [present, holding(search)], limit: 5 }] },
          );
          const [answer] = await engine.raw(
            `EXPLAIN (ANALYZE, FORMAT JSON) ${request.text}`,
            request.params,
          );
          const plan = answer?.[0];
          const [{ Plan }] = (typeof plan === "string" ? JSON.parse(plan) : plan) as [
            { Plan: Node },
          ];
          return reads(Plan);
        };
        expect(await readFor("word"), engine.name).toEqual([50]);
        expect(await readFor("399"), engine.name).toEqual([50, 400]);
      }
    });
  },
  { of: [POSTGRES] },
);
