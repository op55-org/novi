import type {
  Expr,
  NativeQuery,
  QueryColumn,
  RelationInfo,
  Stage,
  StructuredQuery,
} from "@novi/core";
import { call, col, isNoviError, lit, metadataFrom } from "@novi/core";
import { resolve } from "@novi/query";
import { beforeAll, describe, expect } from "vitest";
import { compile, raw, render, type Sql, type SqlParam } from "../src/index.ts";
import { derivedTable } from "../src/native/derived.ts";
import {
  FLOAT32,
  FLOAT64,
  type FlagType,
  isLacking,
  type NumberType,
} from "./engines/descriptor.ts";
import { type Engine, forEachEngine, skippingFor } from "./engines.ts";
import { DATASOURCE, nativeTable, relations, schemaOf } from "./fixtures.ts";
import { info } from "./text-columns.ts";

/**
 * Typed-column vectors: every function of the registry that takes a number,
 * run over real columns of each of the engine's number types, holding the
 * type's smallest and largest values, values around zero, and halves. The
 * expected value is worked out here, exactly, once for all engines.
 *
 * An engine gives the expected value, or fails, or its dialect refuses the
 * question; never another number. Failing is accepted only where the exact
 * answer is past a signed 64-bit integer (or, for a float, past the type's
 * range, or worked out from its extremes), and failing or refusing anything
 * only on types wider than 64 bits.
 */

// ---------------------------------------------------------------------------
// Exact arithmetic, for the expected values
// ---------------------------------------------------------------------------

/** An exact decimal: `units` over 10^`scale`. */
class Exact {
  readonly units: bigint;
  readonly scale: number;

  constructor(units: bigint, scale: number) {
    this.units = units;
    this.scale = scale;
  }

  static parse(text: string): Exact {
    const negative = text.startsWith("-");
    const [whole = "0", fraction = ""] = text.replace(/^[+-]/, "").split(".");
    const units = BigInt(`${whole}${fraction}` || "0");
    return new Exact(negative ? -units : units, fraction.length);
  }

  #at(scale: number): bigint {
    return this.units * 10n ** BigInt(scale - this.scale);
  }

  add(other: Exact): Exact {
    const scale = Math.max(this.scale, other.scale);
    return new Exact(this.#at(scale) + other.#at(scale), scale);
  }
  neg(): Exact {
    return new Exact(-this.units, this.scale);
  }
  mul(other: Exact): Exact {
    return new Exact(this.units * other.units, this.scale + other.scale);
  }
  abs(): Exact {
    return this.units < 0n ? this.neg() : this;
  }
  sign(): number {
    return this.units === 0n ? 0 : this.units < 0n ? -1 : 1;
  }

  /** Rounded to `digits` decimal places (negative: tens, hundreds), halves away from zero. */
  round(digits: number): Exact {
    if (digits >= this.scale) return this;
    const step = 10n ** BigInt(this.scale - digits);
    const magnitude = this.units < 0n ? -this.units : this.units;
    const rounded = ((magnitude + step / 2n) / step) * step;
    const units = this.units < 0n ? -rounded : rounded;
    return new Exact(units, this.scale);
  }

  /** The greatest multiple of `step` (from 0) not above this. */
  floorTo(step: Exact): Exact {
    const scale = Math.max(this.scale, step.scale);
    const value = this.#at(scale);
    const width = step.#at(scale);
    let quotient = value / width;
    if (value % width !== 0n && value < 0n) quotient -= 1n;
    return new Exact(quotient * width, scale);
  }

  floor(): Exact {
    return this.floorTo(new Exact(1n, 0));
  }
  ceil(): Exact {
    return this.neg().floor().neg();
  }

  /** Digits with no trailing zeros after the point, and no point when whole. */
  toString(): string {
    const negative = this.units < 0n;
    let digits = (negative ? -this.units : this.units).toString().padStart(this.scale + 1, "0");
    let point = digits.length - this.scale;
    if (this.scale < 0) {
      digits += "0".repeat(-this.scale);
      point = digits.length;
    }
    const whole = digits.slice(0, point);
    const fraction = digits.slice(point).replace(/0+$/, "");
    const text = fraction === "" ? whole : `${whole}.${fraction}`;
    return negative && text !== "0" ? `-${text}` : text;
  }
}

