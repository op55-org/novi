import type { MetadataProvider, StructuredQuery, TimeUnit } from "@novi/core";
import { typeFamily } from "@novi/core";
import { formatPath } from "./diagnostics.ts";
import { bucketUnit, exprText, formatNumber, formatTimeText, literalText } from "./display.ts";
import { relativeText } from "./functions/time.ts";
import { type ResolveOptions, resolve } from "./resolve.ts";
import type { ResolvedExpr, ResolvedQuery } from "./resolved.ts";

/**
 * The question as a sentence: "Sum of Total from Orders by Created at: Month
 * and Product → Category where Status is Paid, sorted by Sum of Total,
 * largest first". Each part carries its path, so the web app can make the
 * sentence editable part by part.
 */

export type SentencePartKind =
  | "measure"
  | "source"
  | "join"
  | "custom"
  | "grouping"
  | "filter"
  | "sort"
  | "limit"
  /** Words between parts: "from", "by", "where", ", then". */
  | "text";

export interface SentencePart {
  kind: SentencePartKind;
  text: string;
  /** Where the part is in the query document; absent for joining words. */
  path?: string | undefined;
}

/** The question as an ordered list of parts. */
export function sentence(
  query: StructuredQuery,
  metadata: MetadataProvider,
  options?: ResolveOptions,
): SentencePart[] {
  return sentenceOf(resolve(query, metadata, options));
}

/** `sentence` for a query already resolved. */
export function sentenceOf(resolved: ResolvedQuery): SentencePart[] {
  const parts: SentencePart[] = [];
  const words = (text: string) => parts.push({ kind: "text", text });
  resolved.stages.forEach((stage, index) => {
    if (index > 0) words(", then");
    const at = (...segments: (string | number)[]) => formatPath(["stages", index, ...segments]);

    if (stage.aggregations.length > 0) {
      list(
        parts,
        stage.aggregations.map((named, a) => ({
          kind: "measure" as const,
          text: named.displayName ?? exprText(named.expr),
          path: at("aggregations", a),
        })),
      );
    } else if (stage.breakouts.length > 0) {
      words("Distinct values");
    }

    if (index === 0) {
      if (stage.aggregations.length > 0 || stage.breakouts.length > 0) words("from");
      parts.push({ kind: "source", text: sourceText(resolved), path: "source" });
    }
    stage.joins.forEach((join, j) => {
      words(j === 0 ? "joined with" : "and");
      parts.push({
        kind: "join",
        text: join.columns[0]?.prefix ?? join.alias,
        path: join.path,
      });
    });
    if (stage.custom.length > 0) {
      words("with");
      list(
        parts,
        stage.custom.map((named, c) => ({
          kind: "custom" as const,
          text: named.displayName ?? exprText(named.expr),
          path: at("custom", c),
        })),
      );
    }
    if (stage.breakouts.length > 0) {
      words("by");
      list(
        parts,
        stage.breakouts.map((named, b) => ({
          kind: "grouping" as const,
          text: named.displayName ?? exprText(named.expr),
          path: at("breakouts", b),
        })),
      );
    }
    if (stage.filters.length > 0) {
      words("where");
      list(
        parts,
        stage.filters.map((filter, f) => ({
          kind: "filter" as const,
          text: filterText(filter),
          path: at("filters", f),
        })),
        "and",
      );
    }
    const sorts = stage.orderBy.filter((order) => !order.implied);
    if (sorts.length > 0) {
      words(", sorted by");
      list(
        parts,
        sorts.map((order, o) => ({
          kind: "sort" as const,
          text: `${exprText(order.expr)}, ${directionText(order.expr, order.direction)}`,
          path: at("orderBy", o),
        })),
        "then",
      );
    }
    if (stage.limit !== undefined) {
      words(",");
      parts.push({
        kind: "limit",
        text: stage.limit === 1 ? "first row" : `first ${formatNumber(stage.limit)} rows`,
        path: at("limit"),
      });
    }
  });
  return parts;
}

