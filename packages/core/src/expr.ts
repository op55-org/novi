import { z } from "zod";
import { type Json, jsonSchema } from "./types.ts";

/**
 * Expressions: the one language of filters, custom columns, groupings,
 * aggregations, join conditions, and row policies.
 *
 * An expression is a column, a custom column, a literal, a user attribute, or
 * a call of a function. `@novi/query` holds the registry of functions (their
 * kinds and signatures) and checks expressions against it; `@novi/sql` writes
 * them for each dialect. This file only gives their shape.
 */

/**
 * A column of the stage's input.
 *
 * - Alone, `name` is a column of what the stage reads: the query's source in
 *   the first stage, the output of the stage before in later ones.
 * - With `join`, it is a column of the join with that alias.
 * - With `via`, it is a column of the table reached by following foreign keys
 *   from the input: `{ name: "category", via: ["product_id"] }` is the
 *   category of the order's product. The compiler adds the left joins this
 *   needs, one per distinct path. `via` applies to the first stage only.
 *
 * `join` and `via` do not combine.
 */
export interface ColumnExpr {
  type: "column";
  name: string;
  join?: string | undefined;
  via?: string[] | undefined;
}

/** A custom column of the same stage, by its name. */
export interface CustomExpr {
  type: "custom";
  name: string;
}

/**
 * A constant. `as` says what a string stands for when it is not text:
 * `date` is `YYYY-MM-DD`; `datetime` is an ISO 8601 instant, or a local date
 * and time read in the query's time zone; `number` is an exact number
 * written in decimal digits (`9007199254740993`, `-0.123456789012345678`),
 * for values a double would not hold exactly. It is bound as text and cast
 * by the dialect to an exact number.
 */
export interface LiteralExpr {
  type: "literal";
  value: string | number | boolean | null;
  as?: "date" | "datetime" | "number" | undefined;
}

/**
 * An attribute of the user running the query (`region`, `tenant_id`). Valid in
 * row policies only; the server replaces it with a literal (or a list of them)
 * before compiling. A user without the attribute matches no rows.
 */
export interface AttributeExpr {
  type: "attribute";
  name: string;
}

/** A call of a registry function: an operator, a scalar function, or an aggregate. */
export interface CallExpr {
  type: "call";
  fn: string;
  args: Expr[];
  /** Named options of the function, such as `{ unit: "month" }`. */
  options?: Record<string, Json> | undefined;
}

export type Expr = ColumnExpr | CustomExpr | LiteralExpr | AttributeExpr | CallExpr;

/** Column and alias names as databases hold them: anything, within reason. */
export const identifierSchema = z.string().min(1).max(255);

/**
 * A schema's name: one name as databases hold them, or, where the engine
 * keeps schemas in catalogs (`NativeSyntax.catalogs`), two and a dot.
 */
export const schemaNameSchema = z.string().min(1).max(511);

/**
 * Names Novi makes: of joins, custom columns, groupings, and aggregations.
 * `@novi/query` assigns one when the part is added and it never changes, so
 * later stages, chart settings, and dashboard wiring can refer to it; what
 * people read and edit is the display name.
 */
export const nameSchema = z
  .string()
  .regex(/^[A-Za-z_][A-Za-z0-9_]*$/)
  .max(64);

export const columnExprSchema = z
  .strictObject({
    type: z.literal("column"),
    name: identifierSchema,
    join: nameSchema.optional(),
    via: z.array(identifierSchema).min(1).max(4).optional(),
  })
  .refine((column) => column.join === undefined || column.via === undefined, {
    message: "A column is read through a join or through foreign keys, not both.",
  });

export const customExprSchema = z.strictObject({
  type: z.literal("custom"),
  name: nameSchema,
});

export const literalExprSchema = z.strictObject({
  type: z.literal("literal"),
  value: z.union([z.string().max(100_000), z.number(), z.boolean(), z.null()]),
  as: z.enum(["date", "datetime", "number"]).optional(),
});

