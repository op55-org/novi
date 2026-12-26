import { type FieldOrigin, parseTime, RESULT_READERS } from "@novi/core";
import {
  type Diagnostic,
  type DiagnosticCode,
  expandCall,
  expansionBuilder,
  type FunctionRegistry,
  isWithheld,
  type JoinColumn,
  keyMatch,
  type ResolvedCall,
  type ResolvedExpr,
  type ScopeColumn,
  valuesOfType,
} from "@novi/query";
import type { CallContext, Compiled, Dialect, TimeOps, TimeSettings } from "../dialect.ts";
import { writerFor } from "../functions.ts";
import { numberParam, param, raw, type Sql, sql } from "../sql.ts";
import { IS_CHOICE, isChoice } from "./choices.ts";
import { affirmation } from "./functions.ts";
import { placeWriter } from "./place.ts";
import { readable } from "./presence.ts";
import { AS_INSTANT } from "./share.ts";
import { asInstant, timeOps } from "./time.ts";

/**
 * Compiling expressions: a resolved expression becomes SQL for a dialect,
 * with what is known of its value (its type, its kind of time). Columns are
 * read through a `ColumnReader` the statement provides, so the same
 * expression compiles against a table, a join, or a subquery.
 */

/** The expression a table column came from, before reading it for display. */
export function storedColumn(value: Compiled): Sql {
  return value.storedText?.column ?? value.storedRead?.column ?? value.stored?.column ?? value.sql;
}

/** A configured reader can hide a stored value on either side.
 * Keep equality on the original columns and test visibility separately. */
export function storedPresence(
  dialect: Dialect,
  settings: TimeSettings,
  value: Sql,
  field: JoinColumn,
  side: "reference" | "target",
  reference?: JoinColumn,
): Sql | undefined {
  const storage = field.temporalStorage;
  const configured =
    storage === "iso-text" || storage === "epoch-ms" || storage === "epoch-seconds";
  const check = dialect.keyPresent?.(value, field, settings, side, reference);
  if (check || !configured) return check;
  const read = dialect.time.read(value, storage, {
    type: field.baseType === "date" ? "date" : "datetime",
    sourceZone: settings.sourceTimeZone,
    databaseType: field.databaseType ?? undefined,
  });
  if (storage === "iso-text") return sql`${read.sql} IS NOT NULL`;
  // An engine can have either a narrower clock than the result
  // reader or a wider one. Require a date on both calendars.
  const limit = param(RESULT_READERS.EPOCH_LIMIT / (storage === "epoch-ms" ? 1 : 1000), "number");
  return sql`(${value} BETWEEN -${limit} AND ${limit} AND ${read.sql} IS NOT NULL)`;
}

/** Shared by everything compiled into one statement. */
export class Statement {
  readonly dialect: Dialect;
  readonly settings: TimeSettings;
  readonly functions: FunctionRegistry;
  readonly time: TimeOps;
  readonly diagnostics: Diagnostic[] = [];
  private aliases = 0;
  readonly prefix: string;

  constructor(dialect: Dialect, settings: TimeSettings, functions: FunctionRegistry, prefix = "") {
    this.prefix = prefix;
    this.dialect = dialect;
    this.settings = settings;
    this.functions = functions;
    this.time = timeOps(dialect, settings);
  }

  /** Recheck the pair against the dialect actually writing this statement. */
  match(
    field: JoinColumn,
    key: JoinColumn,
    left: Sql,
    right: Sql,
    path: string,
    origin?: FieldOrigin,
  ): Sql {
    let equal = this.equality(field, key, left, right, path);
    for (const check of [
      storedPresence(this.dialect, this.settings, left, field, "reference"),
      storedPresence(this.dialect, this.settings, right, key, "target", field),
    ]) {
      if (check) equal = sql`((${equal}) AND ${check})`;
    }
    const guard = this.dialect.keyGuard?.(left, right, field, key, origin);
    return guard ? sql`(${equal} AND ${guard})` : equal;
  }

  private equality(field: JoinColumn, key: JoinColumn, left: Sql, right: Sql, path: string): Sql {
    const form = keyMatch(field, key, this.dialect.keyTypes);
    const read = this.dialect.storedRead;
    const a = read?.(left, {
      baseType: field.baseType,
      databaseType: field.databaseType ?? undefined,
    });
    const b = read?.(right, {
      baseType: key.baseType,
      databaseType: key.databaseType ?? undefined,
    });
    // One presence check rules out both missing sentinels when the stored values are equal.
    if (form === "equal") {
      const exact = this.dialect.keyEquality?.(left, right, field.baseType, key.baseType);
      if (exact) return exact;
      // On a left join the target alone can be filtered before a merge join.
      const present = b?.present ?? a?.present;
      return present ? sql`((${left} = ${right}) AND ${present})` : sql`${left} = ${right}`;
    }
    if (form === "text" && a?.key !== undefined && a.key === b?.key)
      return sql`(${left} = ${right})`;
    if (form === "text") {
      if (this.dialect.keyText)
        return this.dialect.keyText(left, right, field.databaseType ?? "", key.databaseType ?? "");
      const bytes = this.dialect.textBytes;
      if (bytes === "own") return sql`${left} = ${right}`;
      if (bytes) return sql`${bytes.order(left)} = ${bytes.order(right)}`;
    }
    this.report(
      path,
      "type-mismatch",
      `${field.displayName} and ${key.displayName} cannot be matched exactly. Convert one side in a custom column before joining.`,
    );
    return raw("NULL");
  }

