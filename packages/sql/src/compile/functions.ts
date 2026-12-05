import type { BaseType } from "@novi/core";
import type {
  CallContext,
  Comparison,
  Compiled,
  Dialect,
  FunctionWriter,
  TextMatch,
} from "../dialect.ts";
import { join, param, raw, type Sql, sql } from "../sql.ts";
import { TIME_WRITERS } from "./time.ts";

/**
 * The SQL of registry functions that is the same on every engine, or differs
 * only through the dialect's hooks. A dialect starts from these, overrides
 * what it writes differently, and leaves out what it cannot do (those are
 * then written through their expansions, or reported as unsupported).
 */

const bool = (value: Sql): Compiled => ({ sql: value, type: "boolean" });
const typed = (value: Sql, type: BaseType): Compiled => ({ sql: value, type });
const args = (context: CallContext): Sql[] => context.args.map((arg) => arg.sql);

function comparison(operator: Comparison): FunctionWriter {
  return (context) => {
    const [left, right] = context.args as [Compiled, Compiled];
    if (left.time !== undefined && right.time !== undefined) {
      return bool(context.time.compare(operator, left, right));
    }
    return bool(sql`(${left.sql} ${raw(operator)} ${right.sql})`);
  };
}

/** `value IN (…)`, split into several joined by `OR` past the dialect's longest list. */
const inList: FunctionWriter = (context) => {
  const [subject, ...values] = context.args as [Compiled, ...Compiled[]];
  if (values.length === 0) return bool(raw("(1 = 0)"));
  if (subject.time !== undefined) {
    return bool(
      sql`(${join(
        values.map((value) => context.time.compare("=", subject, value)),
        " OR ",
      )})`,
    );
  }
  const size = Math.max(1, context.dialect.maxInList);
  const lists: Sql[] = [];
  for (let start = 0; start < values.length; start += size) {
    const chunk = values.slice(start, start + size).map((value) => value.sql);
    lists.push(sql`${subject.sql} IN (${join(chunk, ", ")})`);
  }
  return bool(lists.length === 1 ? sql`(${lists[0] as Sql})` : sql`(${join(lists, " OR ")})`);
};

/**
 * A `LIKE` pattern matching `needle` where asked, with `!` as the escape
 * character: `%`, `_`, and `!` in the needle match themselves. A constant
 * needle is escaped here and bound; another expression is escaped in SQL.
 */
export function likePattern(needle: Compiled, where: TextMatch, dialect: Dialect): Sql {
  const constant = needle.literal?.value;
  if (typeof constant === "string") {
    const escaped = constant.replace(/[!%_]/g, (char) => `!${char}`);
    const pattern =
      where === "contains" ? `%${escaped}%` : where === "starts" ? `${escaped}%` : `%${escaped}`;
    return param(pattern, "text");
  }
  const escaped = sql`REPLACE(REPLACE(REPLACE(${needle.sql}, '!', '!!'), '%', '!%'), '_', '!_')`;
  const percent = raw("'%'");
  const parts =
    where === "contains"
      ? [percent, escaped, percent]
      : where === "starts"
        ? [escaped, percent]
        : [percent, escaped];
  return dialect.joinText(parts);
}

function textMatch(where: TextMatch): FunctionWriter {
  return (context) => {
    const [text, needle] = context.args as [Compiled, Compiled];
    const caseSensitive = context.call.options.caseSensitive === true;
    return bool(context.dialect.textMatch(text.sql, needle, where, caseSensitive));
  };
}

/** Values of a case or coalesce brought to one kind of time, when they are times of different kinds. */
function unify(
  context: CallContext,
  values: Compiled[],
): { values: Sql[]; time?: Compiled["time"] } {
  const times = new Set(
    values.filter((value) => value.literal?.value !== null).map((value) => value.time),
  );
  if (times.size <= 1) return { values: values.map((value) => value.sql), time: [...times][0] };
  return {
    values: values.map((value) =>
      value.time === undefined ? value.sql : context.time.toInstant(value),
    ),
    time: "instant",
  };
}

const caseWriter: FunctionWriter = (context) => {
  const all = context.args;
  const valueIndexes: number[] = [];
  for (let index = 1; index < all.length; index += 2) valueIndexes.push(index);
  if (all.length % 2 === 1) valueIndexes.push(all.length - 1);
  const unified = unify(
    context,
    valueIndexes.map((index) => all[index] as Compiled),
  );
  const valueAt = new Map(
    valueIndexes.map((index, position) => [index, unified.values[position] as Sql]),
  );
  const branches: Sql[] = [];
  for (let index = 0; index + 1 < all.length; index += 2) {
    branches.push(sql`WHEN ${(all[index] as Compiled).sql} THEN ${valueAt.get(index + 1) as Sql}`);
  }
  const otherwise =
    all.length % 2 === 1 ? sql` ELSE ${valueAt.get(all.length - 1) as Sql}` : raw("");
  return {
    sql: sql`(CASE ${join(branches, " ")}${otherwise} END)`,
    type: context.call.type,
    time: unified.time,
  };
};

const coalesce: FunctionWriter = (context) => {
  const unified = unify(context, context.args);
  return {
    sql: sql`COALESCE(${join(unified.values, ", ")})`,
    type: context.call.type,
    time: unified.time,
  };
};

const simple =
  (name: string): FunctionWriter =>
  (context) =>
    typed(sql`${raw(name)}(${join(args(context), ", ")})`, context.call.type);