export const attributeExprSchema = z.strictObject({
  type: z.literal("attribute"),
  name: z.string().min(1).max(128),
});

/**
 * How deeply calls may nest in one expression. Questions people build nest a
 * handful of levels; this bound keeps parsing, resolving, and compiling far
 * from the stack's limit. Deeper expressions are refused when parsed.
 */
export const MAX_EXPR_DEPTH = 64;

/** How many values one call may be given. */
export const MAX_CALL_ARGS = 1000;

/**
 * How deeply calls nest in a value, counted without recursion so any input
 * can be measured; stops counting past `limit`.
 */
export function exprDepth(value: unknown, limit = MAX_EXPR_DEPTH): number {
  let deepest = 0;
  const stack: { value: unknown; depth: number }[] = [{ value, depth: 1 }];
  while (stack.length > 0) {
    const { value: node, depth } = stack.pop() as { value: unknown; depth: number };
    if (depth > deepest) deepest = depth;
    if (deepest > limit) return deepest;
    if (typeof node !== "object" || node === null) continue;
    const args = (node as { args?: unknown }).args;
    if (!Array.isArray(args)) continue;
    for (const arg of args) stack.push({ value: arg, depth: depth + 1 });
  }
  return deepest;
}

/** The shape of an expression, nested without a bound; `exprSchema` bounds it. */
const exprShape: z.ZodType<Expr> = z.lazy(() =>
  z.union([
    columnExprSchema,
    customExprSchema,
    literalExprSchema,
    attributeExprSchema,
    z.strictObject({
      type: z.literal("call"),
      fn: z.string().min(1).max(64),
      args: z.array(exprShape).max(MAX_CALL_ARGS),
      options: z.record(z.string(), jsonSchema).optional(),
    }),
  ]),
);

/** An expression, refused when its calls nest deeper than `MAX_EXPR_DEPTH`. */
export const exprSchema: z.ZodType<Expr> = z
  .unknown()
  .refine((value) => exprDepth(value) <= MAX_EXPR_DEPTH, {
    error: `This expression nests more than ${MAX_EXPR_DEPTH} levels deep. Split it into custom columns.`,
    abort: true,
  })
  .pipe(exprShape);

/** An expression with the name its values take in the stage's output. */
export interface NamedExpr {
  /** Stable, assigned once (see `nameSchema`). */
  name: string;
  expr: Expr;
  /** What people see; made from the expression when absent. */
  displayName?: string | undefined;
}

export const namedExprSchema: z.ZodType<NamedExpr> = z.strictObject({
  name: nameSchema,
  expr: exprSchema,
  displayName: z.string().max(255).optional(),
});

// Builders, for code that writes expressions by hand (tests, defaults, the builder's reducers).

export function col(name: string, from?: { join: string } | { via: string[] }): ColumnExpr {
  if (from === undefined) return { type: "column", name };
  return "join" in from
    ? { type: "column", name, join: from.join }
    : { type: "column", name, via: from.via };
}

export const custom = (name: string): CustomExpr => ({ type: "custom", name });

export const lit = (value: LiteralExpr["value"], as?: LiteralExpr["as"]): LiteralExpr =>
  as === undefined ? { type: "literal", value } : { type: "literal", value, as };

export const attr = (name: string): AttributeExpr => ({ type: "attribute", name });

export const call = (fn: string, args: Expr[], options?: Record<string, Json>): CallExpr =>
  options === undefined ? { type: "call", fn, args } : { type: "call", fn, args, options };

/** Calls `visit` for `expr` and every expression inside it, outermost first. */
export function walkExpr(expr: Expr, visit: (expr: Expr) => void): void {
  visit(expr);
  if (expr.type === "call") for (const arg of expr.args) walkExpr(arg, visit);
}

/** A copy of `expr` with `replace` applied to each expression, innermost first. */
export function mapExpr(expr: Expr, replace: (expr: Expr) => Expr): Expr {
  if (expr.type !== "call") return replace(expr);
  return replace({ ...expr, args: expr.args.map((arg) => mapExpr(arg, replace)) });
}