  /** A compiler name in the namespace reserved for this statement. */
  name(letter: string, index: number): string {
    return `${this.prefix}${letter}${index}`;
  }

  /** A fresh alias for a table or subquery: `t0`, `t1`… (or with another prefix). */
  alias(prefix = "t"): string {
    return this.name(prefix, this.aliases++);
  }

  report(path: string, code: DiagnosticCode, message: string): void {
    this.diagnostics.push({ path, code, message, severity: "error" });
  }

  /** How far the statement is written, for `rewind` where a part tried is left out. */
  written(): { aliases: number; diagnostics: number } {
    return { aliases: this.aliases, diagnostics: this.diagnostics.length };
  }

  rewind(to: { aliases: number; diagnostics: number }): void {
    this.aliases = to.aliases;
    this.diagnostics.length = to.diagnostics;
  }
}

/** How a statement reads the columns and outputs an expression refers to. */
export interface ColumnReader {
  column(column: ScopeColumn): Compiled;
  /** An output of the stage being compiled, for `orderBy` in a stage that groups. */
  output(index: number): Compiled;
  /**
   * A custom column computed once where the statement computes it (see
   * `QueryCompiler`); undefined to write its definition where it is used.
   */
  custom?: ((index: number) => Compiled | undefined) | undefined;
}

/**
 * How an expression's value is used. A `condition` decides whether a row is
 * kept (a filter, a join's `ON`, a `CASE`'s `WHEN`), where missing and false
 * mean the same; a `value` is seen, compared, or negated, where a condition
 * that is never missing (`missing: "never"`) must be true or false.
 */
export type Use = "value" | "condition";

/**
 * The functions whose double result can leave a double's range from finite
 * arguments: on an engine whose arithmetic gives infinity there
 * (`Dialect.overflow`), their result may be one (`Compiled.nonFinite`).
 */
const OVERFLOWS = new Set(["+", "-", "*", "/", "power", "exp", "to-number"]);

/**
 * The aggregates of doubles whose result may be an infinity or not a
 * number: a running total past the range, or a value that is one. Their
 * result is made missing where it is used, once for each group.
 */
const AGGREGATES_CARRYING = new Set(["sum", "avg", "variance", "stddev", "min", "max"]);

/**
 * Aggregates of finite values whose result may still not be finite: a
 * median's or a percentile's step between two values near the largest
 * double, of opposite signs (`quantileOf`).
 */
const AGGREGATES_STEPPING = new Set(["median", "percentile"]);

/**
 * Where a function reads a double as it is, an infinity or not a number
 * included: arithmetic, which carries such a value on to its result (or
 * makes one of it), a division, whose writer makes a divisor that is not
 * finite missing (`Dialect.divide`), and the aggregates that carry it on or
 * count it. Every other use (a comparison, a function that would make one
 * finite, a text, a choice between values) reads it through
 * `Dialect.finite` first.
 */
function readsAsIs(call: ResolvedCall): boolean {
  switch (call.fn.name) {
    case "+":
    case "-":
    case "*":
    case "abs":
    case "floor":
    case "ceil":
    case "to-number":
    case "count":
    case "count-distinct":
    case "approx-distinct":
      return true;
    case "/":
      return true;
    default:
      return AGGREGATES_CARRYING.has(call.fn.name);
  }
}

/**
 * The functions, beside those that ask only whether a value is there
 * (`FunctionDef.presence`), that are given a value that reads as blank as
 * missing (`readable`): those that tell a missing value from another, and a
 * choice between values. What a choice gives is of no one column, so no
 * test of a column can be made of it later.
 */
const TAKES_READABLE = new Set(["case", "coalesce", "count-distinct", "approx-distinct"]);

/** Whether a call takes a value that reads as blank as missing. A comparison tests it itself, beside its bounds. */
const takesReadable = (call: ResolvedCall): boolean =>
  call.fn.presence === true || TAKES_READABLE.has(call.fn.name);

