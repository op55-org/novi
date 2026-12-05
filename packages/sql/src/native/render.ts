import type {
  BaseType,
  ColumnInfo,
  Json,
  NativeQuery,
  ParameterValue,
  ParameterValues,
  RelationInfo,
  TemplateTag,
  WeekStart,
} from "@novi/core";
import { col, isDateOnly, NoviError, parseTime } from "@novi/core";
import {
  builtinFunctions,
  type Diagnostic,
  type FunctionRegistry,
  hasValue,
  parameterFilter,
  resolveRelativeTimesIn,
  resolveTableExpression,
} from "@novi/query";
import { ExprCompiler, Statement } from "../compile/expr.ts";
import type { Dialect } from "../dialect.ts";
import { ident, join, param, raw, render, type Sql, type SqlParam, sql } from "../sql.ts";
import { lex, type Token } from "./lexer.ts";

/**
 * Native queries: text in the data source's own language with template
 * tags. A value tag becomes a placeholder (a list of them for several
 * values); a field filter becomes a whole condition on its field, or one that
 * is always true without a value; `[[ … ]]` is kept only when every tag in it
 * has a value. No value is ever written into the text.
 */

export interface NativeOptions {
  reportTimeZone: string;
  sourceTimeZone?: string | undefined;
  weekStart: WeekStart | number;
  /** The current time, for relative date ranges. Epoch milliseconds. */
  now: number;
  /** What the metadata says of a field filter's column; the dialect's defaults when unknown. */
  field?: ((field: NonNullable<TemplateTag["field"]>) => ColumnInfo | undefined) | undefined;
  functions?: FunctionRegistry | undefined;
}

/** A tag's use in the text. */
export interface TagUse {
  name: string;
  /** Inside an optional clause. */
  optional: boolean;
  start: number;
}

/** The tags a native query's text uses, in order, and what is wrong with the text. */
export function templateTags(
  text: string,
  dialect: Dialect,
): { uses: TagUse[]; names: string[]; diagnostics: Diagnostic[] } {
  const { tokens, problems } = lex(text, dialect.syntax);
  const diagnostics: Diagnostic[] = problems.map((problem) =>
    textProblem(problem.start, problem.message),
  );
  const uses: TagUse[] = [];
  let open: number | undefined;
  for (const token of tokens) {
    if (token.kind === "open") {
      if (open !== undefined)
        diagnostics.push(textProblem(token.start, "Optional clauses `[[ … ]]` cannot be nested."));
      open = token.start;
    } else if (token.kind === "close") {
      if (open === undefined)
        diagnostics.push(textProblem(token.start, "`]]` closes no optional clause."));
      open = undefined;
    } else if (token.kind === "tag") {
      uses.push({ name: token.name, optional: open !== undefined, start: token.start });
    } else if (token.kind === "placeholder") {
      diagnostics.push(
        textProblem(
          token.start,
          `Write a tag such as {{value}} instead of the placeholder ${token.text}.`,
        ),
      );
    }
  }
  if (open !== undefined)
    diagnostics.push(textProblem(open, "An optional clause `[[` is not closed with `]]`."));
  const names = [...new Set(uses.map((use) => use.name))];
  return { uses, names, diagnostics };
}

const textProblem = (start: number, message: string): Diagnostic => ({
  path: `text[${start}]`,
  code: "invalid-clause",
  message,
  severity: "error",
});

/** A native query's text and parameters, ready for a driver. */
export function renderNative(
  query: NativeQuery,
  values: ParameterValues,
  dialect: Dialect,
  options: NativeOptions,
): { text: string; params: SqlParam[] } {
  return render(nativeFragment(query, values, dialect, options), dialect);
}

/** `renderNative` as a fragment, so a native question can be inlined in another statement. */
export function nativeFragment(
  query: NativeQuery,
  values: ParameterValues,
  dialect: Dialect,
  options: NativeOptions,
): Sql {
  const { diagnostics } = templateTags(query.text, dialect);
  fail(diagnostics);
  const { tokens } = lex(query.text, dialect.syntax);
  const tags = new Map(query.tags.map((tag) => [tag.name, tag]));
  const tagValue = (tag: TemplateTag): ParameterValue => {
    const given = values[tag.name];
    return hasValue(given) ? (given as ParameterValue) : (tag.default ?? null);
  };

  const problems: Diagnostic[] = [];
  const tagSql = (token: Extract<Token, { kind: "tag" }>): Sql => {
    const tag = tags.get(token.name);
    if (!tag) {
      problems.push(
        tagProblem(token.name, `The query uses {{${token.name}}}, which is not one of its tags.`),
      );
      return raw("NULL");
    }
    const value = tagValue(tag);
    if (tag.kind === "field-filter") return fieldFilter(tag, value, dialect, options, problems);
    if (!hasValue(value)) {
      problems.push(tagProblem(tag.name, `${tag.displayName ?? tag.name} needs a value.`));
      return raw("NULL");
    }
    return valueSql(tag, value, problems);
  };

  // The text, with each optional clause kept only when all its tags have values.
  const parts: Sql[] = [];
  let clause: Sql[] | undefined;
  let clauseComplete = true;
  for (const token of tokens) {
    switch (token.kind) {
      case "text":
        (clause ?? parts).push(raw(token.text));
        break;
      case "open":
        clause = [];
        clauseComplete = true;
        break;
      case "close":
        if (clause && clauseComplete) parts.push(...clause);
        clause = undefined;
        break;
      case "tag": {
        const tag = tags.get(token.name);
        if (clause && (!tag || !hasValue(tagValue(tag)))) {
          clauseComplete = false;
          break;
        }
        (clause ?? parts).push(tagSql(token));
        break;
      }
      case "placeholder":
        break;
    }
  }
  fail(problems);
  return join(parts, "");
}

