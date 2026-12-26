import type { ColumnDecoding, Json, ParamKind, QueryColumn, WeekStart } from "@novi/core";
import { NoviError } from "@novi/core";
import {
  type Diagnostic,
  hasErrors,
  isCombined,
  outputColumns,
  type PlanQuestion,
  type ResolvedQuery,
} from "@novi/query";
import type { Dialect } from "../dialect.ts";
import { bindNative, type NativeRead, nativePrefix } from "../native/columns.ts";
import {
  isNumberOutOfRange,
  isStatementTooLarge,
  join,
  render,
  type SqlParam,
  STATEMENT_TOO_LARGE,
  sql,
} from "../sql.ts";
import { ofChoices } from "./choices.ts";
import { Statement } from "./expr.ts";
import { QueryCompiler, type StatementOptions } from "./query.ts";

export interface CompileOptions extends StatementOptions {
  /** The zone times are truncated and compared in (the query's, else the source's, else the instance's). */
  reportTimeZone: string;
  /** The zone the data source's dates and times without a zone are read in. `UTC` when absent. */
  sourceTimeZone?: string | undefined;
  /** The day weeks start on, 0 for Sunday. */
  weekStart: WeekStart;
  /** At most this many rows; written as a checked whole number. */
  maxRows?: number | undefined;
  /**
   * What the statement reads, for the refusal of one too large: a part of a
   * pivot, which is made smaller otherwise than a question is, and whose
   * reader is told that no other window of it will do (`refusal`).
   */
  reads?: "pivot" | undefined;
  /** Set where the last step lists its grouping's values to filter by, which bytes are not. */
  choices?: true | undefined;
}

/** A statement ready for a driver, and how to read what it returns. */
export interface CompiledQuery {
  /** The statement, its parameters, and the kind of each parameter (see `ParamKind`). */
  request: {
    kind: "sql";
    text: string;
    params: SqlParam[];
    kinds: ParamKind[];
    groupingRevisions?: string[];
  };
  /** The columns, as `describe()` gives them; results match them by position. */
  columns: QueryColumn[];
  /** How each column's driver values are to be read. */
  decoding: ColumnDecoding[];
  /** Rebind using the current ordered labels on engines requiring aliases for duplicates. */
  aliases?: (layouts: ReadonlyMap<string, readonly string[]>) => CompiledQuery["request"];
  /** SQL questions to describe and check before and after execution. */
  native?: NativeRead[];
}

export type CompileResult =
  | ({ ok: true } & CompiledQuery)
  | { ok: false; diagnostics: Diagnostic[] };

/**
 * A question over several data sources is never one statement: its
 * inputs and its rest are compiled each on its own (`plan`). Compiled as
 * one, its join of another source's table would read a table of the same
 * name in this one, so it is refused before anything is written.
 */
function refuseCombined(resolved: ResolvedQuery, options: CompileOptions): void {
  const own = resolved.query.datasourceId;
  const questions = new Map<string, PlanQuestion>();
  for (const [id, nested] of Object.entries(options.questions ?? {})) {
    questions.set(id, {
      datasourceId: nested.type === "structured" ? nested.resolved.query.datasourceId : own,
      name: id,
      resolved: nested.type === "structured" ? nested.resolved : null,
    });
  }
  if (isCombined({ datasourceId: own, root: resolved, questions })) {
    throw new NoviError(
      "internal",
      "A question over several data sources was compiled as one statement; its inputs and the rest are compiled each on its own.",
    );
  }
}

/** Why a pivot's statement is refused as too large, whatever bounds it, and what to choose less of. */
const PIVOT_TOO_LARGE =
  "This pivot is too large for the database. Choose fewer values or filter the column across to show fewer headings.";

const tooLarge = (message: string): Diagnostic[] => [
  { path: "", code: "too-large", message, severity: "error" },
];

/** The problems of a statement, a pivot's size in a pivot's words. */
function worded(diagnostics: Diagnostic[], options: CompileOptions): Diagnostic[] {
  if (options.reads !== "pivot") return diagnostics;
  return diagnostics.map((each) =>
    each.code === "too-large" ? { ...each, message: PIVOT_TOO_LARGE } : each,
  );
}

/**
 * The error of a statement refused before it is sent. A pivot too large
 * says so to its reader (`details.reading`): asked again it is refused
 * again, unlike a failure of the database's or an expired reading.
 */
function refusal(diagnostics: Diagnostic[], options: CompileOptions): NoviError {
  const unsupported = diagnostics.every(({ code }) => code === "unsupported-function");
  return new NoviError(
    unsupported ? "unsupported" : "invalid-query",
    diagnostics[0]?.message ?? "The query is not valid.",
    {
      details: {
        diagnostics: diagnostics as unknown as Json,
        ...(options.reads && diagnostics.some(({ code }) => code === "too-large")
          ? { reading: "too-large" }
          : {}),
      },
    },
  );
}

/**
 * A resolved structured query as SQL for a dialect. Problems (a query with
 * errors, a function the dialect cannot run, too many values, a statement
 * past the size it may have) are diagnostics, never wrong SQL.
 */
