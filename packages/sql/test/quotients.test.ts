import type { ColumnInfo, RelationInfo, StructuredQuery } from "@novi/core";
import { call, col, metadataFrom } from "@novi/core";
import { resolve } from "@novi/query";
import { beforeAll, describe, expect } from "vitest";
import { compile, type SqlParam } from "../src/index.ts";
import { isLacking, type Lacking } from "./engines/descriptor.ts";
import { type Engine, forEachEngine, run } from "./engines.ts";
import { DATASOURCE, schemaOf } from "./fixtures.ts";

/**
 * R6: a quotient is a double on every engine, computed alike: each operand
 * is first rounded to a double, then divided. Past 2^53 an operand of more
 * than 15 digits may be rounded on the way, so the answer can be some units
 * in its last place from the exact quotient, the same on every engine:
 * 9007199254740993 ÷ 3 is 3002399751580330.5, where the exact quotient,
 * 3002399751580331, is a double itself.
 */

/**
 * A decimal and a whole-number column type of an engine: its decimal of 19
 * digits, or why it has none (its quotients are then of whole numbers only).
 */
function typesOf({ descriptor }: Engine): { decimal: string | Lacking; whole: string } {
  const decimals = descriptor.decimals;
  return {
    decimal: isLacking(decimals) ? decimals : decimals.type(19, 0),
    whole: descriptor.types.bigint,
  };
}

/** A decimal column's type, or the whole number's where the engine has no decimals. */
const decimalOr = ({ decimal, whole }: ReturnType<typeof typesOf>): string =>
  isLacking(decimal) ? whole : decimal;

const DIVIDENDS = [
  ...Array.from({ length: 7 }, (_, k) => 9007199254740990n + BigInt(k)),
  1234567890123456789n,
  999999999999999999n,
];
const DIVISORS = [3n, 7n, 9007199254740993n];

forEachEngine(({ engines, it }) => {
  beforeAll(async () => {
    for (const engine of engines) {
      const types = typesOf(engine);
      const { whole } = types;
      const rows: SqlParam[][] = [];
      let id = 0;
      for (const x of DIVIDENDS) {
        for (const y of DIVISORS) rows.push([++id, String(x), String(y), String(x), String(y)]);
      }
      await engine.create(
        "quotients",
        [
          ["id", engine.descriptor.types.integer],
          ["dx", decimalOr(types)],
          ["dy", decimalOr(types)],
          ["wx", whole],
          ["wy", whole],
        ],
        rows,
      );
    }
  }, 300_000);

  function relation(engine: Engine): RelationInfo {
    const column = (name: string, baseType: ColumnInfo["baseType"], databaseType: string) => ({
      name,
      displayName: name,
      baseType,
      databaseType,
      semanticType: null,
      temporalStorage: null,
      primaryKey: name === "id",
      foreignKey: null,
      visibility: "visible" as const,
      display: null,
      fingerprint: null,
    });
    const types = typesOf(engine);
    const { whole } = types;
    const exact = isLacking(types.decimal) ? "integer" : "decimal";
    return {
      schema: schemaOf(engine.id),
      name: "quotients",
      displayName: "Quotients",
      columns: [
        column("id", "integer", engine.descriptor.types.integer),
        column("dx", exact, decimalOr(types)),
        column("dy", exact, decimalOr(types)),
        column("wx", "integer", whole),
        column("wy", "integer", whole),
      ],
    };
  }

  describe("a quotient of numbers past 15 digits", () => {
    const want = DIVIDENDS.flatMap((x) => DIVISORS.map((y) => Number(x) / Number(y)));

    /** Each quotient of `x` by `y` on each engine, held to `want`. */
    async function quotients(x: "dx" | "wx", y: "dy" | "wy"): Promise<void> {
      for (const engine of engines) {
        const query: StructuredQuery = {
          type: "structured",
          version: 1,
          datasourceId: DATASOURCE,
          source: { type: "table", schema: schemaOf(engine.id), table: "quotients" },
          stages: [
            {
              custom: [{ name: "q", expr: call("/", [col(x), col(y)]) }],
              fields: [{ type: "custom", name: "q" }],
              orderBy: [{ by: col("id"), direction: "asc" }],
            },
          ],
        };
        const resolved = resolve(query, metadataFrom([relation(engine)]));
        expect(resolved.diagnostics).toEqual([]);
        const settings = { reportTimeZone: "UTC", sourceTimeZone: "UTC", weekStart: 1 as const };
        const compiled = compile(resolved, engine.dialect, settings);
        const rows = await run(engine, compiled.request, compiled.decoding, settings);
        expect({ engine: engine.id, columns: x, got: rows.map((row) => row[0]) }).toEqual({
          engine: engine.id,
          columns: x,
          got: want,
        });
      }
    }

    it("is each operand rounded to a double, then divided, the same on every engine: decimals", async (context) => {
      for (const engine of engines) {
        const { decimal } = typesOf(engine);
        if (isLacking(decimal)) {
          context.skip(decimal.lacking);
          return;
        }
      }
      await quotients("dx", "dy");
    }, 300_000);

    it("is each operand rounded to a double, then divided, the same on every engine: whole numbers", async () => {
      await quotients("wx", "wy");
      // The case the rule is stated by: the exact quotient is a double, and not the answer.
      expect(Number(9007199254740993n) / 3).toBe(3002399751580330.5);
      expect(Number(9007199254740993n / 3n)).toBe(3002399751580331);
    }, 300_000);
  });
});