/** Text an engine wrote for an exact number, in `Exact`'s canonical form. */
function canonical(text: string): string | null {
  const trimmed = text.trim();
  if (/^[+-]?\d+(\.\d*)?$/.test(trimmed)) return Exact.parse(trimmed).toString();
  // Written with an exponent (1E+2): exact where it is a whole number of digits.
  const exponent = /^([+-]?\d+)(?:\.(\d*))?e([+-]?\d+)$/i.exec(trimmed);
  if (exponent === null) return null;
  const [, whole = "", fraction = "", power = "0"] = exponent;
  const value = Exact.parse(`${whole}.${fraction}`);
  const shift = Number(power);
  return new Exact(
    value.units * 10n ** BigInt(Math.max(0, shift)),
    value.scale - Math.min(0, shift),
  ).toString();
}

/** The largest exact answer every engine must give rather than fail: a signed 64-bit integer. */
const INT64 = 2n ** 63n - 1n;
const past64 = (value: Exact): boolean =>
  value.abs().round(0).units / 10n ** BigInt(Math.max(0, value.scale)) > INT64;

// ---------------------------------------------------------------------------
// The vectors
// ---------------------------------------------------------------------------

/** What a function gives for one value: exact, a double, a boolean, or missing. */
type Expected = { exact: Exact } | { float: number } | { boolean: boolean } | { missing: true };

interface Scalar {
  name: string;
  expr: (column: Expr) => Expr;
  /** The expected answer for `value` of `type`; undefined to skip it. */
  expect(value: string, type: NumberType): Expected | undefined;
}

const one = new Exact(1n, 0);
const two = new Exact(2n, 0);
const ten = new Exact(10n, 0);

/** An exact answer for exact kinds, and the double's for floats. */
const exactOr =
  (exact: (x: Exact) => Exact, double: (x: number) => number) =>
  (value: string, type: NumberType): Expected =>
    type.kind === "float" ? { float: double(Number(value)) } : { exact: exact(Exact.parse(value)) };

/** Rounds a double as it is written, halves away from zero, as every dialect does. */
const roundDouble = (x: number, digits: number): number =>
  Number(Exact.parse(decimalText(x)).round(digits).toString());

/** A double as plain decimal digits. */
function decimalText(x: number): string {
  if (Number.isInteger(x)) return BigInt(x).toString();
  return x.toFixed(20).replace(/0+$/, "");
}

const SCALARS: Scalar[] = [
  {
    name: "x + 1",
    expr: (x) => call("+", [x, lit(1)]),
    expect: exactOr(
      (x) => x.add(one),
      (x) => x + 1,
    ),
  },
  {
    name: "x - 1",
    expr: (x) => call("-", [x, lit(1)]),
    expect: exactOr(
      (x) => x.add(one.neg()),
      (x) => x - 1,
    ),
  },
  {
    name: "-x",
    expr: (x) => call("-", [x]),
    expect: exactOr(
      (x) => x.neg(),
      (x) => -x,
    ),
  },
  {
    name: "x + x",
    expr: (x) => call("+", [x, x]),
    expect: exactOr(
      (x) => x.add(x),
      (x) => x + x,
    ),
  },
  {
    name: "x * 2",
    expr: (x) => call("*", [x, lit(2)]),
    expect: exactOr(
      (x) => x.mul(two),
      (x) => x * 2,
    ),
  },
  {
    name: "x * x",
    expr: (x) => call("*", [x, x]),
    expect: exactOr(
      (x) => x.mul(x),
      (x) => x * x,
    ),
  },
  {
    name: "x / 2",
    expr: (x) => call("/", [x, lit(2)]),
    expect: (value) => ({ float: Number(value) / 2 }),
  },
  {
    name: "abs(x)",
    expr: (x) => call("abs", [x]),
    expect: exactOr(
      (x) => x.abs(),
      (x) => Math.abs(x),
    ),
  },
  ...[0, 1, -1, -2].map(
    (digits): Scalar => ({
      name: `round(x, ${digits})`,
      expr: (x) => call("round", digits === 0 ? [x] : [x, lit(digits)]),
      expect: exactOr(
        (x) => x.round(digits),
        (x) => (Math.abs(x) < 1e15 ? roundDouble(x, digits) : x),
      ),
    }),
  ),
  {
    name: "floor(x)",
    expr: (x) => call("floor", [x]),
    expect: exactOr(
      (x) => x.floor(),
      (x) => Math.floor(x),
    ),
  },
  {
    name: "ceil(x)",
    expr: (x) => call("ceil", [x]),
    expect: exactOr(
      (x) => x.ceil(),
      (x) => Math.ceil(x),
    ),
  },
  {
    name: "bin(x, 10)",
    expr: (x) => call("bin", [x], { width: 10 }),
    expect: exactOr(
      (x) => x.floorTo(ten),
      (x) => Math.floor(x / 10) * 10,
    ),
  },
  {
    name: "x = x",
    expr: (x) => call("=", [x, x]),
    expect: () => ({ boolean: true }),
  },
  {
    name: "x < 0",
    expr: (x) => call("<", [x, lit(0)]),
    expect: (value) => ({ boolean: Exact.parse(plain(value)).sign() < 0 }),
  },
  {
    name: "x >= 1",
    expr: (x) => call(">=", [x, lit(1)]),
    expect: (value) => ({ boolean: Number(value) >= 1 }),
  },
  {
    name: "coalesce(x, 0)",
    expr: (x) => call("coalesce", [x, lit(0)]),
    expect: exactOr(
      (x) => x,
      (x) => x,
    ),
  },
  {
    name: "sqrt(x)",
    expr: (x) => call("sqrt", [x]),
    expect: (value) =>
      Number(value) < 0 ? { missing: true } : { float: Math.sqrt(Number(value)) },
  },
];

