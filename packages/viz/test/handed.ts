import type { ChartMark } from "herceg";
import type { HercegTable } from "../src/index.ts";

/**
 * What each Herceg mark was handed: the table (or row view) it reads and
 * the spec it holds, both public on a built mark (`mark.table`,
 * `mark.spec`). A drawing's own account of its marks (`MarkInfo.table`)
 * is held to this one, never read in its place.
 */

/** A mark's own table, and the spec it holds. */
export interface Handed {
  table: HercegTable;
  spec: Readonly<Record<string, unknown>>;
}

/** Whether a value is a table a mark reads: it answers for its fields' kinds and values. */
function isTable(value: unknown): value is HercegTable {
  return (
    value !== null &&
    typeof value === "object" &&
    "kind" in value &&
    typeof value.kind === "function" &&
    "length" in value
  );
}

/**
 * What a mark was handed: its table and spec, or undefined for a mark of
 * no table (a rule, a text at fixed places).
 */
export function handed(mark: ChartMark | unknown): Handed | undefined {
  if (mark === null || typeof mark !== "object" || !("spec" in mark) || !("table" in mark)) {
    return undefined;
  }
  const { table, spec } = mark as { table: unknown; spec: unknown };
  if (!isTable(table) || spec === null || typeof spec !== "object") return undefined;
  return { table, spec: spec as Readonly<Record<string, unknown>> };
}
