import type {
  BaseType,
  Binning,
  ClickedValue,
  ColumnInfo,
  Expr,
  RelationInfo,
  Stage,
  StructuredQuery,
} from "@novi/core";
import { binEnd, call, col, lit, metadataFrom } from "@novi/core";
import { drills, resolve } from "@novi/query";
import { beforeAll, describe, expect } from "vitest";
import { compile, type SqlParam } from "../src/index.ts";
import { type Engine, forEachEngine, run, type Value } from "./engines.ts";
import { DATASOURCE, decimalType, type EngineId, inexactDecimals, schemaOf } from "./fixtures.ts";
import { between, mulberry32, pick } from "./random.ts";

/**
 * Bins (`bin`) on every engine, against an oracle in exact arithmetic that
 * does not use `@novi/core`'s bins. Widths and origins are generated; values
 * span each number type: doubles from the smallest to the largest, 64-bit
 * whole numbers to their ends, decimals of 18 digits. For each bin:
 *
 * - every row is in the bin the oracle puts it in;
 * - the bin's filter, the same filter in a later step (which moves into the
 *   step that made the bin), and the filter a click on the bin writes,
 *   select exactly the rows the oracle puts in it.
 *
 * Doubles are put in bins by their edges, each the double nearest to
 * `origin + k × width`, within 2^50 bins of the origin; a double whose
 * neighbours are more than four widths apart is its own bin; between those,
 * a bin is what the computation in doubles gives, and the oracle checks only
 * that each engine's filters agree with its grouping.
 */

// ---------------------------------------------------------------------------
// Exact arithmetic
// ---------------------------------------------------------------------------

/** An exact rational `n / d`, `d` above zero. */
interface Ratio {
  n: bigint;
  d: bigint;
}

/** A double's exact value. */
function ofDouble(value: number): Ratio {
  const view = new DataView(new ArrayBuffer(8));
  view.setFloat64(0, value);
  const bits = view.getBigUint64(0);
  const negative = bits >> 63n === 1n;
  const exponent = Number((bits >> 52n) & 0x7ffn);
  let mantissa = bits & ((1n << 52n) - 1n);
  if (exponent !== 0) mantissa |= 1n << 52n;
  const power = (exponent === 0 ? 1 : exponent) - 1075;
  const n = negative ? -mantissa : mantissa;
  return power >= 0 ? { n: n << BigInt(power), d: 1n } : { n, d: 1n << BigInt(-power) };
}

/** A decimal's exact value, from its text (`-12.50`, `1e-7`). */
function ofDecimal(text: string): Ratio {
  const match = /^([+-]?)(\d*)(?:\.(\d*))?(?:e([+-]?\d+))?$/i.exec(text.trim());
  if (match === null) throw new Error(`Not a decimal: ${text}`);
  const [, sign = "", whole = "", fraction = "", power = "0"] = match;
  const units = BigInt(`${whole}${fraction}` || "0") * (sign === "-" ? -1n : 1n);
  const scale = fraction.length - Number(power);
  return scale >= 0
    ? { n: units, d: 10n ** BigInt(scale) }
    : { n: units * 10n ** BigInt(-scale), d: 1n };
}

const floorDiv = (a: bigint, b: bigint): bigint => {
  const q = a / b;
  return a % b !== 0n && a < 0n !== b < 0n ? q - 1n : q;
};

/** The places of a number's shortest decimal. */
function placesOf(value: number): number {
  const [mantissa = "", exponent = "0"] = String(Math.abs(value)).split("e");
  return Math.max(0, (mantissa.split(".")[1] ?? "").length - Number(exponent));
}

/** Text a decimal of `scale` places writes for `units`. */
function decimalText(units: bigint, scale: number): string {
  const negative = units < 0n;
  const digits = (negative ? -units : units).toString().padStart(scale + 1, "0");
  const text = scale === 0 ? digits : `${digits.slice(0, -scale)}.${digits.slice(-scale)}`;
  return negative ? `-${text}` : text;
}

/** Decimal text in one form: no leading zeros, no trailing zeros after the point. */
function canonical(text: string): string {
  const { n, d } = ofDecimal(text);
  let scale = d.toString().length - 1;
  let units = n;
  while (scale > 0 && units % 10n === 0n) {
    units /= 10n;
    scale -= 1;
  }
  return decimalText(units, scale);
}

// ---------------------------------------------------------------------------
// The oracle
// ---------------------------------------------------------------------------

