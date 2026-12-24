import type {
  BaseType,
  ColumnExpr,
  CustomExpr,
  Expr,
  FieldOrigin,
  MetadataProvider,
  Parameter,
  ParameterTarget,
  ParameterType,
  ParameterValue,
  ParameterValues,
  Query,
  StructuredQuery,
} from "@novi/core";
import {
  call,
  dateRangeSchema,
  type ParameterKind,
  parameterCount,
  parameterItem,
  parameterLimit,
  parameterOperator,
  readParameterValue,
  typeFamily,
} from "@novi/core";
import type { Diagnostic } from "./diagnostics.ts";
import { buildFilter } from "./filters.ts";
import { type ResolveOptions, resolve } from "./resolve.ts";
import { scopeOf } from "./scope.ts";

/**
 * Dashboard parameters: which columns a parameter can be wired to, and the
 * filters its value becomes. A date range becomes a `time-range` (or a
 * relative period, resolved later by `resolveRelativeTimes`); several
 * values become `in`.
 */

/** A column a parameter can filter, in the input of one stage. */
export interface FilterTarget {
  stage: number;
  column: ColumnExpr | CustomExpr;
  /** "Product → Category". */
  label: string;
  baseType: BaseType;
  semanticType: string | null;
  /**
   * The field its values come from, with `via` when one foreign key away, so
   * a dashboard can wire a parameter to every card reading the same field.
   */
  field?: FieldOrigin | undefined;
}

/** Whether a parameter of `type` can filter a column of `baseType`. */
export function parameterFits(type: ParameterType, baseType: BaseType): boolean {
  if (baseType === "unknown") return true;
  const family = typeFamily(baseType);
  switch (type) {
    case "text":
      return family === "string";
    case "number":
      return family === "number";
    case "boolean":
      return family === "boolean";
    case "date":
    case "date-range":
      return family === "temporal";
  }
}

/**
 * The columns a parameter can be wired to, stage by stage: the input of each
 * stage, its joins, the tables one foreign key away (first stage), and its
 * custom columns. Given a type, only columns it fits.
 */
export function filterTargets(
  query: StructuredQuery,
  metadata: MetadataProvider,
  type?: ParameterType,
  options?: ResolveOptions,
): FilterTarget[] {
  const resolved = resolve(query, metadata, options);
  const targets: FilterTarget[] = [];
  resolved.stages.forEach((_, stage) => {
    for (const group of scopeOf(resolved, stage, "filters", metadata)) {
      for (const column of group.columns) {
        if (column.ref.type === "output") continue;
        if (type !== undefined && !parameterFits(type, column.baseType)) continue;
        targets.push({
          stage,
          column: column.ref,
          label: column.label,
          baseType: column.baseType,
          semanticType: column.semanticType,
          field: column.field,
        });
      }
    }
  });
  return targets;
}

/** A parameter wired to a target of one query. */
export interface ParameterWiring {
  parameter: Parameter;
  target: ParameterTarget;
}

export interface AppliedParameters {
  query: Query;
  /**
   * Values for a native query's tags, by tag name. A tag is absent when its
   * parameter was not given and has no default, so the tag's own default
   * applies; null when the parameter was cleared.
   */
  tagValues: ParameterValues;
  /**
   * Why the query cannot run with these values: a value that does not fit,
   * a required parameter without one, or a wiring to a target the query does
   * not have. The caller refuses the run when there is any.
   */
  diagnostics: Diagnostic[];
}

/**
 * The query with each parameter's filter added to its target stage, and
 * values for a native query's tags.
 *
 * Values are read by parameter id:
 *
 * | In `values` | Means |
 * | --- | --- |
 * | absent | The parameter's default; with none, no filter (a tag falls back on its own default). |
 * | `null`, empty text, or an empty list | Cleared: no filter, even when there is a default. |
 * | a value | That value. |
 *
 * A required parameter left without a value, and a wiring to a step,
 * column kind, or tag the query does not have, are diagnostics: a filter
 * that was asked for is never dropped silently.
 */
