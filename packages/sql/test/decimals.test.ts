import type { ColumnInfo, Expr, RelationInfo, Stage, StructuredQuery } from "@novi/core";
import { call, col, isNoviError, lit, metadataFrom } from "@novi/core";
import { resolve } from "@novi/query";
import { beforeAll, describe, expect } from "vitest";
import { compile, type SqlParam } from "../src/index.ts";
import { type Decimals, isLacking } from "./engines/descriptor.ts";
import { type Engine, forEachEngine, skippingFor } from "./engines.ts";
import { DATASOURCE, inexactDecimals, schemaOf } from "./fixtures.ts";
import { mulberry32, pick } from "./random.ts";

/**
 * Decimal arithmetic never gives a near number: on every engine with an
 * exact decimal type, a product, a sum, a difference, and a total of
 * generated decimals at precisions and scales up to the type's limits is
 * the exact value, fails, or is refused before it runs. A dialect refuses
 * what its engine would not compute exactly (`dialects/mysql-exact.ts`), or
 * computes in a type that holds the result (`dialects/clickhouse-exact.ts`).
 */

/** The engine's exact decimals (`EngineDescriptor.decimals`); none where it keeps none exactly. */
const decimalsOf = (engine: Engine): Decimals | undefined => {
  const decimals = engine.descriptor.decimals;
  return isLacking(decimals) || decimals.inexact !== undefined ? undefined : decimals;
};

const SEED = 20261207;

/** Precisions and scales from small to the engine's limits, the limits themselves among them. */
function generatedTypes(most: number, places: number): [number, number][] {
  const random = mulberry32(SEED);
  const types = new Map<string, [number, number]>();
  const add = (p: number, s: number) => types.set(`${p},${s}`, [p, s]);
  add(4, 1);
  add(most, 0);
  add(most, Math.min(places, most));
  add(Math.min(38, most), 10);
  while (types.size < 10) {
    const p = 1 + Math.floor(random() * most);
    add(p, Math.floor(random() * (Math.min(places, p) + 1)));
  }
  return [...types.values()];
}

/** An exact decimal as a whole number of units of 10^-scale. */
interface Exact {
  units: bigint;
  scale: number;
}

const exactOf = (text: string): Exact => {
  const negative = text.startsWith("-");
  const [whole = "", fraction = ""] = (negative ? text.slice(1) : text).split(".");
  const units = BigInt(`${whole || "0"}${fraction}`);
  return { units: negative ? -units : units, scale: fraction.length };
};
const scaled = (value: Exact, scale: number): bigint =>
  value.units * 10n ** BigInt(scale - value.scale);
const same = (a: Exact, b: Exact): boolean => {
  const scale = Math.max(a.scale, b.scale);
  return scaled(a, scale) === scaled(b, scale);
};

const times = (x: Exact, y: Exact): Exact => ({
  units: x.units * y.units,
  scale: x.scale + y.scale,
});
const plus = (x: Exact, y: Exact): Exact => {
  const scale = Math.max(x.scale, y.scale);
  return { units: scaled(x, scale) + scaled(y, scale), scale };
};
const absolute = (x: Exact): Exact => ({
  units: x.units < 0n ? -x.units : x.units,
  scale: x.scale,
});
/** `x` rounded to `places` after the point, halves away from zero. */
const roundTo = (x: Exact, places: number): Exact => {
  if (places >= x.scale) return x;
  const factor = 10n ** BigInt(x.scale - places);
  const magnitude = x.units < 0n ? -x.units : x.units;
  const kept = magnitude / factor + ((magnitude % factor) * 2n >= factor ? 1n : 0n);
  return { units: x.units < 0n ? -kept : kept, scale: places };
};
/** The largest whole number not above `x`. */
const floorOf = (x: Exact): Exact => {
  const factor = 10n ** BigInt(x.scale);
  const quotient = x.units / factor;
  return {
    units: x.units < 0n && quotient * factor !== x.units ? quotient - 1n : quotient,
    scale: 0,
  };
};

/** A type's values: its largest and smallest, a two with a one in its last place, and its last place. */
function valuesOf(p: number, s: number): string[] {
  const whole = "9".repeat(p - s) || "0";
  const largest = s === 0 ? whole : `${whole}.${"9".repeat(s)}`;
  const values = [largest, `-${largest}`];
  if (p - s >= 1) values.push(s === 0 ? "2" : `2.${"0".repeat(s - 1)}1`);
  values.push(s === 0 ? "1" : `0.${"0".repeat(s - 1)}1`);
  return values;
}

/** Whether an engine's widest decimal holds every result two types have. */
function fits(
  { most, places }: Decimals,
  fn: "*" | "+" | "-",
  [pa, sa]: [number, number],
  [pb, sb]: [number, number],
): boolean {
  if (fn === "*") return pa + pb <= most && sa + sb <= places;
  const scale = Math.max(sa, sb);
  return Math.max(pa - sa, pb - sb) + 1 + scale <= most && scale <= places;
}