/**
 * The bin a double is in: `origin + k × width` for the largest `k` whose
 * edge is not above it, each edge the double nearest to it (computed from
 * whole numbers `k × a + b` over a power of ten where the width and origin
 * have a short decimal), or the double itself past `HUGE`; undefined in
 * between, where only agreement is checked.
 */
function doubleLabel(value: number, binning: Binning): number | undefined {
  const { width, origin } = binning;
  if (Math.abs(value) >= 2 ** 55 * width) return value;
  const places = Math.max(placesOf(width), placesOf(origin));
  const p = 10 ** places;
  const a = Math.round(width * p);
  const b = Math.round(origin * p);
  const scaled =
    places <= 15 &&
    Math.abs(a) <= 2 ** 53 &&
    Math.abs(b) <= 2 ** 53 &&
    a / p === width &&
    b / p === origin;
  // Edge k, as the definition computes it.
  const edge = (k: bigint): number =>
    scaled ? (Number(k) * a + b) / p : Number(k) * width + origin;
  // The exact quotient's floor, then the edges either side decide.
  const v = ofDouble(value);
  const w = scaled ? { n: BigInt(a), d: BigInt(p) } : ofDouble(width);
  const o = scaled ? { n: BigInt(b), d: BigInt(p) } : ofDouble(origin);
  // (v - o) / w = ((v.n o.d - o.n v.d) w.d) / (v.d o.d w.n)
  let k = floorDiv((v.n * o.d - o.n * v.d) * w.d, v.d * o.d * w.n);
  if (k > 2n ** 50n || k < -(2n ** 50n)) return undefined;
  if (scaled && Math.abs(Number(k) * a) + Math.abs(b) > 2 ** 52) return undefined;
  for (let step = 0; step < 3 && edge(k + 1n) <= value; step++) k += 1n;
  for (let step = 0; step < 3 && edge(k) > value; step++) k -= 1n;
  if (!(edge(k) <= value && value < edge(k + 1n))) return undefined;
  return edge(k);
}

/** The bin an exact number is in, in bins of a whole width from a whole origin: as decimal text. */
function exactLabel(text: string, binning: Binning, scale: number): string {
  const { n, d } = ofDecimal(text);
  const at = 10n ** BigInt(scale);
  const x = (n * at) / d;
  const w = BigInt(binning.width) * at;
  const o = BigInt(binning.origin) * at;
  const past = (((x - o) % w) + w) % w;
  return canonical(decimalText(x - past, scale));
}

// ---------------------------------------------------------------------------
// The data
// ---------------------------------------------------------------------------

type Name = "x" | "i" | "d";
const BASE: Record<Name, BaseType> = { x: "float", i: "integer", d: "decimal" };
/** The engine's type of each column: a decimal is its double where it keeps none exactly. */
const typesOf = ({ descriptor }: Engine): Record<Name | "id", string> => ({
  id: descriptor.types.integer,
  x: descriptor.types.double,
  i: descriptor.types.bigint,
  d: decimalType(descriptor, 18, 2),
});

const random = mulberry32(20261206);

/** A decimal with `places` places and about `magnitude` in size, as a number. */
function decimalNumber(magnitude: number, places: number): number {
  const units = Math.max(1, Math.round(random() * magnitude * 10 ** places));
  return units / 10 ** places;
}

/** Widths and origins for doubles: short decimals of many sizes, whole numbers, and two with no short decimal. */
const DOUBLE_BINNINGS: Binning[] = [
  ...Array.from({ length: 6 }, () => ({
    width: decimalNumber(10 ** between(random, -3, 4), between(random, 0, 4)),
    origin:
      random() < 0.4
        ? 0
        : (random() < 0.5 ? -1 : 1) *
          decimalNumber(10 ** between(random, -2, 3), between(random, 0, 3)),
  })),
  { width: 1, origin: 0 },
  { width: 1 / 3, origin: 0.1 },
];

const SAFE = Number.MAX_SAFE_INTEGER;

/** A whole number from 1 to `SAFE`, of any size. */
const anyWhole = () => Math.max(1, Math.floor(random() * 2 ** between(random, 0, 53)) % SAFE);

/**
 * Whole widths and origins for exact numbers, of many sizes, up to the
 * largest whole number a JavaScript number holds exactly: there twice the
 * width, which the compiler binds, is past it, and is bound as its digits.
 */
