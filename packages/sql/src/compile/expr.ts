import { parseTime } from "@novi/core";
import {
  type Diagnostic,
  type DiagnosticCode,
  expandCall,
  type FunctionRegistry,
  type ResolvedCall,
  type ResolvedExpr,
  type ScopeColumn,
} from "@novi/query";
import type { CallContext, Compiled, Dialect, TimeOps, TimeSettings } from "../dialect.ts";
import { writerFor } from "../functions.ts";
import { numberParam, param, raw } from "../sql.ts";
import { affirmation } from "./functions.ts";
import { timeOps } from "./time.ts";

/**
 * Compiling expressions: a resolved expression becomes SQL for a dialect,
 * with what is known of its value (its type, its kind of time). Columns are
 * read through a `ColumnReader` the statement provides, so the same
 * expression compiles against a table, a join, or a subquery.
 */

/** Shared by everything compiled into one statement. */
export class Statement {
  readonly dialect: Dialect;
  readonly settings: TimeSettings;
  readonly functions: FunctionRegistry;
  readonly time: TimeOps;
  readonly diagnostics: Diagnostic[] = [];
  private aliases = 0;

  constructor(dialect: Dialect, settings: TimeSettings, functions: FunctionRegistry) {
    this.dialect = dialect;
    this.settings = settings;
    this.functions = functions;
    this.time = timeOps(dialect, settings);
  }

  /** A fresh alias for a table or subquery: `t0`, `t1`… (or with another prefix). */
  alias(prefix = "t"): string {
    return `${prefix}${this.aliases++}`;
  }

  report(path: string, code: DiagnosticCode, message: string): void {
    this.diagnostics.push({ path, code, message, severity: "error" });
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
 * arguments; on an engine that holds infinity, their result passes through
 * `Dialect.finite`, so a statement never holds one.
 */
const OVERFLOWS = new Set([
  "+",
  "-",
  "*",
  "/",
  "power",
  "exp",
  "to-number",
  "sum",
  "avg",
  "variance",
  "stddev",
  "median",
  "percentile",
]);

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

/** Compiles expressions of one scope. */
export class ExprCompiler {
  private readonly statement: Statement;
  private readonly reader: ColumnReader;
  private readonly observe: CallObserver | undefined;

  constructor(statement: Statement, reader: ColumnReader, observe?: CallObserver) {
    this.statement = statement;
    this.reader = reader;
    this.observe = observe;
  }

  compile(expr: ResolvedExpr, use: Use = "value"): Compiled {
    switch (expr.kind) {
      case "column":
        return this.reader.column(expr.column);
      case "custom":
        return this.reader.custom?.(expr.index) ?? this.compile(expr.definition, use);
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
    return { sql: param(value, "text"), type: "string", literal };
  }

  private call(call: ResolvedCall, use: Use): Compiled {
    const { dialect } = this.statement;
    const writer = writerFor(call.fn, dialect);
    let compiled: Compiled;
    if (writer) {
      const context: CallContext = {
        call,
        args: call.args.map((arg, index) => this.compile(arg, argumentUse(call, index))),
        dialect,
        settings: this.statement.settings,
        time: this.statement.time,
        unsupported: (message) => {
          this.statement.report(call.path, "unsupported-function", message);
          return { sql: raw("NULL"), type: call.type };
        },
      };
      compiled = writer(context);
      if (compiled.type === "float" && dialect.finite && OVERFLOWS.has(call.fn.name)) {
        compiled = { ...compiled, sql: dialect.finite(compiled.sql) };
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
      !compiled.definite
    ) {
      return { ...compiled, sql: affirmation(compiled.sql, dialect), definite: true };
    }
    return compiled;
  }
}
