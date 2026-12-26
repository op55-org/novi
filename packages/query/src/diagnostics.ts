import type { BaseType } from "@novi/core";

/**
 * Diagnostics: what is wrong with a query, and where.
 *
 * Every function of this library is total: a query with a stale or wrong
 * reference gives diagnostics instead of an exception, so a broken question
 * still opens with the broken part marked.
 */

/** What kind of problem a diagnostic reports. */
export const DIAGNOSTIC_CODES = [
  /** The source or a join reads a table the metadata does not have (or the user may not see). */
  "unknown-table",
  /** The source or a join reads a saved question the metadata does not have. */
  "unknown-question",
  "unknown-column",
  "unknown-join",
  "unknown-custom",
  "unknown-output",
  "unknown-function",
  /** A foreign key in `via` does not exist or is not a foreign key. */
  "unknown-foreign-key",
  /** Too many or too few arguments. */
  "wrong-arguments",
  /** An argument of the wrong type, or arguments that cannot be compared. */
  "type-mismatch",
  "invalid-option",
  /** A number of bins for a column whose range nothing at hand says, so their width cannot be. */
  "unknown-range",
  "invalid-literal",
  /** An aggregate where only row values are allowed (filters, groupings, custom columns, joins). */
  "aggregate-not-allowed",
  /** A summary without an aggregate, or reading a column outside one. */
  "aggregate-required",
  /** Two outputs, joins, or custom columns with the same name. */
  "duplicate-name",
  "invalid-name",
  /** A column read through foreign keys outside the first stage, or through a join and keys at once. */
  "via-not-allowed",
  /** A user attribute outside a row policy, or one the server did not replace. */
  "attribute-not-allowed",
  /** A function the data source's dialect cannot run. */
  "unsupported-function",
  /** A relative date that was not turned into a range before compiling. */
  "unresolved-relative-time",
  /** Something the query library does not support yet, or a clause that does not fit the stage. */
  "invalid-clause",
  /** A parameter's value that does not fit its type, or a wiring whose target the query does not have. */
  "invalid-parameter",
  /** A required parameter without a value. */
  "parameter-required",
  /** A question whose statement would pass the compiler's limits on its size. */
  "too-large",
  /**
   * A warning, at a join: it may match several rows of what its stage
   * reads, so the summaries it names count some of them more than once.
   */
  "join-repeats-rows",
  /**
   * A warning, at a grouping in a number of bins: the column's range is not
   * known, so its values may fall in more bins than asked.
   */
  "bins-may-not-fit",
] as const;
export type DiagnosticCode = (typeof DIAGNOSTIC_CODES)[number];

export interface Diagnostic {
  /** Where in the query document, such as `stages[0].filters[1].args[0]`. */
  path: string;
  code: DiagnosticCode;
  /** Written for the person editing the question. */
  message: string;
  /** Errors make the query impossible to run; warnings do not. */
  severity: "error" | "warning";
  /** The saved source of a missing column, for an actionable refusal after access is decided. */
  missingColumn?: { questionId: string; name: string };
  /** For an unsupported function that is computed of other types: the type it is not computed of. */
  withheldType?: BaseType;
}

/** A step of a path into a query document: a property name or an array index. */
export type PathSegment = string | number;

/** `["stages", 0, "filters", 1]` as `stages[0].filters[1]`. */
export function formatPath(segments: readonly PathSegment[]): string {
  let out = "";
  for (const segment of segments) {
    if (typeof segment === "number") out += `[${segment}]`;
    else out += out === "" ? segment : `.${segment}`;
  }
  return out;
}

/** `stages[0].filters[1]` as `["stages", 0, "filters", 1]`; undefined when it is not a path. */
export function parsePath(path: string): PathSegment[] | undefined {
  if (path === "") return [];
  const segments: PathSegment[] = [];
  for (const piece of path.split(".")) {
    const match = /^([A-Za-z_][A-Za-z0-9_]*)((?:\[\d+\])*)$/.exec(piece);
    if (!match) return undefined;
    segments.push(match[1] as string);
    for (const index of (match[2] as string).matchAll(/\[(\d+)\]/g))
      segments.push(Number(index[1]));
  }
  return segments;
}

/** Whether `path` is `prefix` or inside it. */
export function pathWithin(path: string, prefix: string): boolean {
  if (path === prefix) return true;
  if (!path.startsWith(prefix)) return false;
  const next = path[prefix.length];
  return next === "." || next === "[";
}

/** Whether any diagnostic is an error. */
export const hasErrors = (diagnostics: readonly Diagnostic[]): boolean =>
  diagnostics.some((diagnostic) => diagnostic.severity === "error");
