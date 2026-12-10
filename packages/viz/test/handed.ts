import type { ChartMark } from "herceg";
import type { HercegTable } from "../src/index.ts";

/**
 * What each Herceg mark was handed, as the renderer receives it: the table
 * (or row view) its function was called with, beside the spec the mark
 * holds. Herceg's public `ChartMark` exposes only its spec; the table a
 * built mark reads is internal to it, so the suite wraps the mark
 * functions themselves (`setup.ts` installs `recording` as the module
 * "herceg" for every test file) and reads the table from the call. A
 * drawing's own account of its marks (`MarkInfo.table`) is then held to
 * this one, never read in its place.
 */

/** A mark's own table, and the spec it holds. */
export interface Handed {
  table: HercegTable;
  spec: Readonly<Record<string, unknown>>;
}

const calls = new WeakMap<object, Handed>();

/** Whether the recorder is installed: a drawing made without it cannot be read. */
let installed = false;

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
 * Herceg's module with each mark function wrapped to record what it was
 * handed. A function whose result is no mark is passed through as it is.
 */
export function recording<M extends Record<string, unknown>>(module: M): M {
  installed = true;
  const out: Record<string, unknown> = { ...module };
  for (const [name, value] of Object.entries(module)) {
    // Mark functions are named in lower case; classes and constants are not wrapped.
    if (typeof value !== "function" || !/^[a-z]/.test(name)) continue;
    const own = value as (...args: unknown[]) => unknown;
    out[name] = (...args: unknown[]): unknown => {
      const made = own(...args);
      if (made !== null && typeof made === "object" && "spec" in made) {
        const [first] = args;
        const table = isTable(first)
          ? first
          : first !== null && typeof first === "object" && "table" in first && isTable(first.table)
            ? first.table
            : undefined;
        const spec = (made as { spec: unknown }).spec;
        if (table !== undefined && spec !== null && typeof spec === "object") {
          calls.set(made, { table, spec: spec as Readonly<Record<string, unknown>> });
        }
      }
      return made;
    };
  }
  return out as M;
}

/**
 * What a mark was handed: its table and spec, or undefined for a mark of
 * no table (a rule, a text at fixed places). Throws where the recorder is
 * not installed, so no reading silently falls back on what a drawing
 * declares.
 */
export function handed(mark: ChartMark | unknown): Handed | undefined {
  if (!installed) {
    throw new Error(
      "The suite reads what each mark was handed; run it with test/setup.ts as a setup file.",
    );
  }
  return mark !== null && typeof mark === "object" ? calls.get(mark) : undefined;
}