const ROWS = 4;

forEachEngine(({ engines, descriptor, it: each }) => {
  const it = skippingFor(each, inexactDecimals(descriptor));
  const typesOf = new Map<string, [number, number][]>();

  beforeAll(async () => {
    for (const engine of engines) {
      const spec = decimalsOf(engine);
      if (spec === undefined) continue;
      const types = generatedTypes(spec.most, spec.places);
      typesOf.set(engine.id, types);
      const rows: SqlParam[][] = Array.from({ length: ROWS }, (_, row) => [
        row + 1,
        ...types.map(([p, s]) => valuesOf(p, s)[row] ?? null),
      ]);
      await engine.create(
        "decimals",
        [
          ["id", engine.descriptor.types.integer],
          ...types.map(([p, s], index): [string, string] => [`d${index}`, spec.type(p, s)]),
        ],
        rows,
      );
    }
  }, 300_000);

  function relation(engine: Engine): RelationInfo {
    const spec = decimalsOf(engine) as Decimals;
    const column = (
      name: string,
      baseType: ColumnInfo["baseType"],
      databaseType: string,
    ): ColumnInfo => ({
      name,
      displayName: name,
      baseType,
      databaseType,
      semanticType: null,
      temporalStorage: null,
      primaryKey: name === "id",
      foreignKey: null,
      visibility: "visible",
      display: null,
      fingerprint: null,
    });
    return {
      schema: schemaOf(engine.id),
      name: "decimals",
      displayName: "Decimals",
      columns: [
        column("id", "integer", engine.descriptor.types.integer),
        ...(typesOf.get(engine.id) ?? []).map(([p, s], index) =>
          column(`d${index}`, "decimal", spec.type(p, s)),
        ),
      ],
    };
  }

  type Outcome = { text: string | null }[] | { failed: string } | { refused: string };

  /** Each row's value of `stage`'s last column, as text, or why it was not computed. */
  async function outcomeOf(engine: Engine, stage: Stage): Promise<Outcome> {
    const query: StructuredQuery = {
      type: "structured",
      version: 1,
      datasourceId: DATASOURCE,
      source: { type: "table", schema: schemaOf(engine.id), table: "decimals" },
      stages: [stage],
    };
    const resolved = resolve(query, metadataFrom([relation(engine)]));
    expect(resolved.diagnostics).toEqual([]);
    let compiled: ReturnType<typeof compile>;
    try {
      // With a limit: SQL Server takes no sort without one in a select another reads.
      const options = { reportTimeZone: "UTC", weekStart: 1, maxRows: ROWS } as const;
      compiled = compile(resolved, engine.dialect, options);
    } catch (error) {
      if (isNoviError(error)) return { refused: error.message };
      throw error;
    }
    const last = `c${compiled.columns.length - 1}`;
    const text = engine.descriptor.asText(last);
    try {
      const rows = await engine.raw(
        `SELECT ${text} FROM (${compiled.request.text}) AS decimal_values`,
        compiled.request.params,
        compiled.request.kinds,
      );
      return rows.map(([value]) => ({ text: value === null ? null : String(value) }));
    } catch (error) {
      return { failed: error instanceof Error ? error.message.slice(0, 160) : String(error) };
    }
  }

  const byId: Pick<Stage, "orderBy"> = { orderBy: [{ by: col("id"), direction: "asc" }] };

  describe("decimal arithmetic", () => {
    it("is exact, fails, or is refused, never a near number, for generated decimals on every engine", async () => {
      const random = mulberry32(SEED);
      for (const engine of engines) {
        const types = typesOf.get(engine.id) ?? [];
        const wrong: string[] = [];
        const counts = { exact: 0, failed: 0, refused: 0 };
        const pairs: [number, number][] = types.map((_, index) => [index, index]);
        for (let n = 0; n < 24; n++) {
          pairs.push([pick(random, [...types.keys()]), pick(random, [...types.keys()])]);
        }
        for (const [a, b] of pairs) {
          const [pa, sa] = types[a] as [number, number];
          const [pb, sb] = types[b] as [number, number];
          const left = valuesOf(pa, sa);
          const right = valuesOf(pb, sb);
          for (const [fn, exact] of [
            [
              "*",
              (x: Exact, y: Exact): Exact => ({
                units: x.units * y.units,
                scale: x.scale + y.scale,
              }),
            ],
            [
              "+",
              (x: Exact, y: Exact): Exact => {
                const scale = Math.max(x.scale, y.scale);
                return { units: scaled(x, scale) + scaled(y, scale), scale };
              },
            ],
            [
              "-",
              (x: Exact, y: Exact): Exact => {
                const scale = Math.max(x.scale, y.scale);
                return { units: scaled(x, scale) - scaled(y, scale), scale };
              },
            ],
          ] as const) {
            const expr: Expr = call(fn, [col(`d${a}`), col(`d${b}`)]);
            const outcome = await outcomeOf(engine, {
              custom: [{ name: "v", expr }],
              fields: [col("id"), { type: "custom", name: "v" }],
              ...byId,
            });
            const name = `d${a} ${fn} d${b} (${pa},${sa} ${fn} ${pb},${sb})`;
            if ("refused" in outcome) {
              if (fits(decimalsOf(engine) as Decimals, fn, [pa, sa], [pb, sb])) counts.refused += 1;
              continue;
            }
            if ("failed" in outcome) {
              counts.failed += 1;
              continue;
            }
            counts.exact += 1;
            outcome.forEach(({ text }, row) => {
              const x = left[row];
              const y = right[row];
              if (x === undefined || y === undefined) return;
              if (text === null) {
                wrong.push(`${name}, row ${row + 1}: missing`);
                return;
              }
              const want = exact(exactOf(x), exactOf(y));
              if (!same(exactOf(text), want))
                wrong.push(`${name}, row ${row + 1}: ${x} ${fn} ${y} gave ${text}`);
            });
          }
        }
        // A total of each column over its rows.
        for (const [index, [p, s]] of types.entries()) {
          const outcome = await outcomeOf(engine, {
            aggregations: [{ name: "total", expr: call("sum", [col(`d${index}`)]) }],
          });
          if (!Array.isArray(outcome)) continue;
          const want = valuesOf(p, s)
            .map(exactOf)
            .reduce((total, value) => ({ units: scaled(total, s) + scaled(value, s), scale: s }), {
              units: 0n,
              scale: s,
            });
          const text = outcome[0]?.text;
          if (text === null || text === undefined || !same(exactOf(text), want)) {
            wrong.push(`sum(d${index}) (${p},${s}) gave ${String(text)}`);
          }
        }
        expect({ seed: SEED, engine: engine.id, wrong }).toEqual({
          seed: SEED,
          engine: engine.id,
          wrong: [],
        });
        // Refusing is for what the engine cannot hold: most of what it can is computed.
        expect({ engine: engine.id, computed: counts.exact > counts.refused }).toEqual({
          engine: engine.id,
          computed: true,
        });
      }
    }, 900_000);

    it("is exact or refused when a rounded, floored, absolute, chosen, or negated decimal is multiplied or added", async () => {
      const random = mulberry32(SEED + 1);
      for (const engine of engines) {
        const types = typesOf.get(engine.id) ?? [];
        const wrong: string[] = [];
        let computed = 0;
        const pairs: [number, number][] = types.map((_, index) => [index, index]);
        for (let n = 0; n < 8; n++) {
          pairs.push([pick(random, [...types.keys()]), pick(random, [...types.keys()])]);
        }
        for (const [a, b] of pairs) {
          const [pa, sa] = types[a] as [number, number];
          const [pb, sb] = types[b] as [number, number];
          const places = Math.min(sa, 2);
          const left = valuesOf(pa, sa);
          const right = valuesOf(pb, sb);
          const da = col(`d${a}`);
          const db = col(`d${b}`);
          const cases: [string, Expr, (x: Exact, y: Exact) => Exact][] = [
            [
              `round(d${a}, ${places}) * d${b}`,
              call("*", [call("round", [da, lit(places)]), db]),
              (x, y) => times(roundTo(x, places), y),
            ],
            [
              `abs(d${a}) + d${b}`,
              call("+", [call("abs", [da]), db]),
              (x, y) => plus(absolute(x), y),
            ],
            [
              `floor(d${a}) * d${b}`,
              call("*", [call("floor", [da]), db]),
              (x, y) => times(floorOf(x), y),
            ],
            [
              `coalesce(d${a}, d${b}) * d${b}`,
              call("*", [call("coalesce", [da, db]), db]),
              (x, y) => times(x, y),
            ],
            [
              `-d${a} * d${b}`,
              call("*", [call("-", [da]), db]),
              (x, y) => times({ units: -x.units, scale: x.scale }, y),
            ],
          ];
          for (const [name, expr, exact] of cases) {
            const outcome = await outcomeOf(engine, {
              custom: [{ name: "v", expr }],
              fields: [col("id"), { type: "custom", name: "v" }],
              ...byId,
            });
            if (!Array.isArray(outcome)) continue;
            computed += 1;
            outcome.forEach(({ text }, row) => {
              const x = left[row];
              const y = right[row];
              if (x === undefined || y === undefined) return;
              const want = exact(exactOf(x), exactOf(y));
              if (text === null || !same(exactOf(text), want)) {
                wrong.push(
                  `${name} (${pa},${sa}; ${pb},${sb}), row ${row + 1}: gave ${String(text)}`,
                );
              }
            });
          }
        }
        expect({ seed: SEED + 1, engine: engine.id, wrong }).toEqual({
          seed: SEED + 1,
          engine: engine.id,
          wrong: [],
        });
        expect({ engine: engine.id, computed: computed > 0 }).toEqual({
          engine: engine.id,
          computed: true,
        });
      }
    }, 900_000);
  });
});
