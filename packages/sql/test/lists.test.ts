import type { Expr, RelationInfo } from "@novi/core";
import { call, col, lit } from "@novi/core";
import { beforeAll, describe, expect } from "vitest";
import type { SqlParam } from "../src/index.ts";
import { exact, filtered, kept } from "./choices.ts";
import { isLacking, type Lacking } from "./engines/descriptor.ts";
import { type Engine, forEachEngine } from "./engines.ts";
import { describedColumn, schemaOf } from "./fixtures.ts";
import { bindsOrRefuses } from "./harness.ts";

/**
 * A list of choices (`in`) matches a value equal to one of them, compared
 * exactly, the same on every engine. A choice that cannot be a value of
 * the column's type (a fraction against whole numbers, a number past the
 * type's range, more places than a decimal keeps) matches nothing, and the
 * rest of the list still applies. ClickHouse binds a list as one array in
 * the column's own type, so it is one parameter whatever its length.
 */

/**
 * A whole-number, a decimal, and a double column type of an engine. Where
 * it has no decimals, its `d` is a double, and the decimal cases are not
 * asked of it.
 */
function typesOf({ descriptor }: Engine): {
  whole: string;
  decimal: string | Lacking;
  double: string;
} {
  const { decimals, types } = descriptor;
  return {
    whole: types.bigint,
    decimal: isLacking(decimals) ? decimals : decimals.type(19, 4),
    double: types.double,
  };
}

/** Rows: id, a whole number, a decimal, a double. */
const ROWS: SqlParam[][] = [
  [1, "9007199254740993", "1.0001", 0.1],
  [2, "9007199254740995", "2.5", 2],
  [3, "1", "123456789012345.6789", 9007199254740992],
  [4, "-1", "-0.0001", -1.5],
  [5, null, null, null],
];