/** A float's text as a plain decimal, for its sign. */
const plain = (value: string): string => (/e/i.test(value) ? decimalText(Number(value)) : value);

interface Aggregate {
  name: string;
  expr: (column: Expr) => Expr;
  expect(values: readonly string[], type: NumberType): Expected;
}

const sumExact = (values: readonly string[]) =>
  values.reduce((total, value) => total.add(Exact.parse(value)), new Exact(0n, 0));

const AGGREGATES: Aggregate[] = [
  {
    name: "sum",
    expr: (x) => call("sum", [x]),
    expect: (values, type) =>
      type.kind === "float"
        ? { float: values.reduce((total, value) => total + Number(value), 0) }
        : { exact: sumExact(values) },
  },
  {
    name: "min",
    expr: (x) => call("min", [x]),
    expect: (_, type) =>
      type.kind === "float" ? { float: Number(type.min) } : { exact: Exact.parse(type.min) },
  },
  {
    name: "max",
    expr: (x) => call("max", [x]),
    expect: (_, type) =>
      type.kind === "float" ? { float: Number(type.max) } : { exact: Exact.parse(type.max) },
  },
  {
    name: "avg",
    expr: (x) => call("avg", [x]),
    expect: (values, type) => ({
      float:
        type.kind === "float"
          ? values.reduce((total, value) => total + Number(value), 0) / values.length
          : Number(sumExact(values).toString()) / values.length,
    }),
  },
  {
    name: "count-distinct",
    expr: (x) => call("count-distinct", [x]),
    expect: (values) => ({ exact: new Exact(BigInt(new Set(values).size), 0) }),
  },
];

/** The values a column of `type` holds: its extremes, around zero, and halves. */
function valuesOf(type: NumberType): string[] {
  const around =
    type.kind === "int" ? ["-1", "0", "1"] : ["-2.5", "-1.5", "-0.5", "0", "0.5", "1.5", "2.5"];
  const inRange = around.filter((value) => type.min.startsWith("-") || !value.startsWith("-"));
  return [type.min, type.max, ...inRange].filter(
    (value, index, all) => all.indexOf(value) === index,
  );
}

// ---------------------------------------------------------------------------
// Running them
// ---------------------------------------------------------------------------

const TABLE = "typed_numbers";

/** The test table's metadata: an id and one column per number type. */
function typedRelation(engine: Engine): RelationInfo {
  return {
    schema: schemaOf(engine.id),
    name: TABLE,
    displayName: TABLE,
    columns: [
      info("id", "integer", engine.descriptor.types.integer),
      ...engine.descriptor.numberTypes.map((type, index) =>
        info(`n${index}`, type.kind === "int" ? "integer" : type.kind, type.sql),
      ),
    ],
  };
}

/** The rows the test table holds for `types`: as many as the type of the most values. */
const rowsFor = (types: readonly NumberType[]): number =>
  Math.max(...types.map((type) => valuesOf(type).length));

type Outcome = { value: unknown; text: unknown } | { failed: string } | { refused: string };

/**
 * How a question reads the test table: as a table, or as a native question
 * (`SELECT *`) whose columns carry the types its driver reports, so the
 * dialect treats them as it treats the table's.
 */
type Through = "table" | "native question";
const THROUGH: Through[] = ["table", "native question"];