export function applyParameters(
  query: Query,
  wiring: readonly ParameterWiring[],
  values: ParameterValues,
): AppliedParameters {
  const diagnostics: Diagnostic[] = [];
  const tagValues: ParameterValues = {};
  const required = new Set<string>();
  let next: Query = query;
  for (const { parameter, target } of wiring) {
    const path = `parameters.${parameter.id}`;
    const given = Object.hasOwn(values, parameter.id);
    const value = parameterValue(parameter, values);
    if (parameter.required && !hasValue(value) && !required.has(parameter.id)) {
      required.add(parameter.id);
      diagnostics.push({
        path,
        code: "parameter-required",
        message: `${parameter.name} needs a value.`,
        severity: "error",
      });
    }
    if (target.type === "tag") {
      if (query.type !== "native") {
        diagnostics.push(
          problem(
            path,
            `${parameter.name} is wired to a SQL variable, but this question is not written in SQL.`,
          ),
        );
        continue;
      }
      if (!query.tags.some((tag) => tag.name === target.name)) {
        diagnostics.push(
          problem(
            path,
            `${parameter.name} is wired to the variable {{${target.name}}}, which the question does not have.`,
          ),
        );
        continue;
      }
      if (given || parameter.default !== undefined) tagValues[target.name] = value;
      continue;
    }
    if (next.type !== "structured") {
      diagnostics.push(
        problem(
          path,
          `${parameter.name} is wired to a column, but this question is written in SQL: wire it to one of its variables.`,
        ),
      );
      continue;
    }
    const stage = next.stages[target.stage];
    if (!stage) {
      diagnostics.push(
        problem(path, `${parameter.name} is wired to a step the question does not have.`),
      );
      continue;
    }
    const filter = parameterFilter(parameter, target.column, value);
    if (filter === null) continue;
    if ("error" in filter) {
      diagnostics.push(problem(path, `${parameter.name}: ${filter.error}`));
      continue;
    }
    const stages = next.stages.slice();
    stages[target.stage] = { ...stage, filters: [...(stage.filters ?? []), filter] };
    next = { ...next, stages };
  }
  return { query: next, tagValues, diagnostics };
}

/**
 * The value a parameter applies: the one given, `null` where it was
 * cleared, and its default only where nothing was given for it.
 */
export function parameterValue(
  parameter: Pick<Parameter, "id" | "default">,
  values: ParameterValues,
): ParameterValue {
  return Object.hasOwn(values, parameter.id)
    ? (values[parameter.id] ?? null)
    : (parameter.default ?? null);
}

const problem = (path: string, message: string): Diagnostic => ({
  path,
  code: "invalid-parameter",
  message,
  severity: "error",
});

/** Whether a value counts as given: null, empty text, and an empty list do not. */
export function hasValue(value: ParameterValue | undefined): boolean {
  if (value === null || value === undefined) return false;
  if (typeof value === "string") return value.trim() !== "";
  if (Array.isArray(value)) return value.length > 0;
  return true;
}

/** The type of column `buildFilter` reads a parameter's values as. */
const VALUE_TYPES: Record<Exclude<ParameterType, "date-range">, BaseType> = {
  text: "string",
  number: "decimal",
  boolean: "boolean",
  date: "date",
};

const EXPECTED: Record<ParameterType, string> = {
  text: "Expected text.",
  number: "Expected a number.",
  boolean: "Expected true or false.",
  date: "Expected a date, such as 2026-01-15.",
  "date-range": "Expected a range of dates.",
};

/** What a kind of filter compares, in words for a comparison it does not make. */
const KIND_WORDS: Record<Exclude<ParameterType, "date-range">, string> = {
  text: "text",
  number: "numbers",
  boolean: "yes or no",
  date: "dates",
};