forEachEngine(({ engines, it }) => {
  beforeAll(async () => {
    for (const engine of engines) {
      const { whole, decimal, double } = typesOf(engine);
      await engine.create(
        "choices",
        [
          ["id", engine.descriptor.types.integer],
          ["w", whole],
          ["d", isLacking(decimal) ? double : decimal],
          ["f", double],
        ],
        ROWS.map((row): SqlParam[] =>
          isLacking(decimal) ? [row[0], row[1], row[3], row[3]].map((value) => value ?? null) : row,
        ),
      );
    }
  });

  function relation(engine: Engine): RelationInfo {
    const { whole, decimal, double } = typesOf(engine);
    return {
      schema: schemaOf(engine.id),
      name: "choices",
      displayName: "choices",
      columns: [
        describedColumn("id", "integer", engine.descriptor.types.integer),
        describedColumn("w", "integer", whole),
        isLacking(decimal)
          ? describedColumn("d", "float", double)
          : describedColumn("d", "decimal", decimal),
        describedColumn("f", "float", double),
      ],
    };
  }

  /** The exact numbers a filter asks, as their digits. */
  const exactChoices = (filter: Expr): string[] =>
    filter.type === "call"
      ? filter.args.flatMap((arg) =>
          arg.type === "literal" && typeof arg.value === "string" ? [arg.value] : [],
        )
      : [];

  /**
   * Lists of choices, and the rows each keeps on every engine. A dialect that
   * cannot bind one of the exact numbers asked as written (SQLite: a whole
   * number past 64 bits, more digits with a fraction than a double keeps)
   * refuses the question when those digits need to be bound.
   */
  const CASES: { name: string; filter: Expr; ids: number[] }[] = [
    {
      name: "two identifiers past 2^53, compared exactly",
      filter: call("in", [col("w"), exact("9007199254740993"), exact("9007199254740995")]),
      ids: [1, 2],
    },
    {
      name: "one identifier past 2^53, the only choice",
      filter: call("in", [col("w"), exact("9007199254740993")]),
      ids: [1],
    },
    {
      name: "one identifier past 2^53 beside the double that rounds it",
      filter: call("in", [col("w"), exact("9007199254740995"), exact("9007199254740992")]),
      ids: [2],
    },
    {
      name: "a fraction against whole numbers, beside choices that match",
      filter: call("in", [col("w"), exact("1.5"), exact("1.000"), lit(-1), lit(0.5)]),
      ids: [3, 4],
    },
    {
      name: "numbers past the type against whole numbers, beside a choice that matches",
      filter: call("in", [
        col("w"),
        exact("99999999999999999999999"),
        exact("-99999999999999999999999"),
        exact("9223372036854775808"),
        exact("9007199254740993"),
      ]),
      ids: [1],
    },
    {
      name: "a missing choice against whole numbers",
      filter: call("in", [col("w"), lit(null), exact("9007199254740993"), exact("2.5")]),
      ids: [1, 5],
    },
    {
      name: "decimals: equal with trailing zeros, not with more places",
      filter: call("in", [
        col("d"),
        exact("1.00010"),
        exact("2.50001"),
        exact("-0.0001"),
        lit(2.5),
      ]),
      ids: [1, 2, 4],
    },
    {
      name: "decimals: past the type, and with more digits than a double keeps",
      filter: call("in", [
        col("d"),
        exact("123456789012345.67890"),
        exact("1234567890123456789"),
        exact("1.00010"),
      ]),
      ids: [1, 3],
    },
    {
      name: "decimals: a whole number and doubles",
      filter: call("in", [col("d"), lit(0.1), exact("2"), lit(-0.0001)]),
      ids: [4],
    },
    {
      name: "doubles: an unrepresentable whole choice matches no row in a list",
      filter: call("in", [
        col("f"),
        exact("0.1"),
        exact("9007199254740993"),
        exact("-1.5"),
        lit(2),
      ]),
      ids: [1, 2, 4],
    },
    {
      name: "doubles: an unrepresentable whole number cannot select its neighbour",
      filter: call("=", [col("f"), exact("9007199254740993")]),
      ids: [],
    },
    {
      name: "doubles: an exact choice with zero decimal places cannot select its neighbour",
      filter: call("=", [exact(" 9007199254740993.0 "), col("f")]),
      ids: [],
    },
    {
      name: "whole numbers: an exactly representable large double cannot select its neighbour",
      filter: call("=", [col("w"), lit(9007199254740992)]),
      ids: [],
    },
    {
      name: "doubles: an exactly representable whole number past the safe range",
      filter: call("=", [col("f"), exact("9007199254740992")]),
      ids: [3],
    },
    {
      name: "doubles: a double is not less than the double nearest a number",
      filter: call("<", [col("f"), exact("9007199254740993")]),
      ids: [1, 2, 4],
    },
  ];

  describe("a list of choices", () => {
    for (const { name, filter, ids } of CASES) {
      it(`${name}, on every engine`, async (context) => {
        for (const engine of engines) {
          const { decimal } = typesOf(engine);
          if (name.startsWith("decimals") && isLacking(decimal)) {
            context.skip(decimal.lacking);
            return;
          }
          const query = filtered(engine, "choices", filter);
          if (
            !name.startsWith("doubles") &&
            exactChoices(filter).some((text) => bindsOrRefuses(engine.dialect, text) !== "bound")
          ) {
            await expect(kept(engine, [relation(engine)], query)).rejects.toThrow(
              /cannot hold the number .* exactly/,
            );
            continue;
          }
          const { ids: found, compiled } = await kept(engine, [relation(engine)], query);
          expect({ engine: engine.id, ids: found }).toEqual({ engine: engine.id, ids });
          // Where the engine takes a list as one value (`Dialect.bindList`), whatever its length.
          if (
            engine.dialect.bindList !== undefined &&
            filter.type === "call" &&
            filter.fn === "in"
          ) {
            expect(compiled.request.params.length).toBe(1);
          }
        }
      });
    }
  });
});
