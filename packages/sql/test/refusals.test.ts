import { type BaseType, call, col, type Expr, lit, metadataFrom } from "@novi/core";
import { builtinFunctions, resolve } from "@novi/query";
import { describe, expect, it } from "vitest";
import { type Dialect, type FunctionWriter, supportedFunctions, tryCompile } from "../src/index.ts";
import { DIALECTS } from "./dialects.ts";
import { DATASOURCE } from "./fixtures.ts";

/**
 * A call a dialect refuses because the database did not say how many digits
 * its numbers have. The refusal is recorded, and all that stands in the
 * call's place is what `unsupported` gave for it: a writer that went on
 * would write from a width it does not have. So it is alone, and inside
 * every other call that takes it, whose writer reads what stands there.
 */

const FUNCTIONS = builtinFunctions();

/** What a writer did that refused its call. */
interface Refusal {
  fn: string;
  /** The refusals it recorded. */
  messages: string[];
  /** Whether it gave anything but what stands for the first of them. */
  wentOn: boolean;
}

/** The dialect, its writers' refusals noted in `refusals`. */
function noting(dialect: Dialect, refusals: Refusal[]): Dialect {
  const noted =
    (fn: string, writer: FunctionWriter): FunctionWriter =>
    (context) => {
      const messages: string[] = [];
      let stands: unknown;
      const compiled = writer({
        ...context,
        unsupported: (message) => {
          const placeholder = context.unsupported(message);
          if (messages.push(message) === 1) stands = placeholder;
          return placeholder;
        },
      });
      if (messages.length > 0) refusals.push({ fn, messages, wentOn: compiled !== stands });
      return compiled;
    };
  const functions = Object.entries(dialect.functions).map(
    ([fn, writer]) => [fn, noted(fn, writer)] as const,
  );
  return { ...dialect, functions: Object.fromEntries(functions) };
}

const aggregates = (expr: Expr): boolean =>
  expr.type === "call" &&
  (FUNCTIONS.get(expr.fn)?.kind === "aggregate" || expr.args.some(aggregates));

/**
 * Compiles `expr` over a native question whose columns `a` and `b` have no
 * database type; undefined where the expression is no question.
 */
function compiled(dialect: Dialect, baseType: BaseType, expr: Expr) {
  const columns = ["a", "b"].map((name) => ({
    name,
    displayName: name,
    baseType,
    kind: "raw" as const,
    role: "dimension" as const,
  }));
  const resolved = resolve(
    {
      type: "structured",
      version: 1,
      datasourceId: DATASOURCE,
      source: { type: "question", questionId: "n" },
      stages: [
        aggregates(expr)
          ? { aggregations: [{ name: "v", expr }] }
          : { custom: [{ name: "v", expr }], fields: [{ type: "custom", name: "v" }] },
      ],
    },
    metadataFrom([], { n: { name: "N", columns } }),
  );
  if (resolved.diagnostics.length > 0) return undefined;
  const refusals: Refusal[] = [];
  const result = tryCompile(resolved, noting(dialect, refusals), {
    reportTimeZone: "UTC",
    weekStart: 1,
    questions: {
      n: {
        type: "native",
        query: {
          type: "native",
          version: 1,
          language: "sql",
          datasourceId: DATASOURCE,
          text: "select 1 as a, 2 as b",
          tags: [],
        },
        values: {},
      },
    },
  });
  return { refusals, said: result.ok ? [] : result.diagnostics.map((each) => each.message) };
}

/** Every call the dialect offers that takes `first`: alone, with the other column, or with a number. */
const callsOf = (dialect: Dialect, first: Expr): Expr[] =>
  [...supportedFunctions(dialect, FUNCTIONS)].flatMap((fn) =>
    fn === "bin"
      ? [call(fn, [first], { width: 10 })]
      : [[first], [first, col("b")], [first, lit(2)]].map((args) => call(fn, args)),
  );

/** The calls the dialect refuses over a column of `baseType`, each with why. */
const refused = (dialect: Dialect, baseType: BaseType) =>
  callsOf(dialect, col("a")).flatMap((expr) => {
    const answer = compiled(dialect, baseType, expr);
    return answer && answer.refusals.length > 0 ? [{ expr, ...answer }] : [];
  });

const TYPES = ["integer", "decimal"] as const;

describe("a call refused for want of a number's digits", () => {
  it.each(DIALECTS.map((dialect) => [dialect.id, dialect] as const))(
    "is recorded, and nothing is written past it, alone or inside another call: %s",
    (_, dialect) => {
      for (const baseType of TYPES) {
        for (const { expr, refusals, said } of refused(dialect, baseType)) {
          const why = refusals[0]?.messages ?? [];
          expect({ expr, refusals, said }).toEqual({
            expr,
            refusals: refusals.map(({ fn }) => ({ fn, messages: why, wentOn: false })),
            said: why,
          });
          for (const outer of callsOf(dialect, expr)) {
            const answer = compiled(dialect, baseType, outer);
            if (!answer) continue;
            expect({ outer, said: answer.said }).toEqual({
              outer,
              said: expect.arrayContaining(why),
            });
            expect({ outer, wentOn: answer.refusals.filter((each) => each.wentOn) }).toEqual({
              outer,
              wentOn: [],
            });
          }
        }
      }
    },
  );

  it("is what these dialects do", () => {
    const found = DIALECTS.map((dialect) => [
      dialect.id,
      [
        ...new Set(
          TYPES.flatMap((type) => refused(dialect, type))
            .flatMap(({ refusals }) => refusals)
            .map(({ fn }) => fn),
        ),
      ].sort(),
    ]);
    expect(Object.fromEntries(found)).toMatchObject({
      clickhouse: ["*", "+", "-", "bin", "ceil", "floor", "round", "sum"],
      duckdb: ["bin"],
      influxdb: ["sum"],
      mariadb: ["*", "+", "-", "sum"],
      mysql: ["*", "+", "-", "sum"],
    });
  });
});
