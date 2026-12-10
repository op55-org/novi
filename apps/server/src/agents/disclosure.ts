import { type ToolFieldKind, toolFields } from "@novi/core";
import type { z } from "zod";

/**
 * What results of names and structure alone may hold of a tool's answer,
 * decided here for every tool, by what each field of its output schema is
 * marked to hold (`holds` in `@novi/core`'s `agent-tools.ts`, which has the
 * rule): a field that holds `content` is null, a query written by hand is
 * null, and everything else is as the tool answered. Tools answer in full;
 * `callTool` passes every answer through `withhold` where results hold
 * metadata alone, before the answer is checked against its schema.
 */

/** An answer with what was left out of it, by path. */
export interface Withheld<T> {
  value: T;
  /** Paths of the fields left out, such as `data.dashboard.cards[2].url`. */
  paths: string[];
}

/** What a schema, or any wrapper of it, is marked to hold; undefined for none. */
export function markOf(schema: z.ZodType): ToolFieldKind | undefined {
  for (let at: z.ZodType | undefined = schema, depth = 0; at && depth < 8; depth++) {
    const marked = toolFields.get(at)?.holds;
    if (marked) return marked;
    at = innerOf(at);
  }
  return undefined;
}

/** The schema a wrapper (optional, nullable, default, readonly, a pipe's input) holds. */
export function innerOf(schema: z.ZodType): z.ZodType | undefined {
  const def = schema._zod.def as { type: string; innerType?: z.ZodType; in?: z.ZodType };
  switch (def.type) {
    case "optional":
    case "nullable":
    case "default":
    case "prefault":
    case "readonly":
    case "nonoptional":
    case "catch":
      return def.innerType;
    case "pipe":
      return def.in;
    default:
      return undefined;
  }
}

/** Whether a query document is one written by hand. */
const writtenByHand = (value: unknown): boolean =>
  typeof value === "object" && value !== null && (value as { type?: unknown }).type === "native";

/**
 * `value`, an answer of `schema`, as results of names and structure alone
 * may hold it. Throws for a field that holds rows: no tool that answers
 * with rows is offered where results hold metadata alone.
 */
export function withhold<T>(schema: z.ZodType, value: T): Withheld<T> {
  const paths: string[] = [];
  const shown = walk(schema, value, "", paths);
  return { value: shown as T, paths };
}

function walk(schema: z.ZodType, value: unknown, path: string, paths: string[]): unknown {
  const mark = markOf(schema);
  if (mark === "content") {
    if (value !== null && value !== undefined) paths.push(path);
    return value === undefined ? undefined : null;
  }
  if (mark === "query") {
    if (!writtenByHand(value)) return value;
    paths.push(path);
    return null;
  }
  if (mark === "rows") {
    throw new Error(`A tool answered with rows where results hold metadata alone (${path}).`);
  }
  if (mark !== undefined || value === null || value === undefined) return value;
  const inner = innerOf(schema);
  if (inner) return walk(inner, value, path, paths);
  const def = schema._zod.def as {
    type: string;
    shape?: Record<string, z.ZodType>;
    element?: z.ZodType;
    options?: readonly z.ZodType[];
    getter?: () => z.ZodType;
  };
  switch (def.type) {
    case "object": {
      if (typeof value !== "object" || Array.isArray(value)) return value;
      const out: Record<string, unknown> = {};
      for (const [key, field] of Object.entries(value as Record<string, unknown>)) {
        const fieldSchema = def.shape?.[key];
        out[key] = fieldSchema ? walk(fieldSchema, field, join(path, key), paths) : field;
      }
      return out;
    }
    case "array":
      return Array.isArray(value) && def.element
        ? value.map((item, index) =>
            walk(def.element as z.ZodType, item, `${path}[${index}]`, paths),
          )
        : value;
    case "union": {
      // The option the value is: a discriminated union's by its key, any other's by parsing.
      const option = def.options?.find((each) => each.safeParse(value).success);
      return option ? walk(option, value, path, paths) : value;
    }
    case "lazy":
      return def.getter ? walk(def.getter(), value, path, paths) : value;
    default:
      return value;
  }
}

const join = (path: string, key: string) => (path === "" ? key : `${path}.${key}`);