/** How a function's arguments are used, by position. */
function argumentUse(call: ResolvedCall, index: number): Use {
  switch (call.fn.name) {
    case "and":
    case "or":
    case "not":
      return "condition";
    case "case": {
      const otherwise = call.args.length % 2 === 1 && index === call.args.length - 1;
      return index % 2 === 0 && !otherwise ? "condition" : "value";
    }
    default:
      return "value";
  }
}

/**
 * Told of each call a dialect's writer compiled, with its arguments as
 * compiled; what it returns is used in the call's place. `share.ts` uses it
 * to find arguments a writer repeats.
 */
export type CallObserver = (
  call: ResolvedCall,
  args: readonly Compiled[],
  compiled: Compiled,
) => Compiled;

/**
 * A double that may be an infinity or not a number (`Compiled.nonFinite`)
 * made missing, for a use that would tell it from missing; any other value
 * as it is.
 */
export function bounded(value: Compiled, dialect: Dialect): Compiled {
  if (value.nonFinite !== true) return value;
  return { ...value, sql: dialect.finite(value.sql), nonFinite: false };
}

/** How an `ExprCompiler` compiles, beyond its statement and reader. */
export interface CompileMode {
  /** Told of each call a writer compiled (`share.ts`). */
  observe?: CallObserver | undefined;
  /** Whether what it compiles is computed once for each group (`CallContext.perGroup`). */
  perGroup?: boolean | undefined;
  /** Whether its aggregates are over the groups of a step's groupings (`CallContext.inGroups`). */
  inGroups?: boolean | undefined;
}

/** Compiles expressions of one scope. */
export class ExprCompiler {
  private readonly statement: Statement;
  private readonly reader: ColumnReader;
  private readonly observe: CallObserver | undefined;
  private readonly perGroup: boolean;
  private readonly inGroups: boolean;

  constructor(statement: Statement, reader: ColumnReader, mode: CompileMode = {}) {
    this.statement = statement;
    this.reader = reader;
    this.observe = mode.observe;
    this.perGroup = mode.perGroup === true;
    this.inGroups = mode.inGroups === true;
  }

  compile(expr: ResolvedExpr, use: Use = "value"): Compiled {
    return this.used(this.written(expr, use), use);
  }

  /**
   * `compiled` as `use` takes it, where the engine keeps predicates and
   * values apart (`Dialect.truth`).
   */
  private used(compiled: Compiled, use: Use): Compiled {
    const { truth } = this.statement.dialect;
    if (truth === undefined) return compiled;
    if (use === "condition") {
      if (compiled.condition === true) return compiled;
      return { sql: truth.condition(compiled.sql), type: "boolean", condition: true };
    }
    if (compiled.condition !== true) return compiled;
    return { sql: truth.value(compiled.sql), type: "boolean", definite: true };
  }

  private written(expr: ResolvedExpr, use: Use): Compiled {
    switch (expr.kind) {
      case "column": {
        const value = this.reader.column(expr.column);
        return use === "condition" ? this.ofOneKind(value) : value;
      }
      case "custom": {
        const value = this.reader.custom?.(expr.index);
        if (value === undefined) return this.compile(expr.definition, use);
        return use === "condition" ? this.ofOneKind(value) : value;
      }
      case "output":
        return this.reader.output(expr.index);
      case "literal":
        return this.literal(expr);
      case "call":
        return this.call(expr, use);
      case "attribute":
        this.statement.report(
          expr.path,
          "attribute-not-allowed",
          "A user attribute was not replaced before compiling.",
        );
        return { sql: raw("NULL"), type: "unknown" };
      case "invalid":
        this.statement.report(
          expr.path,
          "invalid-clause",
          "This part of the question is not valid.",
        );
        return { sql: raw("NULL"), type: "unknown" };
    }
  }

  /**
   * A value something is computed from. Values of no one kind
   * (`Compiled.mixed`) are read through the dialect's check here, before the
   * engine can take a text for a number, and refused by it.
   */
  ofOneKind(value: Compiled): Compiled {
    const { mixed, ...rest } = value;
    const check = this.statement.dialect.nativeColumns.checkValue;
    if (!mixed || !check) return value;
    const { source, index } = mixed;
    return { ...rest, sql: check(value.sql, value.type, source, index, value.databaseType) };
  }