const EXACT_BINNINGS: Binning[] = [
  ...Array.from({ length: 5 }, () => ({
    width: between(random, 1, 10 ** between(random, 0, 9)),
    origin: (random() < 0.5 ? -1 : 1) * between(random, 0, 10 ** between(random, 0, 9)),
  })),
  { width: SAFE, origin: 1 },
  { width: SAFE, origin: -SAFE },
  { width: SAFE - 1, origin: SAFE },
  ...Array.from({ length: 3 }, () => ({
    width: anyWhole(),
    origin: (random() < 0.5 ? -1 : 1) * anyWhole(),
  })),
];

const nextUp = (value: number, direction: 1 | -1): number => {
  if (value === 0) return direction * Number.MIN_VALUE;
  const view = new DataView(new ArrayBuffer(8));
  view.setFloat64(0, value);
  view.setBigInt64(0, view.getBigInt64(0) + BigInt(value > 0 ? direction : -direction));
  return view.getFloat64(0);
};

/** Doubles: anywhere from the smallest to the largest, on and beside edges, and past where bins count by ones. */
const DOUBLES: number[] = (() => {
  const values = [
    0,
    1e16,
    2 ** 53,
    2 ** 53 + 2,
    Number.MAX_VALUE,
    -Number.MAX_VALUE,
    Number.MIN_VALUE,
    2.2250738585072014e-308,
  ];
  for (let index = 0; index < 40; index++) {
    const sign = random() < 0.5 ? -1 : 1;
    values.push(sign * (1 + random()) * 10 ** between(random, -300, 307));
  }
  for (const binning of DOUBLE_BINNINGS) {
    for (const k of [-3, 0, 1, 7, 2 ** 40, 2 ** 51, 2 ** 56]) {
      const edge = binning.origin + k * binning.width;
      values.push(edge, nextUp(edge, 1), nextUp(edge, -1));
    }
  }
  return values;
})();

const INT64_MIN = -(2n ** 63n);
const INT64_MAX = 2n ** 63n - 1n;

/** 64-bit whole numbers: small, near either end, and anywhere, as digits. */
const WHOLES: string[] = (() => {
  const values: bigint[] = [0n, 1n, -1n, INT64_MAX, INT64_MAX - 1n, INT64_MIN + 10n ** 9n];
  for (let index = 0; index < 60; index++) {
    const kind = random();
    if (kind < 0.3) values.push(BigInt(between(random, -1000, 1000)));
    else if (kind < 0.6) values.push(INT64_MAX - BigInt(between(random, 0, 10 ** 6)));
    else {
      const high = BigInt(Math.floor(random() * 2 ** 31)) << 32n;
      const value = high | BigInt(Math.floor(random() * 2 ** 32));
      values.push(random() < 0.5 ? -value : value);
    }
  }
  return values.map(String);
})();

/** Decimals of 18 digits, 2 after the point: 16 whole digits and fewer. */
const DECIMALS: string[] = (() => {
  const values = ["0.00", "9999999999999999.99", "-9999999999999999.99", "1234567890123456.75"];
  for (let index = 0; index < 60; index++) {
    const digits = between(random, 1, 18);
    let text = "";
    for (let digit = 0; digit < digits; digit++) text += String(between(random, 0, 9));
    const units = BigInt(text);
    values.push(decimalText(random() < 0.5 ? -units : units, 2));
  }
  return values;
})();

const ROWS = Math.max(DOUBLES.length, WHOLES.length, DECIMALS.length);
/** The value of a row in a column: rows past a column's own values repeat its first. */
const stored = (name: Name, row: number): number | string =>
  name === "x"
    ? (DOUBLES[row] ?? 0)
    : name === "i"
      ? (WHOLES[row] ?? "0")
      : (DECIMALS[row] ?? "0.00");

// ---------------------------------------------------------------------------
// Running
// ---------------------------------------------------------------------------

