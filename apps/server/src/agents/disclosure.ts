import { type ToolFieldKind, toolFields } from "@novi/core";
import type { z } from "zod";

/**
 * What results of names and structure alone may hold of a tool's answer,
 * decided here for every tool, by what each field of its output schema is
 * marked to hold (`holds` in `@novi/core`'s `agent-tools.ts`, which has the
 * rule): a field that holds `content` is null, a query written by hand is
 * null, a built query keeps its shape with its values null, and everything
 * else is as the tool answered. Tools answer in full;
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
 * A built query document with the value of every literal it holds made
 * null (what its filters compare with, the constants of its expressions),
 * and whether any was there to leave out. Its shape, its columns, and the
 * functions it calls are kept: they are names and structure.
 */
function withoutValues(value: unknown): { value: unknown; left: boolean } {
  let left = false;
  const strip = (node: unknown): unknown => {
    if (Array.isArray(node)) return node.map(strip);
    if (typeof node !== "object" || node === null) return node;
    const record = node as Record<string, unknown>;
    if (record.type === "literal" && "value" in record) {
      if (record.value !== null) left = true;
      return { ...record, value: null };
    }
    return Object.fromEntries(Object.entries(record).map(([key, each]) => [key, strip(each)]));
  };
  const stripped = strip(value);
  return { value: stripped, left };
}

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
    if (writtenByHand(value)) {
      paths.push(path);
      return null;
    }
    // Words about a query (its sentence, its problems) are of one the agent sent: kept.
    if (typeof value !== "object" || value === null) return value;
    const shown = withoutValues(value);
    if (shown.left) paths.push(`${path}'s values`);
    return shown.value;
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

/**
 * What keeps the rule from deciding a tool's answer: each field that can
 * hold text and is not marked with what it holds, and each field marked to
 * hold content that cannot be left out (is not nullable). Empty for an
 * output schema the rule can decide; the registry refuses a tool otherwise.
 */
export function unclassified(schema: z.ZodType): string[] {
  const found: string[] = [];
  walkSchema(schema, "", found, 0);
  return found;
}

function walkSchema(schema: z.ZodType, path: string, found: string[], depth: number): void {
  if (depth > 40) return;
  const mark = markOf(schema);
  if (mark === "content") {
    if (!schema.safeParse(null).success) found.push(`${path}: holds content, but is not nullable`);
    return;
  }
  if (mark !== undefined) return;
  const inner = innerOf(schema);
  if (inner) {
    walkSchema(inner, path, found, depth + 1);
    return;
  }
  const def = schema._zod.def as {
    type: string;
    shape?: Record<string, z.ZodType>;
    element?: z.ZodType;
    options?: readonly z.ZodType[];
  };
  switch (def.type) {
    case "object":
      for (const [key, field] of Object.entries(def.shape ?? {})) {
        walkSchema(field, join(path, key), found, depth + 1);
      }
      return;
    case "array":
      if (def.element) walkSchema(def.element, `${path}[]`, found, depth + 1);
      return;
    case "union":
      for (const option of def.options ?? []) walkSchema(option, path, found, depth + 1);
      return;
    case "string":
    case "unknown":
    case "any":
    case "record":
    case "map":
    case "lazy":
    case "custom":
    case "tuple":
    case "intersection":
    case "set":
    case "template_literal":
      found.push(`${path}: can hold text, and says nothing of what it holds (${def.type})`);
      return;
    default:
      // Numbers, booleans, enums, literals, null: they hold no one's words.
      return;
  }
}