  private literal(expr: Extract<ResolvedExpr, { kind: "literal" }>): Compiled {
    const literal = { value: expr.value, as: expr.as };
    const value = expr.value;
    if (value === null) return { sql: raw("NULL"), type: "unknown", literal };
    if (expr.as === "date" && typeof value === "string") {
      return { sql: param(value.trim(), "date"), type: "date", time: "date", literal };
    }
    if (expr.as === "datetime" && typeof value === "string") {
      const epoch = parseTime(value, this.statement.settings.reportTimeZone);
      if (epoch === null) {
        this.statement.report(expr.path, "invalid-literal", `"${value}" is not a date and time.`);
        return { sql: raw("NULL"), type: "unknown" };
      }
      return { sql: param(epoch, "instant"), type: "datetime", time: "instant", literal };
    }
    if (expr.as === "number" && typeof value === "string") {
      return { sql: param(value.trim(), "exact"), type: expr.type, literal };
    }
    if (typeof value === "boolean")
      return { sql: param(value, "boolean"), type: "boolean", literal };
    if (typeof value === "number") {
      return { sql: numberParam(value), type: expr.type, literal };
    }
    const text = param(value, "text");
    const { textConstant } = this.statement.dialect;
    return { sql: textConstant?.(text) ?? text, type: "string", literal };
  }

  private call(call: ResolvedCall, use: Use): Compiled {
    const [a, b] = call.args;
    if (call.keyPair && a?.kind === "column" && b?.kind === "column") {
      const [field, key] = call.keyPair;
      const x = this.ofOneKind(this.reader.column(a.column));
      const y = this.ofOneKind(this.reader.column(b.column));
      const left = x.keyValue ?? storedColumn(x);
      const right = y.keyValue ?? storedColumn(y);
      return {
        type: "boolean",
        condition: true,
        sql: this.statement.match(field, key, left, right, call.path, a.column.field),
      };
    }
    const { dialect } = this.statement;
    // Refused here too, for a question resolved without what its engine can compute.
    if (isWithheld(dialect.withheld, call.fn.name, a?.type)) {
      this.statement.report(
        call.path,
        "unsupported-function",
        `${dialect.displayName} cannot compute ${call.fn.displayName} of ${valuesOfType(a?.type ?? "unknown")}.`,
      );
      return { sql: raw("NULL"), type: call.type };
    }
    const formula = dialect.expansions?.[call.fn.name]?.(
      call,
      expansionBuilder(this.statement.functions, call.path),
    );
    if (formula !== undefined) return this.compile(formula, use);
    const writer =
      call.fn === AS_INSTANT
        ? asInstant
        : call.fn === IS_CHOICE
          ? isChoice
          : (placeWriter(call.fn) ?? writerFor(call.fn, dialect));
    let compiled: Compiled;
    if (writer) {
      const args = call.args.map((arg, index) => {
        // From the column out: that the value is of one kind, that it reads, that it is
        // finite. The first is asked of the value as the SQL question gave it, and refuses
        // only one that is there; what reads as blank or is not finite is then missing.
        const kept = this.compile(arg, argumentUse(call, index));
        const value = call.fn.presence ? kept : this.ofOneKind(kept);
        const read = takesReadable(call) ? readable(value) : value;
        return readsAsIs(call) ? read : bounded(read, dialect);
      });
      const context: CallContext = {
        call,
        args,
        dialect,
        settings: this.statement.settings,
        time: this.statement.time,
        perGroup: this.perGroup,
        inGroups: this.inGroups,
        unsupported: (message) => {
          this.statement.report(call.path, "unsupported-function", message);
          return { sql: raw("NULL"), type: call.type };
        },
      };
      compiled = writer(context);
      if (compiled.type === "float" && compiled.nonFinite === undefined) {
        // A divisor that is not finite makes the quotient missing (`Dialect.divide`).
        const carriers = call.fn.name === "/" ? args.slice(0, 1) : args;
        const carried =
          readsAsIs(call) &&
          call.fn.kind !== "aggregate" &&
          carriers.some((arg) => arg.nonFinite === true);
        const overflows = dialect.overflow === "infinity" && OVERFLOWS.has(call.fn.name);
        const aggregate =
          (AGGREGATES_CARRYING.has(call.fn.name) || AGGREGATES_STEPPING.has(call.fn.name)) &&
          (args[0]?.type === "float" || args[0]?.nonFinite === true);
        if (carried || overflows || aggregate) compiled = { ...compiled, nonFinite: true };
      }
      if (this.observe !== undefined) compiled = this.observe(call, context.args, compiled);
    } else {
      const expansion = expandCall(call, this.statement.functions);
      if (!expansion) {
        this.statement.report(
          call.path,
          "unsupported-function",
          `${dialect.displayName} cannot compute ${call.fn.displayName}.`,
        );
        return { sql: raw("NULL"), type: call.type };
      }
      compiled = this.compile(expansion, use);
    }
    // A condition that is never missing is made so where its value is used.
    if (
      use === "value" &&
      call.fn.missing === "never" &&
      compiled.type === "boolean" &&
      !compiled.definite &&
      // Made a value where predicates are not (`used`), it is never missing.
      dialect.truth === undefined
    ) {
      return { ...compiled, sql: affirmation(compiled.sql, dialect), definite: true };
    }
    return compiled;
  }
}
