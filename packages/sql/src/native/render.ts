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
  extraStatement,
  type FunctionRegistry,
  hasValue,
  lex,
  numberLiteral,
  parameterFilter,
  resolveRelativeTimesIn,
  resolveTableExpression,
  type TemplateToken,
  templateTags,
  textProblem,
} from "@novi/query";
import { ExprCompiler, Statement } from "../compile/expr.ts";
import type { Dialect } from "../dialect.ts";
import {
  ident,
  join,
  marked,
  numberParam,
  param,
  type RenderedSql,
  raw,
  render,
  type Sql,
  sql,
} from "../sql.ts";
import { type NativeLanguage, sqlLanguage } from "./language.ts";

/**
 * Native queries: text in the data source's own language with template
 * tags. A value tag becomes a placeholder (a list of them for several
 * values); a field filter becomes a whole condition on its field, or one that
 * is always true without a value; `[[ … ]]` is kept only when every tag in it
 * has a value. No value is ever written into the text.
 *
 * A tag whose name is absent from the values takes its default; one given
 * as missing (or empty) has no value, so its filter is dropped even when it
 * has a default. A `required` tag without a value is refused.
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
  /**
   * Set when the text is embedded in another statement (a question built on
   * this one): one statement separator at its end is dropped, and text that
   * holds more than one statement is refused.
   */
  nested?: boolean | undefined;
}

/**
 * The language native text is written in: a language an engine declares, or
 * a dialect for the engine's SQL (`sqlLanguage`).
 */
export type NativeText = NativeLanguage | Dialect;

const languageOf = (text: NativeText): NativeLanguage =>
  "target" in text ? text : sqlLanguage(text);

/** A native query's text, parameters, and their kinds, ready for a driver. */
export function renderNative(
  query: NativeQuery,
  values: ParameterValues,
  text: NativeText,
  options: NativeOptions,
): RenderedSql {
  const language = languageOf(text);
  return render(nativeFragment(query, values, language, options), language.target);
}

/**
 * A statement that reads none of a question in SQL's rows and returns its
 * columns as its text names and types them now: the text as a subquery,
 * limited to no rows, which the engine plans and does not read. Where
 * `positional` gives how many columns the question was run with, they are
 * renamed by position, as a question built on it reads them, for text
 * whose columns share a name (which MariaDB and MySQL refuse in a
 * subquery): then the engine refuses another number of columns, and their
 * names say nothing.
 */
export function describeNative(
  query: NativeQuery,
  values: ParameterValues,
  dialect: Dialect,
  options: NativeOptions,
  positional?: number,
): RenderedSql {
  const text = nativeFragment(query, values, dialect, { ...options, nested: true });
  const limit = dialect.limit(0);
  if (positional === undefined) {
    return render(sql`SELECT * FROM (\n${text}\n) AS d0\n${limit}`, dialect);
  }
  const names = Array.from({ length: positional }, (_, index) => raw(`c${index}`));
  return render(
    sql`WITH d0 (${join(names, ", ")}) AS (\n${text}\n)\nSELECT * FROM d0\n${limit}`,
    dialect,
  );
}

/**
 * `renderNative` as a fragment, so a native question can be inlined in
 * another statement. A field filter is written by the language's dialect;
 * a language without one refuses field filters.
 */