/**
 * The filter a parameter's value makes on a column: null when it has no
 * value, `{ error }` in words for the person when the value does not fit.
 * It is `buildFilter`'s filter for the parameter's operator, so a dashboard
 * filter and the same filter made in the builder are the same expression.
 *
 * - The value is read as every screen reads it (`readParameterValue`), so
 *   a default saved as text asks for what its button says.
 * - Which comparisons a kind makes, and how many values each takes, is
 *   `PARAMETER_COMPARISONS`.
 * - Several values are "is one of" for `equals`, "is none of" for
 *   `not-equals`, and any of them for `contains` and `starts-with`.
 */
export function parameterFilter(
  parameter: ParameterKind,
  column: Expr,
  value: ParameterValue | undefined,
): Expr | { error: string } | null {
  if (value === undefined || value === null || !hasValue(value)) return null;
  const { type } = parameter;
  if (type === "date-range") return rangeFilter(parameter, column, value);
  const operator = parameterOperator(parameter);
  const count = parameterCount(parameter);
  if (count === undefined) {
    return { error: `Choose another condition: this one does not compare ${KIND_WORDS[type]}.` };
  }
  const given = Array.isArray(value) ? value.filter((item) => hasValue(item)) : [value];
  if (given.length === 0) return null;
  if (given.length > parameterLimit(parameter)) {
    return {
      error:
        count === "ends"
          ? "Expected two values: where the range starts and ends."
          : "Expected one value, not several.",
    };
  }
  const read = readParameterValue(parameter, value);
  const values = Array.isArray(read) ? read : [read];
  const first = values[0];
  if (first === undefined || first === null || typeof first === "object")
    return { error: EXPECTED[type] };
  const target = { ref: column, baseType: VALUE_TYPES[type] };
  const one = (fn: string, item: string | number | boolean) =>
    buildFilter(
      target,
      fn,
      type === "date" ? { editor: "date", value: String(item) } : { editor: "one", value: item },
    );
  const list = values.filter((item) => typeof item === "string" || typeof item === "number");
  switch (operator) {
    case "equals":
    case "not-equals": {
      if (values.length === 1) return one(operator === "equals" ? "=" : "!=", first);
      return buildFilter(target, operator === "equals" ? "in" : "not-in", {
        editor: "list",
        values: list,
      });
    }
    case "contains":
    case "starts-with": {
      const filters: Expr[] = [];
      for (const item of list) {
        const filter = one(operator, item);
        if ("error" in filter) return filter;
        filters.push(filter);
      }
      return filters.length === 1 ? (filters[0] as Expr) : call("or", filters);
    }
    case "greater-than":
    case "less-than":
      return one(operator === "greater-than" ? ">" : "<", first);
    case "between": {
      const last = list[1];
      if (last === undefined) return one(">=", first);
      return buildFilter(
        target,
        "between",
        type === "date"
          ? { editor: "date-range", from: String(first), to: String(last) }
          : { editor: "two", from: first, to: last },
      );
    }
  }
}

/** A date range parameter's filter: "is within" the absolute range, or "is in" the relative period. */
function rangeFilter(
  parameter: ParameterKind,
  column: Expr,
  value: Exclude<ParameterValue, null>,
): Expr | { error: string } {
  if (parameterCount(parameter) === undefined) {
    return { error: "A range of dates can only filter with between." };
  }
  // An object that names no period goes on, for the builder's words of what it lacks.
  const range = dateRangeSchema.safeParse(parameterItem("date-range", value) ?? value);
  if (!range.success) return { error: EXPECTED["date-range"] };
  const target = { ref: column, baseType: "datetime" as const };
  if (range.data.type === "relative") {
    const { direction, amount, unit, includeCurrent } = range.data;
    return buildFilter(target, "time-relative", {
      editor: "relative",
      period: { direction, amount, unit, includeCurrent },
    });
  }
  return buildFilter(target, "time-range", {
    editor: "date-range",
    from: range.data.from,
    to: range.data.to,
  });
}
