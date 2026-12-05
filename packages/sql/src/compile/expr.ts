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
import { param, raw } from "../sql.ts";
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
}

/** Compiles expressions of one scope. */
export class ExprCompiler {
  private readonly statement: Statement;
  private readonly reader: ColumnReader;

  constructor(statement: Statement, reader: ColumnReader) {
    this.statement = statement;
    this.reader = reader;
  }

  compile(expr: ResolvedExpr): Compiled {
    switch (expr.kind) {
      case "column":
        return this.reader.column(expr.column);
      case "custom":
        return this.compile(expr.definition);
      case "output":
        return this.reader.output(expr.index);
      case "literal":
        return this.literal(expr);
      case "call":
        return this.call(expr);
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
    if (typeof value === "boolean")
      return { sql: param(value, "boolean"), type: "boolean", literal };
    if (typeof value === "number") {
      return {
        sql: param(value, Number.isSafeInteger(value) ? "integer" : "number"),
        type: expr.type,
        literal,
      };
    }
    return { sql: param(value, "text"), type: "string", literal };
  }

  private call(call: ResolvedCall): Compiled {
    const { dialect } = this.statement;
    const writer = Object.hasOwn(dialect.functions, call.fn.name)
      ? dialect.functions[call.fn.name]
      : undefined;
    if (writer) {
      const context: CallContext = {
        call,
        args: call.args.map((arg) => this.compile(arg)),
        dialect,
        settings: this.statement.settings,
        time: this.statement.time,
        unsupported: (message) => {
          this.statement.report(call.path, "unsupported-function", message);
          return { sql: raw("NULL"), type: call.type };
        },
      };
      return writer(context);
    }
    const expansion = expandCall(call, this.statement.functions);
    if (expansion) return this.compile(expansion);
    this.statement.report(
      call.path,
      "unsupported-function",
      `${dialect.displayName} cannot compute ${call.fn.displayName}.`,
    );
    return { sql: raw("NULL"), type: call.type };
  }
}