export function nativeFragment(
  query: NativeQuery,
  values: ParameterValues,
  text: NativeText,
  options: NativeOptions,
): Sql {
  const language = languageOf(text);
  // The text is read and rendered in the language given; a query that names another is
  // refused, as one in a language this engine does not take.
  if (query.language !== language.id) {
    throw new NoviError(
      "invalid-query",
      `This data source does not take questions written in “${query.language}”. Write it in one its engine takes.`,
    );
  }
  const { diagnostics } = templateTags(query.text, language.syntax);
  fail(diagnostics);
  const { tokens } = lex(query.text, language.syntax);
  const tags = new Map(query.tags.map((tag) => [tag.name, tag]));
  const tagValue = (tag: TemplateTag): ParameterValue =>
    Object.hasOwn(values, tag.name) ? (values[tag.name] ?? null) : (tag.default ?? null);

  const problems: Diagnostic[] = [];
  for (const tag of query.tags) {
    if (tag.required && !hasValue(tagValue(tag))) {
      problems.push(tagProblem(tag.name, `${tag.displayName ?? tag.name} needs a value.`));
    }
  }
  if (options.nested) checkOneStatement(tokens);
  const tagSql = (token: Extract<TemplateToken, { kind: "tag" }>): Sql => {
    const tag = tags.get(token.name);
    if (!tag) {
      problems.push(
        tagProblem(token.name, `The query uses {{${token.name}}}, which is not one of its tags.`),
      );
      return raw("NULL");
    }
    const value = tagValue(tag);
    // What the language's text may hold is its declaration (`NativeSyntax.tagKinds`); a field
    // filter's condition is written by its dialect, which only an engine's SQL has.
    if (!language.syntax.tagKinds.includes(tag.kind)) {
      problems.push(tagProblem(tag.name, tagKindRefused(tag, language)));
      return raw("NULL");
    }
    if (tag.kind === "field-filter") {
      if (language.dialect === undefined) {
        problems.push(tagProblem(tag.name, tagKindRefused(tag, language)));
        return raw("NULL");
      }
      return fieldFilter(tag, value, language.dialect, options, problems);
    }
    if (!hasValue(value)) {
      // A required tag without a value was reported once already.
      if (!tag.required) {
        problems.push(tagProblem(tag.name, `${tag.displayName ?? tag.name} needs a value.`));
      }
      return raw("NULL");
    }
    return valueSql(tag, value, problems);
  };

  // The text, with each optional clause kept only when all its tags have values. Each piece
  // is marked with where it came from in the text, so a place the engine names in the
  // statement can be found in the text (`templatePlace`).
  const parts: Sql[] = [];
  let clause: Sql[] | undefined;
  let clauseComplete = true;
  for (const token of tokens) {
    switch (token.kind) {
      case "text":
        (clause ?? parts).push(marked(token.start, true, raw(token.text)));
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
        (clause ?? parts).push(marked(token.start, false, tagSql(token)));
        break;
      }
      case "separator":
        // Embedded, the one statement's separator is dropped (`checkOneStatement`).
        if (!options.nested) (clause ?? parts).push(marked(token.start, true, raw(";")));
        break;
      case "placeholder":
        break;
    }
  }
  fail(problems);
  return join(parts, "");
}

/**
 * Where an index in a rendered native statement (`renderNative`) is in the
 * query's text, from the statement's marks: within text kept as written,
 * the same character; within what a tag became, the tag. Undefined for a
 * statement without marks, or an index before the first.
 */
export function templatePlace(marks: RenderedSql["marks"], index: number): number | undefined {
  let found: { rendered: number; at: number; verbatim: boolean } | undefined;
  for (const each of marks ?? []) {
    if (each.rendered > index) break;
    found = each;
  }
  if (!found) return undefined;
  return found.verbatim ? found.at + (index - found.rendered) : found.at;
}

/** Refuses text that holds more than one statement (`extraStatement`). */
function checkOneStatement(tokens: readonly TemplateToken[]): void {
  const extra = extraStatement(tokens);
  if (extra === undefined) return;
  fail([
    textProblem(
      extra,
      "A question built on this SQL must hold one statement. Remove the other statements, or the `;` between them.",
    ),
  ]);
}

/** Why a tag of a kind its language does not take is refused, in words for the person. */
function tagKindRefused(tag: TemplateTag, language: NativeLanguage): string {
  const name = tag.displayName ?? tag.name;
  if (language.syntax.tagKinds.length === 0) {
    return `${name} is a variable, and ${language.displayName} takes none: write its value in the query instead.`;
  }
  return tag.kind === "field-filter"
    ? `${name} is a field filter, which ${language.displayName} does not take. Make it a value.`
    : `${name} is a value, which ${language.displayName} does not take.`;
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

/**
 * Text of a number as a parameter: a number when a double holds it exactly
 * as written, else an exact number (`as: "number"`), so an identifier beyond
 * 2^53 or a decimal of many digits is never rounded. Undefined when it is not
 * a number.
 */
function exactNumber(text: string): Sql | undefined {
  const literal = numberLiteral(text);
  if (literal === undefined) return undefined;
  return literal.as === "number"
    ? param(String(literal.value), "exact")
    : numberParam(literal.value as number);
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
      if (typeof value === "string") {
        const exact = exactNumber(value);
        if (exact !== undefined) return exact;
      }
      if (typeof value === "number" && Number.isFinite(value)) return numberParam(value);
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
    databaseType: null,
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
      // Read as a table's column of its type is read (`Dialect.storedRead`).
      const databaseType = info.databaseType ?? undefined;
      const through = dialect.storedRead?.(reference, { baseType: column.baseType, databaseType });
      if (storage && (column.baseType === "date" || column.baseType === "datetime")) {
        const read = dialect.time.read(through?.sql ?? reference, storage, {
          sourceZone: settings.sourceTimeZone,
          type: column.baseType,
        });
        return {
          sql: read.sql,
          type: column.baseType,
          time: read.time,
          stored: { storage, column: reference },
          databaseType,
          storedRead: through,
        };
      }
      return through === undefined
        ? { sql: reference, type: column.baseType }
        : { sql: through.sql, type: column.baseType, databaseType, storedRead: through };
    },
    output: () => ({ sql: raw("NULL"), type: "unknown" }),
  });
  const condition = compiler.compile(resolved.expr, "condition");
  problems.push(...statement.diagnostics);
  return condition.sql;
}