const infix =
  (operator: string): FunctionWriter =>
  (context) =>
    typed(sql`(${join(args(context), ` ${operator} `)})`, context.call.type);

const aggregate =
  (name: string, keepTime = false): FunctionWriter =>
  (context) => {
    const [value] = context.args as [Compiled];
    return {
      sql: sql`${raw(name)}(${value.sql})`,
      type: context.call.type,
      time: keepTime ? value.time : undefined,
    };
  };

/** The functions written the same way on every engine (through the dialect's hooks). */
export const STANDARD_FUNCTIONS: Record<string, FunctionWriter> = {
  "=": comparison("="),
  "!=": comparison("<>"),
  "<": comparison("<"),
  "<=": comparison("<="),
  ">": comparison(">"),
  ">=": comparison(">="),
  in: inList,
  "is-null": (context) => bool(sql`(${(context.args[0] as Compiled).sql} IS NULL)`),
  "not-null": (context) => bool(sql`(${(context.args[0] as Compiled).sql} IS NOT NULL)`),
  and: (context) => bool(sql`(${join(args(context), " AND ")})`),
  or: (context) => bool(sql`(${join(args(context), " OR ")})`),
  not: (context) => bool(sql`(NOT ${(context.args[0] as Compiled).sql})`),

  contains: textMatch("contains"),
  "starts-with": textMatch("starts"),
  "ends-with": textMatch("ends"),
  lower: simple("LOWER"),
  upper: simple("UPPER"),
  trim: simple("TRIM"),
  length: (context) => typed(sql`LENGTH(${(context.args[0] as Compiled).sql})`, "integer"),
  substring: (context) => {
    const [text, start, length] = context.args as [Compiled, Compiled, Compiled | undefined];
    const from = context.dialect.toInteger(start.sql);
    const body = length
      ? sql`${text.sql}, ${from}, ${context.dialect.toInteger(length.sql)}`
      : sql`${text.sql}, ${from}`;
    return typed(sql`SUBSTR(${body})`, "string");
  },
  replace: simple("REPLACE"),

  "+": infix("+"),
  "*": infix("*"),
  "-": (context) => {
    const [value, other] = context.args as [Compiled, Compiled | undefined];
    return typed(
      other ? sql`(${value.sql} - ${other.sql})` : sql`(- ${value.sql})`,
      context.call.type,
    );
  },
  "/": (context) => {
    const [dividend, divisor] = context.args as [Compiled, Compiled];
    return typed(context.dialect.divide(dividend.sql, divisor.sql), "float");
  },
  abs: simple("ABS"),
  floor: simple("FLOOR"),
  ceil: simple("CEIL"),
  round: (context) => {
    const [value, digits] = context.args as [Compiled, Compiled | undefined];
    return typed(
      digits
        ? sql`ROUND(${value.sql}, ${context.dialect.toInteger(digits.sql)})`
        : sql`ROUND(${value.sql})`,
      context.call.type,
    );
  },
  // Out-of-domain arguments become missing before the function sees them, so
  // no engine raises an error (PostgreSQL would, even inside a CASE branch it
  // folds while planning).
  power: (context) => {
    const [base, exponent] = context.args as [Compiled, Compiled];
    return typed(
      sql`POWER(CASE WHEN (${base.sql} < 0 AND ${exponent.sql} <> FLOOR(${exponent.sql})) OR (${base.sql} = 0 AND ${exponent.sql} < 0) THEN NULL ELSE ${base.sql} END, ${exponent.sql})`,
      "float",
    );
  },
  sqrt: (context) => {
    const value = (context.args[0] as Compiled).sql;
    return typed(sql`SQRT(CASE WHEN ${value} >= 0 THEN ${value} END)`, "float");
  },
  log: (context) => {
    const value = (context.args[0] as Compiled).sql;
    return typed(sql`LOG10(CASE WHEN ${value} > 0 THEN ${value} END)`, "float");
  },
  exp: simple("EXP"),

  case: caseWriter,
  coalesce,

  bin: (context) => {
    const [value] = context.args as [Compiled];
    const binning = context.call.binning;
    if (!binning) return context.unsupported("A bin needs a width.");
    const number = (value: number) =>
      param(value, Number.isSafeInteger(value) ? "integer" : "number");
    const width = number(binning.width);
    const origin = number(binning.origin);
    const steps = sql`FLOOR(${context.dialect.divide(sql`(${value.sql} - ${origin})`, width)})`;
    return typed(sql`(${steps} * ${width} + ${origin})`, context.call.type);
  },

  count: (context) => {
    const [value] = context.args as [Compiled | undefined];
    return typed(value ? sql`COUNT(${value.sql})` : raw("COUNT(*)"), "integer");
  },
  "count-distinct": (context) =>
    typed(sql`COUNT(DISTINCT ${(context.args[0] as Compiled).sql})`, "integer"),
  sum: aggregate("SUM"),
  avg: aggregate("AVG"),
  min: aggregate("MIN", true),
  max: aggregate("MAX", true),
  stddev: aggregate("STDDEV_SAMP"),
  variance: aggregate("VAR_SAMP"),

  "to-text": (context) => typed(sql`CAST(${(context.args[0] as Compiled).sql} AS TEXT)`, "string"),

  ...TIME_WRITERS,
};

/** `STANDARD_FUNCTIONS` without the named functions: what a dialect cannot write itself. */
export function without(
  functions: Record<string, FunctionWriter>,
  ...names: string[]
): Record<string, FunctionWriter> {
  const copy = { ...functions };
  for (const name of names) delete copy[name];
  return copy;
}