/** The test table's columns as a native question returns them, with the driver's type names. */
function nativeColumns(engine: Engine): QueryColumn[] {
  return typedRelation(engine).columns.map((column) => ({
    name: column.name,
    displayName: column.displayName,
    baseType: column.baseType,
    kind: "raw",
    role: "dimension",
    // As the driver names a column that may hold missing values (`EngineDescriptor.nullable`).
    databaseType:
      column.name !== "id" && column.databaseType !== null
        ? engine.descriptor.nullable(column.databaseType)
        : (column.databaseType ?? undefined),
  }));
}

const NATIVE = "typed";

function nativeQuery(engine: Engine): NativeQuery {
  return {
    type: "native",
    version: 1,
    language: "sql",
    datasourceId: DATASOURCE,
    // Its columns by name: a table may hold more than the test made (InfluxDB's \`time\`).
    text: `select ${typedRelation(engine)
      .columns.map((column) => engine.dialect.quoteIdentifier(column.name))
      .join(", ")} from ${nativeTable(engine, TABLE)}`,
    tags: [],
  };
}

/**
 * A compiled statement as another select reads it: whole, or, where the
 * engine's subqueries take no `WITH`, with its parts at the head of the
 * statement around it, as the compiler writes a SQL question's.
 */
function readable(engine: Engine, text: string): { head: string; body: string } {
  if (!engine.dialect.nativeColumns.plainSubqueries) return { head: "", body: text };
  const written = (part: Sql) => render(part, engine.dialect).text;
  const { parts, query } = derivedTable(raw(text), engine.dialect);
  const head =
    parts.length === 0 ? "" : `WITH ${parts.map((part) => written(part.sql)).join(", ")} `;
  return { head, body: written(query) };
}

/** Runs `stages` over the test table: each row's id and value, and the value's text. */
async function runStages(
  engine: Engine,
  stages: Stage[],
  through: Through = "table",
): Promise<Outcome[] | { refused: string }> {
  const native = through === "native question";
  const query: StructuredQuery = {
    type: "structured",
    version: 1,
    datasourceId: DATASOURCE,
    source: native
      ? { type: "question", questionId: NATIVE }
      : { type: "table", schema: schemaOf(engine.id), table: TABLE },
    stages,
  };
  const metadata = metadataFrom([...relations(engine.id), typedRelation(engine)], {
    [NATIVE]: { name: "Typed", columns: nativeColumns(engine) },
  });
  const resolved = resolve(query, metadata);
  expect(resolved.diagnostics).toEqual([]);
  let compiled: ReturnType<typeof compile>;
  try {
    compiled = compile(resolved, engine.dialect, {
      reportTimeZone: "UTC",
      weekStart: 1,
      // Some engines take no sort without a limit in a select another reads.
      ...(engine.dialect.nativeColumns.plainSubqueries ? { maxRows: 2000 } : {}),
      questions: { [NATIVE]: { type: "native", query: nativeQuery(engine), values: {} } },
    });
  } catch (error) {
    if (isNoviError(error)) return { refused: error.message };
    throw error;
  }
  // The statement's own names for its outputs: over a SQL question whose text could meet
  // them (a letter and a number, as in this table's column names) they carry a prefix.
  const prefix = compiled.native?.[0]?.prefix ?? "";
  const last = `${prefix}c${compiled.columns.length - 1}`;
  // In the order of the rows' ids where the step has them: an engine need not keep a subquery's order.
  const order = compiled.columns.length > 1 ? ` ORDER BY ${prefix}c0` : "";
  const { head, body } = readable(engine, compiled.request.text);
  const text = `${head}SELECT ${last}, ${engine.descriptor.asText(last)} AS shown FROM (${body}) AS typed_vector${order}`;
  try {
    const rows = await engine.raw(text, compiled.request.params, compiled.request.kinds);
    return rows.map(([value, written]) => ({ value, text: written }));
  } catch (error) {
    return [{ failed: error instanceof Error ? error.message.slice(0, 200) : String(error) }];
  }
}

/**
 * Whether `outcome` is the answer `expected`, or a failure the vector
 * allows. A double is compared to 12 significant digits, or within 1e-12 of
 * `scale` (the largest input, where it was worked out from large values).
 */