function relation(engine: Engine): RelationInfo {
  const types = typesOf(engine);
  const column = (name: Name | "id"): ColumnInfo => ({
    name,
    displayName: name,
    baseType: name === "id" ? "integer" : BASE[name],
    databaseType: types[name],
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
    name: "binned",
    displayName: "Binned",
    columns: [column("id"), column("x"), column("i"), column("d")],
  };
}

const metadataOf = (engine: Engine) => metadataFrom([relation(engine)]);

forEachEngine(({ engines, it }) => {
  beforeAll(async () => {
    for (const engine of engines) {
      const types = typesOf(engine);
      await engine.create(
        "binned",
        [
          ["id", types.id],
          ["x", types.x],
          ["i", types.i],
          ["d", types.d],
        ],
        Array.from({ length: ROWS }, (_, row): SqlParam[] => [
          row + 1,
          String(stored("x", row)),
          stored("i", row),
          stored("d", row),
        ]),
      );
    }
  });

  const query = (engine: EngineId, ...stages: Stage[]): StructuredQuery => ({
    type: "structured",
    version: 1,
    datasourceId: DATASOURCE,
    source: { type: "table", schema: schemaOf(engine), table: "binned" },
    stages,
  });

  async function rowsOf(engine: Engine, asked: StructuredQuery): Promise<Value[][]> {
    const resolved = resolve(asked, metadataOf(engine));
    expect(resolved.diagnostics).toEqual([]);
    const settings = { reportTimeZone: "UTC", sourceTimeZone: "UTC", weekStart: 1 as const };
    const compiled = compile(resolved, engine.dialect, settings);
    return run(engine, compiled.request, compiled.decoding, settings);
  }

  const byId = { orderBy: [{ by: col("id"), direction: "asc" as const }] };

  /** A bin's name as a constant: a double, or digits a double would change. */
  const constant = (label: number | string): Expr =>
    typeof label === "number"
      ? lit(label)
      : Number.isSafeInteger(Number(label)) && canonical(String(Number(label))) === label
        ? lit(Number(label))
        : lit(label, "number");

  /**
   * Each row's bin, as the engine names it: decimal text for numbers binned
   * exactly (`exact`), a double for numbers binned in doubles.
   */
  async function labelsOn(
    engine: Engine,
    name: Name,
    binning: Binning,
    exact: boolean,
  ): Promise<(number | string | null)[]> {
    const bin = call("bin", [col(name)], { ...binning });
    const rows = await rowsOf(
      engine,
      query(engine.id, {
        custom: [
          { name: "b", expr: bin },
          { name: "t", expr: call("to-text", [bin]) },
        ],
        fields: [col("id"), { type: "custom", name: "b" }, { type: "custom", name: "t" }],
        ...byId,
      }),
    );
    return rows.map((row) =>
      row[1] === null ? null : exact ? canonical(String(row[2])) : Number(row[1]),
    );
  }

  describe("bins on every engine", () => {
    // Doubles in every binning; whole numbers and decimals in whole bins,
    // exactly; decimals in fractional bins, which are found in doubles.
    const cases: { name: Name; binning: Binning; exact: boolean }[] = [
      ...DOUBLE_BINNINGS.map((binning) => ({ name: "x" as const, binning, exact: false })),
      ...DOUBLE_BINNINGS.filter((binning) => !Number.isInteger(binning.width))
        .slice(0, 3)
        .map((binning) => ({ name: "d" as const, binning, exact: false })),
      ...EXACT_BINNINGS.flatMap((binning) => [
        { name: "i" as const, binning, exact: true },
        { name: "d" as const, binning, exact: true },
      ]),
    ];
    /** How many rows the oracle put in a bin, and how many it left to agreement alone. */
    const seen = { decided: 0, between: 0 };

    it("keep 1e16 in bins of one, and the largest whole number in bins of ten from -10", async () => {
      const x = call("bin", [col("x")], { width: 1, origin: 0 });
      const i = call("bin", [col("i")], { width: 10, origin: -10 });
      const tens = DOUBLES.filter((value) => value === 1e16).length;
      for (const engine of engines) {
        // The bin of 1e16 is 1e16, and its filter a step later selects it.
        const later = await rowsOf(
          engine,
          query(
            engine.id,
            {
              breakouts: [{ name: "b", expr: x }],
              aggregations: [{ name: "count", expr: call("count", []) }],
            },
            { filters: [call("=", [col("b"), lit(1e16)])] },
          ),
        );
        expect({ engine: engine.name, later }).toEqual({
          engine: engine.name,
          later: [[1e16, tens]],
        });
        // 9223372036854775807 is in the bin from 9223372036854775800, which the type holds.
        const whole = await rowsOf(
          engine,
          query(engine.id, {
            custom: [{ name: "t", expr: call("to-text", [i]) }],
            filters: [call("=", [col("i"), lit(String(INT64_MAX), "number")])],
            fields: [{ type: "custom", name: "t" }],
          }),
        );
        expect({ engine: engine.name, whole }).toEqual({
          engine: engine.name,
          whole: [["9223372036854775800"]],
        });
      }
    });

    /** Each row's bin and each bin's filters on an engine, for `of` the cases. */
    async function binsAgree(
      engine: Engine,
      of: readonly (typeof cases)[number][],
      pickFrom: () => number,
    ): Promise<void> {
      for (const { name, binning, exact } of of) {
        const context = { engine: engine.name, column: name, ...binning };
        const labels = await labelsOn(engine, name, binning, exact);
        // The oracle's bin of each row, where it has one.
        const oracle = Array.from({ length: ROWS }, (_, row) => {
          const value = stored(name, row);
          if (exact) return exactLabel(String(value), binning, name === "d" ? 2 : 0);
          // A decimal is binned as the engine makes it a double: the nearest
          // one only while its digits fit one (ClickHouse divides its digits,
          // as a double, by a power of ten).
          if (name === "d" && Math.abs(Number(ofDecimal(String(value)).n)) > 2 ** 53)
            return undefined;
          return doubleLabel(Number(value), binning);
        });
        for (const expected of oracle) seen[expected === undefined ? "between" : "decided"] += 1;
        const differ = oracle.flatMap((expected, row) =>
          expected !== undefined && expected !== labels[row]
            ? [{ value: stored(name, row), expected, got: labels[row] }]
            : [],
        );
        expect({ ...context, differ }).toEqual({ ...context, differ: [] });
        // Bins to filter by: some the oracle knows, and some only the engine does.
        const named = [...new Set(labels.filter((label) => label !== null))];
        const chosen = new Set<number | string>();
        for (let index = 0; index < 6 && named.length > 0; index++)
          chosen.add(pick(pickFrom, named));
        for (const label of chosen) {
          const counted = labels.flatMap((other, row) => (other === label ? [[row + 1]] : []));
          const each = { ...context, label };
          const bin = call("bin", [col(name)], { ...binning });
          const ids = async (stage: Stage) =>
            (
              await rowsOf(engine, query(engine.id, { ...stage, fields: [col("id")], ...byId }))
            ).map((row) => [Number(row[0])]);
          // The bin's own filter.
          const filtered = await ids({ filters: [call("=", [bin, constant(label)])] });
          expect({ ...each, filtered }).toEqual({ ...each, filtered: counted });
          // The same filter a step later, on the bin as the step before grouped it.
          const later = await rowsOf(
            engine,
            query(
              engine.id,
              {
                breakouts: [{ name: "b", expr: bin }],
                aggregations: [{ name: "count", expr: call("count", []) }],
              },
              { filters: [call("=", [col("b"), constant(label)])] },
            ),
          );
          expect({ ...each, later: later.map((row) => Number(row[1])) }).toEqual({
            ...each,
            later: [counted.length],
          });
          // A click on the bin's bar, as the chart reports it: the bin's name
          // as the engine gave it (exact digits stay digits), and its end.
          const summary = query(engine.id, {
            breakouts: [{ name: "b", expr: bin }],
            aggregations: [{ name: "count", expr: call("count", []) }],
          });
          const clicked: ClickedValue = {
            column: "b",
            from: label,
            to: binEnd(Number(label), binning),
          };
          const behind = drills(summary, [clicked], metadataOf(engine)).find(
            (drill) => drill.kind === "underlying",
          )?.query;
          expect({ ...each, behind: behind !== undefined }).toEqual({ ...each, behind: true });
          if (behind === undefined) continue;
          const [stage] = behind.stages;
          const drilled = (
            await rowsOf(engine, {
              ...behind,
              stages: [{ ...stage, fields: [col("id")], ...byId }],
            })
          ).map((row) => [Number(row[0])]);
          expect({ ...each, drilled }).toEqual({ ...each, drilled: counted });
        }
      }
    }

    it("put each row in the bin the exact oracle does, and each bin's filters select its rows: doubles and whole numbers", async () => {
      const pickFrom = mulberry32(7);
      for (const engine of engines) {
        await binsAgree(
          engine,
          cases.filter((each) => each.name !== "d"),
          pickFrom,
        );
      }
      // The oracle decided most rows, and some were left to agreement alone.
      expect(seen.decided).toBeGreaterThan(10 * seen.between);
      expect(seen.between).toBeGreaterThan(0);
    }, 600_000);

    it("put each row in the bin the exact oracle does, and each bin's filters select its rows: decimals", async (context) => {
      const pickFrom = mulberry32(8);
      for (const engine of engines) {
        const inexact = inexactDecimals(engine.descriptor);
        if (inexact !== undefined) {
          context.skip(inexact);
          return;
        }
        await binsAgree(
          engine,
          cases.filter((each) => each.name === "d"),
          pickFrom,
        );
      }
    }, 600_000);
  });
});