const tagProblem = (name: string, message: string): Diagnostic => ({
  path: `tags.${name}`,
  code: "invalid-parameter",
  message,
  severity: "error",
});

function fail(diagnostics: readonly Diagnostic[]): void {
  const first = diagnostics[0];
  if (first) {
    throw new NoviError("invalid-query", first.message, {
      details: { diagnostics: diagnostics as unknown as Json },
    });
  }
}

/** One value as a parameter of the tag's type. */
function scalar(tag: TemplateTag, value: unknown, problems: Diagnostic[]): Sql {
  const label = tag.displayName ?? tag.name;
  switch (tag.type) {
    case "text":
      if (typeof value === "string" || typeof value === "number")
        return param(String(value), "text");
      break;
    case "number": {
      const number =
        typeof value === "number"
          ? value
          : typeof value === "string"
            ? Number(value.trim())
            : Number.NaN;
      if (Number.isFinite(number))
        return param(number, Number.isSafeInteger(number) ? "integer" : "number");
      break;
    }
    case "boolean":
      if (typeof value === "boolean") return param(value, "boolean");
      if (value === "true" || value === "false") return param(value === "true", "boolean");
      break;
    case "date":
      if (typeof value === "string" && isDateOnly(value.trim())) return param(value.trim(), "date");
      if (typeof value === "string" && parseTime(value, "UTC") !== null) {
        return param(parseTime(value, "UTC") as number, "instant");
      }
      break;
    case "date-range":
      problems.push(tagProblem(tag.name, `${label} is a range: use it as a field filter.`));
      return raw("NULL");
  }
  problems.push(tagProblem(tag.name, `${label} does not accept ${JSON.stringify(value)}.`));
  return raw("NULL");
}

function valueSql(tag: TemplateTag, value: ParameterValue, problems: Diagnostic[]): Sql {
  if (Array.isArray(value)) {
    if (!tag.multiple && value.length > 1) {
      problems.push(tagProblem(tag.name, `${tag.displayName ?? tag.name} takes one value.`));
      return raw("NULL");
    }
    return join(
      value.map((item) => scalar(tag, item, problems)),
      ", ",
    );
  }
  return scalar(tag, value, problems);
}

/** The base type a field filter's column is assumed to have, from the tag's type. */
function assumedType(tag: TemplateTag): BaseType {
  switch (tag.type) {
    case "number":
      return "float";
    case "boolean":
      return "boolean";
    case "date":
    case "date-range":
      return "datetime";
    default:
      return "string";
  }
}

/** A field filter's condition: the parameter's comparison on the field, or always true without a value. */
function fieldFilter(
  tag: TemplateTag,
  value: ParameterValue,
  dialect: Dialect,
  options: NativeOptions,
  problems: Diagnostic[],
): Sql {
  const field = tag.field;
  if (!field) {
    problems.push(
      tagProblem(tag.name, `${tag.displayName ?? tag.name} is a field filter without a field.`),
    );
    return raw("NULL");
  }
  const filter = parameterFilter(tag, col(field.column), value);
  if (filter === null) return raw("1 = 1");
  if ("error" in filter) {
    problems.push(tagProblem(tag.name, `${tag.displayName ?? tag.name}: ${filter.error}`));
    return raw("NULL");
  }
  const known = options.field?.(field);
  const type = assumedType(tag);
  const info: ColumnInfo = known ?? {
    name: field.column,
    displayName: tag.displayName ?? field.column,
    baseType: type,
    semanticType: null,
    temporalStorage: type === "datetime" ? dialect.defaultTemporalStorage : null,
    primaryKey: false,
    foreignKey: null,
    visibility: "visible",
    display: null,
    fingerprint: null,
  };
  const relation: RelationInfo = {
    schema: field.schema,
    name: field.table,
    displayName: field.table,
    columns: [info],
  };
  const settings = {
    reportTimeZone: options.reportTimeZone,
    sourceTimeZone: options.sourceTimeZone ?? "UTC",
    weekStart: options.weekStart,
  };
  const expr = resolveRelativeTimesIn(
    filter,
    options.now,
    settings.reportTimeZone,
    settings.weekStart as WeekStart,
  );
  const functions = options.functions ?? builtinFunctions();
  const resolved = resolveTableExpression(expr, relation, { functions });
  for (const diagnostic of resolved.diagnostics)
    problems.push(tagProblem(tag.name, diagnostic.message));
  const statement = new Statement(dialect, settings, functions);
  const reference = field.alias
    ? sql`${ident(field.alias)}.${ident(field.column)}`
    : sql`${ident(field.table)}.${ident(field.column)}`;
  const compiler = new ExprCompiler(statement, {
    column: (column) => {
      const storage = info.temporalStorage;
      if (storage && (column.baseType === "date" || column.baseType === "datetime")) {
        const read = dialect.time.read(reference, storage);
        return {
          sql: read.sql,
          type: column.baseType,
          time: read.time,
          stored: { storage, column: reference },
        };
      }
      return { sql: reference, type: column.baseType };
    },
    output: () => ({ sql: raw("NULL"), type: "unknown" }),
  });
  const condition = compiler.compile(resolved.expr);
  problems.push(...statement.diagnostics);
  return condition.sql;
}