function check(expected: Expected, outcome: Outcome, type: NumberType, scale = 0): string | null {
  if ("refused" in outcome) return type.wide ? null : `refused: ${outcome.refused}`;
  const limit = Number(type.kind === "float" ? type.max : FLOAT64);
  // A double past its type's range may be infinite, missing, or fail; one
  // worked out from a float type's extremes may overflow on the way.
  const overflow =
    "float" in expected && (!Number.isFinite(expected.float) || Math.abs(expected.float) > limit);
  const extreme = type.kind === "float" && scale > 1e30;
  if ("failed" in outcome) {
    if (type.wide) return null;
    if ("exact" in expected && past64(expected.exact)) return null;
    return overflow || extreme ? null : `failed: ${outcome.failed}`;
  }
  const { value, text } = outcome;
  if ("missing" in expected) return value === null ? null : `gave ${String(text)}`;
  if (value === null || value === undefined) return overflow ? null : "gave nothing";
  if ("boolean" in expected) {
    const truth =
      value === true ||
      value === 1 ||
      value === 1n ||
      value === "1" ||
      value === "true" ||
      value === "t";
    return truth === expected.boolean ? null : `gave ${String(text)}`;
  }
  if ("exact" in expected) {
    const got = canonical(String(text));
    return got === expected.exact.toString() ? null : `gave ${String(text)}`;
  }
  const number = Number(typeof value === "bigint" ? value.toString() : String(value));
  // Past the type's range: infinite or missing, or the number itself where the engine went wider.
  if (overflow && !Number.isFinite(number)) return null;
  // A 32-bit float is the same number when it reads back as the same float.
  if (type.max === FLOAT32 && Math.fround(number) === Math.fround(expected.float)) return null;
  const tolerance = 1e-12 * Math.max(1, Math.abs(expected.float), scale);
  return Math.abs(number - expected.float) <= tolerance ||
    Number(number.toPrecision(12)) === Number(expected.float.toPrecision(12))
    ? null
    : `gave ${String(text)}`;
}