export function tryCompile(
  resolved: ResolvedQuery,
  dialect: Dialect,
  options: CompileOptions,
): CompileResult {
  refuseCombined(resolved, options);
  const asked = options.choices ? ofChoices(resolved, dialect) : resolved;
  const result = compileWithinSize(asked, dialect, options);
  return result.ok ? result : { ok: false, diagnostics: worded(result.diagnostics, options) };
}

function compileWithinSize(
  resolved: ResolvedQuery,
  dialect: Dialect,
  options: CompileOptions,
): CompileResult {
  try {
    return compileStatement(resolved, dialect, options);
  } catch (error) {
    if (isNumberOutOfRange(error)) {
      return {
        ok: false,
        diagnostics: [
          { path: "", code: "invalid-literal", message: error.message, severity: "error" },
        ],
      };
    }
    if (!isStatementTooLarge(error)) throw error;
    return { ok: false, diagnostics: tooLarge(STATEMENT_TOO_LARGE) };
  }
}

function compileStatement(
  resolved: ResolvedQuery,
  dialect: Dialect,
  options: CompileOptions,
  prefix = "",
): CompileResult {
  if (hasErrors(resolved.diagnostics)) {
    return { ok: false, diagnostics: resolved.diagnostics.filter((d) => d.severity === "error") };
  }
  const statement = new Statement(
    dialect,
    {
      reportTimeZone: options.reportTimeZone,
      sourceTimeZone: options.sourceTimeZone ?? "UTC",
      weekStart: options.weekStart,
    },
    resolved.functions,
    prefix,
  );
  const compiler = new QueryCompiler(statement, options);
  const maxRows = options.maxRows;
  if (maxRows !== undefined && (!Number.isSafeInteger(maxRows) || maxRows < 0)) {
    throw new Error(`maxRows must be a whole number, not ${maxRows}.`);
  }
  const select = compiler.query(resolved, true, maxRows);
  const grouping = compiler.groupingRevisions.size
    ? { groupingRevisions: [...compiler.groupingRevisions] }
    : {};
  if (statement.diagnostics.length > 0) return { ok: false, diagnostics: statement.diagnostics };

  const sources = compiler.native;
  // Optional clauses can join pieces of an identifier. Inspect exactly the
  // fragments that will run, including every side of a nested join. Only a
  // clash needs another compiler pass, never another trip to the source.
  if (!prefix && sources.length) {
    const safe = nativePrefix(sources, compiler.tables, dialect);
    if (safe) return compileStatement(resolved, dialect, options, safe);
  }
  const { ctes, reads } = bindNative(sources, dialect);
  const body = ctes.length > 0 ? sql`WITH ${join(ctes, ",\n")}\n${select.sql}` : select.sql;
  const rendered = render(body, dialect);
  const count = rendered.params.length;
  if (count > dialect.maxParams) {
    return {
      ok: false,
      diagnostics: tooLarge(
        `This question uses ${count} values, more than ${dialect.displayName} accepts in one query (${dialect.maxParams}). Use fewer values in its lists.`,
      ),
    };
  }
  const bytes = dialect.maxStatementBytes;
  if (bytes !== null && new TextEncoder().encode(rendered.text).length > bytes) {
    return {
      ok: false,
      diagnostics: tooLarge(
        `This question's query is longer than ${dialect.displayName} accepts (${Math.floor(bytes / 1024)} KiB). Use fewer custom columns, filters, or steps.`,
      ),
    };
  }
  const columns = outputColumns(resolved);
  const decoding: ColumnDecoding[] = columns.map((column, index) => {
    const time = select.columns[index]?.time;
    const transferCheck = options.transferChecks?.[index];
    return {
      baseType: column.baseType,
      ...(time === undefined ? {} : { time }),
      ...(transferCheck ? { transferCheck } : {}),
    };
  });
  return {
    ok: true,
    ...(reads.length ? { native: reads } : {}),
    ...(reads.length && dialect.nativeColumns.uniqueRequired
      ? {
          aliases(layouts: ReadonlyMap<string, readonly string[]>) {
            const current = bindNative(sources, dialect, layouts);
            const { text, params, kinds } = render(
              sql`WITH ${join(current.ctes, ",\n")}\n${select.sql}`,
              dialect,
            );
            if (bytes !== null && new TextEncoder().encode(text).length > bytes)
              throw refusal(worded(tooLarge(STATEMENT_TOO_LARGE), options), options);
            return { kind: "sql" as const, text, params, kinds, ...grouping };
          },
        }
      : {}),
    request: {
      kind: "sql",
      text: rendered.text,
      params: rendered.params,
      kinds: rendered.kinds,
      ...grouping,
    },
    columns,
    decoding,
  };
}

/**
 * `tryCompile`, throwing a `NoviError` (`invalid-query`, or `unsupported`
 * when the dialect cannot run a function) whose details list the
 * diagnostics, and why no other window of a pivot will do (`refusal`).
 */
export function compile(
  resolved: ResolvedQuery,
  dialect: Dialect,
  options: CompileOptions,
): CompiledQuery {
  const result = tryCompile(resolved, dialect, options);
  if (result.ok) {
    const { ok: _, ...compiled } = result;
    return compiled;
  }
  throw refusal(result.diagnostics, options);
}
