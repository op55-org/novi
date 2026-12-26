import { createHash } from "node:crypto";
import type { Drawn } from "../../src/index.ts";
import { noticeTexts } from "../../src/index.ts";

/**
 * The suite's account of what a stored document draws, as data and never
 * as pixels: the drawing the visualization made, walked whole, with each
 * table Herceg is handed reduced to its rows, its fields and their kinds,
 * and each field’s values (a digest for long columns); the notices beside it, in their
 * words; and the settings it set aside. The reading tests check that
 * the marks draw what their specifications say.
 */
export function accountOf(drawn: Drawn): Json {
  return {
    type: drawn.type,
    drawing: walk(drawn.drawing),
    notices: noticeTexts(drawn.notices),
    setAside: drawn.changed.map((issue) => `${issue.key}: ${issue.message}`),
  };
}

/** What an account holds: JSON, keys in order. */
export type Json = null | boolean | number | string | Json[] | { [key: string]: Json };

/** Whether a value is a table Herceg reads: it answers for its fields and their kinds. */
function isTable(value: object): value is {
  length: number;
  fields(): string[];
  kind(field: string): string;
  value(field: string, row: number): unknown;
} {
  return (
    "fields" in value &&
    typeof value.fields === "function" &&
    "kind" in value &&
    typeof value.kind === "function" &&
    "length" in value
  );
}

/**
 * A value walked: tables reduced, functions named, keys in order, typed
 * arrays digested; an object met again within itself is named, not
 * walked (`within`: the objects on the path to it).
 */
function walk(value: unknown, within = new Set<object>()): Json {
  if (value === null || value === undefined) return null;
  if (typeof value === "function") return "(a function)";
  if (typeof value === "number") return Number.isFinite(value) ? value : String(value);
  if (typeof value === "string" || typeof value === "boolean") return value;
  if (typeof value === "bigint") return `${value}n`;
  if (typeof value !== "object") return String(value);
  if (isTable(value)) {
    const fields: { [key: string]: Json } = {};
    for (const field of [...value.fields()].sort()) {
      const values = Array.from({ length: value.length }, (_, row) => value.value(field, row));
      fields[field] = { kind: value.kind(field), values: series(values) };
    }
    return { rows: value.length, fields };
  }
  if (ArrayBuffer.isView(value)) {
    return {
      kind: value.constructor.name,
      values: series(Array.from(value as unknown as ArrayLike<number>)),
    };
  }
  if (within.has(value)) return "(itself)";
  within.add(value);
  try {
    if (Array.isArray(value)) return value.map((one) => walk(one, within));
    // A built mark: the spec it holds, and the tables it reads (a network's
    // things beside its links).
    if ("spec" in value && "table" in value) {
      const { spec, table } = value as { spec: unknown; table: unknown };
      const nodes = "nodes" in value ? value.nodes : undefined;
      return {
        mark: walk(spec, within),
        table: walk(table, within),
        ...(nodes === undefined ? {} : { nodes: walk(nodes, within) }),
      };
    }
    const out: { [key: string]: Json } = {};
    for (const key of Object.keys(value).sort()) {
      const own = (value as Record<string, unknown>)[key];
      if (own !== undefined) out[key] = walk(own, within);
    }
    return out;
  } finally {
    within.delete(value);
  }
}

/** Keep short columns readable. Hash the same representation for longer ones. */
function series(values: readonly unknown[]): Json {
  const data = values.map((value) => walk(value));
  return values.length <= 16
    ? data
    : createHash("sha256").update(JSON.stringify(data)).digest("hex");
}