forEachEngine(({ engines, descriptor, it: each_ }) => {
  const it = each_;
  beforeAll(async () => {
    for (const engine of engines) {
      const types = engine.descriptor.numberTypes;
      const columns: [string, string][] = [
        ["id", engine.descriptor.types.integer],
        ...types.map((type, index): [string, string] => [`n${index}`, type.sql]),
      ];
      const rows = Array.from({ length: rowsFor(types) }, (_, row) => [
        row + 1,
        ...types.map((type) => valuesOf(type)[row] ?? null),
      ]);
      await engine.create(TABLE, columns, rows as SqlParam[][]);
    }
  });

  /** Whether the engine's dialect refuses a calculation on a type, as past what it computes exactly. */
  const refuses = (engine: Engine, name: string, type: NumberType): boolean =>
    engine.descriptor.differences.refusedNumbers?.by[name]?.includes(type.sql) === true;
  const PAST_THE_LARGEST = "declared with more digits than it computes exactly";

  for (const through of THROUGH) {
    describe(`typed-column vectors, read as a ${through}`, () => {
      for (const scalar of SCALARS) {
        it(scalar.name, async () => {
          const [engine] = engines;
          if (engine === undefined) return;
          const wrong: string[] = [];
          for (const [index, type] of engine.descriptor.numberTypes.entries()) {
            const values = valuesOf(type);
            const stage = (row?: number): Stage => ({
              custom: [{ name: "v", expr: scalar.expr(col(`n${index}`)) }],
              ...(row === undefined ? {} : { filters: [call("=", [col("id"), lit(row)])] }),
              fields: [col("id"), { type: "custom", name: "v" }],
              orderBy: [{ by: col("id"), direction: "asc" }],
            });
            let outcomes = await runStages(engine, [stage()], through);
            // A failure of the whole column is looked for row by row.
            if (
              !("refused" in outcomes) &&
              outcomes.length === 1 &&
              "failed" in (outcomes[0] as Outcome)
            ) {
              const each: Outcome[] = [];
              for (let row = 1; row <= values.length; row++) {
                const single = await runStages(engine, [stage(row)], through);
                each.push("refused" in single ? single : (single[0] as Outcome));
              }
              outcomes = each;
            }
            if (refuses(engine, scalar.name, type)) {
              const refused = "refused" in outcomes ? outcomes.refused : "";
              if (!refused.includes(PAST_THE_LARGEST)) wrong.push(`${type.sql}: not refused`);
              continue;
            }
            values.forEach((value, row) => {
              const expected = scalar.expect(value, type);
              if (expected === undefined) return;
              const outcome = "refused" in outcomes ? outcomes : outcomes[row];
              const problem =
                outcome === undefined
                  ? "no row"
                  : check(expected, outcome, type, Math.abs(Number(value)));
              if (problem !== null) wrong.push(`${type.sql} ${value}: ${problem}`);
            });
          }
          expect(wrong).toEqual([]);
        });
      }

      it("sort by a choice between a column and a constant", async () => {
        const [engine] = engines;
        if (engine === undefined) return;
        const wrong: string[] = [];
        for (const [index, type] of engine.descriptor.numberTypes.entries()) {
          const x = col(`n${index}`);
          for (const [name, expr] of [
            ["coalesce", call("coalesce", [x, lit(0)])],
            ["case", call("case", [call(">", [x, lit(0)]), x, lit(0)])],
          ] as const) {
            const outcomes = await runStages(
              engine,
              [
                {
                  custom: [{ name: "v", expr }],
                  fields: [col("id"), { type: "custom", name: "v" }],
                  orderBy: [{ by: { type: "custom", name: "v" }, direction: "asc" }],
                },
              ],
              through,
            );
            // As for every vector, only a type wider than 64 bits may fail.
            const failed = "refused" in outcomes ? [] : outcomes.filter((each) => "failed" in each);
            if (failed.length > 0 && !type.wide) {
              wrong.push(`${type.sql} ${name}: ${JSON.stringify(failed[0])}`);
            }
          }
        }
        expect(wrong).toEqual([]);
      });

      for (const aggregate of AGGREGATES) {
        it(aggregate.name, async () => {
          const [engine] = engines;
          if (engine === undefined) return;
          const wrong: string[] = [];
          for (const [index, type] of engine.descriptor.numberTypes.entries()) {
            const outcomes = await runStages(
              engine,
              [{ aggregations: [{ name: "v", expr: aggregate.expr(col(`n${index}`)) }] }],
              through,
            );
            if (refuses(engine, aggregate.name, type)) {
              const refused = "refused" in outcomes ? outcomes.refused : "";
              if (!refused.includes(PAST_THE_LARGEST)) wrong.push(`${type.sql}: not refused`);
              continue;
            }
            const outcome = "refused" in outcomes ? outcomes : outcomes[0];
            const values = valuesOf(type);
            const expected = aggregate.expect(values, type);
            const scale = Math.max(...values.map((value) => Math.abs(Number(value))));
            const problem =
              outcome === undefined ? "no row" : check(expected, outcome, type, scale);
            if (problem !== null) wrong.push(`${type.sql}: ${problem}`);
          }
          expect(wrong).toEqual([]);
        });
      }
    });
  }

  // ---------------------------------------------------------------------------
  // Booleans stored as numbers
  // ---------------------------------------------------------------------------

  /**
   * Columns offered as true or false that the engine stores as numbers
   * (`EngineDescriptor.flagTypes`). Any number but zero is true, wherever the
   * question reads the column, as it is on screen: compared, listed,
   * grouped, counted, and sorted.
   */
  const flagTypesOf = (engine: Engine): readonly FlagType[] => {
    const types = engine.descriptor.flagTypes;
    return isLacking(types) ? [] : types;
  };

  const FLAGS = "typed_flags";
  const NATIVE_FLAGS = "flags";

  type Truth = boolean | null;
  const truthOf = (value: number | null): Truth => (value === null ? null : value !== 0);

  /** The test table of flags: an id and one column per type, a value a row. */
  function flagRelation(engine: Engine): RelationInfo {
    const types = flagTypesOf(engine);
    return {
      schema: schemaOf(engine.id),
      name: FLAGS,
      displayName: FLAGS,
      columns: [
        info("id", "integer", engine.descriptor.types.integer),
        ...types.map((type, index) => info(`f${index}`, "boolean", type.sql)),
      ],
    };
  }

  /** Runs one step over the flags, as a table or as a native question; the rows as the engine gives them. */
  async function flagRows(engine: Engine, stage: Stage, through: Through): Promise<unknown[][]> {
    const native = through === "native question";
    const relation = flagRelation(engine);
    const query: StructuredQuery = {
      type: "structured",
      version: 1,
      datasourceId: DATASOURCE,
      source: native
        ? { type: "question", questionId: NATIVE_FLAGS }
        : { type: "table", schema: schemaOf(engine.id), table: FLAGS },
      stages: [stage],
    };
    const columns: QueryColumn[] = relation.columns.map((column) => ({
      name: column.name,
      displayName: column.displayName,
      baseType: column.baseType,
      kind: "raw",
      role: "dimension",
      databaseType: column.databaseType ?? undefined,
    }));
    const resolved = resolve(
      query,
      metadataFrom([relation], { [NATIVE_FLAGS]: { name: "Flags", columns } }),
    );
    expect(resolved.diagnostics).toEqual([]);
    const text = `select ${relation.columns
      .map((column) => engine.dialect.quoteIdentifier(column.name))
      .join(", ")} from ${nativeTable(engine, FLAGS)}`;
    const compiled = compile(resolved, engine.dialect, {
      reportTimeZone: "UTC",
      weekStart: 1,
      questions: {
        [NATIVE_FLAGS]: {
          type: "native",
          query: {
            type: "native",
            version: 1,
            datasourceId: DATASOURCE,
            language: "sql",
            text,
            tags: [],
          },
          values: {},
        },
      },
    });
    return engine.raw(compiled.request.text, compiled.request.params, compiled.request.kinds);
  }

  /** A value the engine gave for a boolean: true, false, or missing. */
  const truthGiven = (value: unknown): Truth =>
    value === null || value === undefined
      ? null
      : value instanceof Uint8Array
        ? value.some((byte) => byte !== 0)
        : Number(value) !== 0;

  const FLAG_SCALARS: { name: string; expr: (b: Expr) => Expr; expect: (t: Truth) => unknown }[] = [
    { name: "the flag", expr: (b) => b, expect: (t) => t },
    { name: "= true", expr: (b) => call("=", [b, lit(true)]), expect: (t) => t === true },
    { name: "= false", expr: (b) => call("=", [b, lit(false)]), expect: (t) => t === false },
    { name: "!= true", expr: (b) => call("!=", [b, lit(true)]), expect: (t) => t !== true },
    { name: "!= false", expr: (b) => call("!=", [b, lit(false)]), expect: (t) => t !== false },
    { name: "in (true)", expr: (b) => call("in", [b, lit(true)]), expect: (t) => t === true },
    {
      name: "in (false, missing)",
      expr: (b) => call("in", [b, lit(false), lit(null)]),
      expect: (t) => t !== true,
    },
    {
      name: "not-in (true)",
      expr: (b) => call("not-in", [b, lit(true)]),
      expect: (t) => t !== true,
    },
    { name: "is-null", expr: (b) => call("is-null", [b]), expect: (t) => t === null },
    { name: "not-null", expr: (b) => call("not-null", [b]), expect: (t) => t !== null },
    { name: "and", expr: (b) => call("and", [b, lit(true)]), expect: (t) => t === true },
    { name: "or", expr: (b) => call("or", [b, lit(false)]), expect: (t) => t === true },
    { name: "not", expr: (b) => call("not", [b]), expect: (t) => t !== true },
    {
      name: "case",
      expr: (b) => call("case", [b, lit(1), lit(0)]),
      expect: (t) => (t === true ? 1 : 0),
    },
    {
      name: "coalesce",
      expr: (b) => call("coalesce", [b, lit(false)]),
      expect: (t) => t === true,
    },
  ];

  const FLAG_AGGREGATES: {
    name: string;
    expr: (b: Expr) => Expr;
    expect: (truths: Truth[]) => unknown;
  }[] = [
    {
      name: "count",
      expr: (b) => call("count", [b]),
      expect: (truths) => truths.filter((t) => t !== null).length,
    },
    {
      name: "count-distinct",
      expr: (b) => call("count-distinct", [b]),
      expect: (truths) => new Set(truths.filter((t) => t !== null)).size,
    },
    {
      name: "count-if",
      expr: (b) => call("count-if", [b]),
      expect: (truths) => truths.filter((t) => t === true).length,
    },
    {
      name: "sum-if",
      expr: (b) => call("sum-if", [col("id"), b]),
      expect: (truths) =>
        truths.reduce<number>((total, t, row) => (t === true ? total + row + 1 : total), 0),
    },
    {
      name: "share",
      expr: (b) => call("share", [b]),
      expect: (truths) => truths.filter((t) => t === true).length / truths.length,
    },
  ];

  const flagsLacking = isLacking(descriptor.flagTypes) ? descriptor.flagTypes.lacking : undefined;
  beforeAll(async () => {
    for (const engine of engines) {
      const types = flagTypesOf(engine);
      if (types.length === 0) continue;
      const rows = Math.max(...types.map((type) => type.values.length));
      await engine.create(
        FLAGS,
        [
          ["id", engine.descriptor.types.integer],
          ...types.map((type, index): [string, string] => [`f${index}`, type.sql]),
        ],
        Array.from({ length: rows }, (_, row) => [
          row + 1,
          ...types.map((type) => type.values[row] ?? null),
        ]),
      );
    }
  });

  for (const through of THROUGH) {
    describe(`booleans stored as numbers, read as a ${through}`, () => {
      const it = skippingFor(each_, flagsLacking);
      const each =
        (fn: (b: Expr, truths: Truth[], sql: string) => Promise<string[]>) => async () => {
          const [engine] = engines;
          if (engine === undefined) return;
          const types = flagTypesOf(engine);
          const rows = Math.max(...types.map((type) => type.values.length));
          const wrong: string[] = [];
          for (const [index, type] of types.entries()) {
            const truths = Array.from({ length: rows }, (_, row) =>
              truthOf(type.values[row] ?? null),
            );
            wrong.push(...(await fn(col(`f${index}`), truths, type.sql)));
          }
          expect(wrong).toEqual([]);
        };
      const given = (value: unknown, expected: unknown) =>
        typeof expected === "boolean" || expected === null ? truthGiven(value) : Number(value);

      for (const scalar of FLAG_SCALARS)
        it(scalar.name, async () =>
          each(async (b, truths, sql) => {
            const engine = engines[0] as Engine;
            const rows = await flagRows(
              engine,
              {
                custom: [{ name: "v", expr: scalar.expr(b) }],
                fields: [col("id"), { type: "custom", name: "v" }],
                orderBy: [{ by: col("id"), direction: "asc" }],
              },
              through,
            );
            return truths.flatMap((t, row) => {
              const expected = scalar.expect(t);
              const got = given(rows[row]?.[1], expected);
              return got === expected ? [] : [`${sql} holding ${String(t)}: gave ${String(got)}`];
            });
          })(),
        );

      for (const aggregate of FLAG_AGGREGATES)
        it(aggregate.name, async () =>
          each(async (b, truths, sql) => {
            const engine = engines[0] as Engine;
            const rows = await flagRows(
              engine,
              { aggregations: [{ name: "v", expr: aggregate.expr(b) }] },
              through,
            );
            const expected = aggregate.expect(truths);
            const got = Number(rows[0]?.[0]);
            return got === expected
              ? []
              : [`${sql}: gave ${String(rows[0]?.[0])}, not ${expected}`];
          })(),
        );

      it("groups true as one, filters it, and sorts it", async () =>
        each(async (b, truths, sql) => {
          const engine = engines[0] as Engine;
          const wrong: string[] = [];
          const groups = await flagRows(
            engine,
            {
              breakouts: [{ name: "b", expr: b }],
              aggregations: [{ name: "n", expr: call("count", []) }],
            },
            through,
          );
          const count = (truth: Truth) => truths.filter((t) => t === truth).length;
          const expectedGroups = ([false, true, null] as const)
            .filter((truth) => count(truth) > 0)
            .map((truth) => [truth, count(truth)]);
          const gotGroups = groups.map((row) => [truthGiven(row[0]), Number(row[1])]);
          if (JSON.stringify(gotGroups) !== JSON.stringify(expectedGroups)) {
            wrong.push(`${sql} grouped: ${JSON.stringify(gotGroups)}`);
          }
          for (const truth of [true, false]) {
            const found = await flagRows(
              engine,
              {
                filters: [call("=", [b, lit(truth)])],
                fields: [col("id")],
                orderBy: [{ by: col("id"), direction: "asc" }],
              },
              through,
            );
            const ids = truths.flatMap((t, row) => (t === truth ? [row + 1] : []));
            if (JSON.stringify(found.map((row) => Number(row[0]))) !== JSON.stringify(ids)) {
              wrong.push(`${sql} filtered for ${truth}: ${JSON.stringify(found)}`);
            }
          }
          const sorted = await flagRows(
            engine,
            {
              fields: [col("id")],
              orderBy: [
                { by: b, direction: "asc" },
                { by: col("id"), direction: "asc" },
              ],
            },
            through,
          );
          const rank = (t: Truth) => (t === false ? 0 : t === true ? 1 : 2);
          const order = truths
            .map((t, row) => ({ t, id: row + 1 }))
            .sort((x, y) => rank(x.t) - rank(y.t) || x.id - y.id)
            .map((row) => row.id);
          if (JSON.stringify(sorted.map((row) => Number(row[0]))) !== JSON.stringify(order)) {
            wrong.push(`${sql} sorted: ${JSON.stringify(sorted)}`);
          }
          return wrong;
        })());
    });
  }
});
