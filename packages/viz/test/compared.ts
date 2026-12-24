import type { ResultSet } from "@novi/core";
import type { HercegTable } from "../src/index.ts";
import { fieldsOf, type Spec } from "./accounting.ts";
import { keyOf, rowValue } from "./placed.ts";

/**
 * What a segment whose items each stand for two rows of the result draws
 * between: worked out from those rows and where its ends stand, never from
 * what the drawing says of itself.
 */
export interface Compared {
  /** The number its ends are of, and the grouping whose two values they are at. */
  measure: string;
  by: string;
  /** The grouping its items are named by. */
  name: string;
  /** The values of `by` at its first end and at its second. */
  ends: [string, string];
}

/**
 * What a mark's pairs compare, or undefined where they are no such pairs:
 * one number at both ends of each, one value of a grouping at every first
 * end and another at every second, and one value of another grouping at
 * both rows of each, no two alike.
 */
export function comparedOf(
  spec: Spec,
  table: HercegTable,
  pairs: readonly (readonly number[])[] | undefined,
  result: ResultSet,
): Compared | undefined {
  if (spec.type !== "segment" || pairs === undefined) return undefined;
  const [from, to] = fieldsOf(spec, "x");
  if (from === undefined || to === undefined || pairs.length !== table.length) return undefined;
  if (pairs.some((rows) => rows.length !== 2)) return undefined;
  const keys = (name: string, end: number) =>
    pairs.map((rows) => keyOf(rowValue(result, name, rows[end] ?? -1)));
  const same = (a: readonly string[], b: readonly string[]) =>
    a.every((key, index) => key === b[index]);
  const drawn = [table.numbers(from), table.numbers(to)];
  // A number carried as digits stands at a double beside its value.
  const near = (value: number, at: number) => Math.abs(value - at) <= Math.abs(value) * 1e-15;
  const measure = result.columns.find(
    ({ name, role }) =>
      role === "measure" &&
      pairs.every((rows, item) =>
        rows.every((row, end) =>
          near(Number(rowValue(result, name, row) ?? Number.NaN), drawn[end]?.[item] ?? Number.NaN),
        ),
      ),
  )?.name;
  const groupings = result.columns.filter(({ role }) => role === "dimension");
  const by = groupings.find(({ name }) => {
    const [first, second] = [new Set(keys(name, 0)), new Set(keys(name, 1))];
    return first.size === 1 && second.size === 1 && [...first][0] !== [...second][0];
  })?.name;
  const name = groupings.find(
    (one) =>
      one.name !== by &&
      same(keys(one.name, 0), keys(one.name, 1)) &&
      new Set(keys(one.name, 0)).size === pairs.length,
  )?.name;
  if (measure === undefined || by === undefined || name === undefined) return undefined;
  return { measure, by, name, ends: [keys(by, 0)[0] ?? "", keys(by, 1)[0] ?? ""] };
}