/** Pushes parts joined by commas and a last word: "A, B and C". */
function list(parts: SentencePart[], items: SentencePart[], last = "and"): void {
  items.forEach((item, index) => {
    if (index > 0) parts.push({ kind: "text", text: index === items.length - 1 ? last : "," });
    parts.push(item);
  });
}

function sourceText(resolved: ResolvedQuery): string {
  const source = resolved.source;
  if (source.type === "table") return source.relation.displayName;
  if (source.type === "question") return source.name;
  return "an unknown source";
}

function directionText(expr: ResolvedExpr, direction: "asc" | "desc"): string {
  const family = expr.type === "unknown" ? "other" : typeFamily(expr.type);
  if (family === "number") return direction === "asc" ? "smallest first" : "largest first";
  if (family === "temporal") return direction === "asc" ? "oldest first" : "newest first";
  if (family === "string") return direction === "asc" ? "A to Z" : "Z to A";
  return direction === "asc" ? "ascending" : "descending";
}

/** A value in a filter, in words; a truncated time's value as its period ("March 2026"). */
function valueText(expr: ResolvedExpr, unit: TimeUnit | undefined): string {
  if (expr.kind === "literal") return literalText(expr.value, expr.as, { quote: false, unit });
  return exprText(expr);
}

/** "a, b, or c" */
function orList(values: string[]): string {
  if (values.length <= 1) return values[0] ?? "nothing";
  return `${values.slice(0, -1).join(", ")}${values.length > 2 ? "," : ""} or ${values[values.length - 1]}`;
}

/** A filter in words: "Status is Paid", "Created at is in the last 12 months". */
export function filterText(expr: ResolvedExpr): string {
  if (expr.kind !== "call") return exprText(expr, { quote: false });
  const fn = expr.fn;
  const [subject, ...rest] = expr.args;
  if (fn.name === "and" || fn.name === "or") {
    return expr.args
      .map((arg) =>
        arg.kind === "call" && (arg.fn.name === "and" || arg.fn.name === "or")
          ? `(${filterText(arg)})`
          : filterText(arg),
      )
      .join(` ${fn.name} `);
  }
  if (fn.name === "not" && subject) return `not (${filterText(subject)})`;
  const operator = fn.operator;
  if (!operator || !subject) return exprText(expr, { quote: false });
  const column = exprText(subject);
  const unit = bucketUnit(subject);
  const temporal = subject.type === "date" || subject.type === "datetime";
  // A truncated time "is March 2026"; a time "is on March 5, 2026".
  const equality = fn.name === "=" || fn.name === "!=";
  const label =
    temporal && !(unit && equality) ? (operator.temporalLabel ?? operator.label) : operator.label;
  const caseNote = expr.options.caseSensitive === true ? " (case sensitive)" : "";

  switch (fn.name) {
    case "time-relative":
      return `${column} is in ${relativeText(expr.options)}`;
    case "time-range":
      return `${column} ${rangeText(rest[0], rest[1])}`;
    case "in":
    case "not-in": {
      const values = rest.map((value) => valueText(value, unit));
      if (values.length === 0) return fn.name === "in" ? `${column} is one of no values` : column;
      const verb = fn.name === "in" ? "is" : "is not";
      return values.length > 4
        ? `${column} ${fn.name === "in" ? "is one of" : "is none of"} ${values.length} values`
        : `${column} ${verb} ${orList(values)}`;
    }
    case "between":
      return `${column} ${label} ${valueText(rest[0] as ResolvedExpr, unit)} and ${valueText(rest[1] as ResolvedExpr, unit)}`;
  }
  if (operator.values === "none") return `${column} ${label}`;
  const value = rest[0];
  return value ? `${column} ${label} ${valueText(value, unit)}${caseNote}` : `${column} ${label}`;
}

function rangeText(from: ResolvedExpr | undefined, to: ResolvedExpr | undefined): string {
  const text = (end: ResolvedExpr | undefined) =>
    end?.kind === "literal" && typeof end.value === "string"
      ? formatTimeText(end.value)
      : undefined;
  const start = text(from);
  const end = text(to);
  if (start && end) return `is from ${start} up to ${end}`;
  if (start) return `is on or after ${start}`;
  if (end) return `is before ${end}`;
  return "is any time";
}
