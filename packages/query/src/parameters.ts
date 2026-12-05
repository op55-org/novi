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
import { call, dateRangeSchema, typeFamily } from "@novi/core";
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
  /** Values for a native query's template tags, by tag name. */
  tagValues: ParameterValues;
  /** Values that did not fit their parameter, which were left out. */
  diagnostics: Diagnostic[];
}

/**
 * The query with each parameter's filter added to its target stage, and
 * values for a native query's tags. A parameter without a value (nor a
 * default) adds nothing.
 */
export function applyParameters(
  query: Query,
  wiring: readonly ParameterWiring[],
  values: ParameterValues,
): AppliedParameters {
  const diagnostics: Diagnostic[] = [];
  const tagValues: ParameterValues = {};
  let next: Query = query;
  for (const { parameter, target } of wiring) {
    const value = values[parameter.id] ?? parameter.default ?? null;
    if (target.type === "tag") {
      if (query.type === "native" && hasValue(value)) tagValues[target.name] = value;
      continue;
    }
    if (next.type !== "structured") continue;
    const stage = next.stages[target.stage];
    if (!stage) {
      diagnostics.push(
        problem(
          `parameters.${parameter.id}`,
          `${parameter.name} is wired to a step the question does not have.`,
        ),
      );
      continue;
    }
    const filter = parameterFilter(parameter, target.column, value);
    if (filter === null) continue;
    if ("error" in filter) {
      diagnostics.push(problem(`parameters.${parameter.id}`, `${parameter.name}: ${filter.error}`));
      continue;
    }
    const stages = next.stages.slice();
    stages[target.stage] = { ...stage, filters: [...(stage.filters ?? []), filter] };
    next = { ...next, stages };
  }
  return { query: next, tagValues, diagnostics };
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

/** What a parameter needs to make a filter. */
export type ParameterSpec = Pick<Parameter, "type" | "operator" | "multiple">;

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

const ONE_VALUE = "Expected one value, not several.";

/**
 * The filter a parameter's value makes on a column: null when it has no
 * value, `{ error }` in words for the person when the value does not fit.
 * It is `buildFilter`'s filter for the parameter's operator, so a dashboard
 * filter and the same filter made in the builder are the same expression.
 *
 * - A `date` takes a day (`YYYY-MM-DD`) only; a `date-range` takes a
 *   `DateRange`, whose ends may be days or instants.
 * - Several values need `multiple`, except the two ends of `between`.
 * - Several values are "is one of" for `equals`, "is none of" for
 *   `not-equals`, and any of them for `contains` and `starts-with`.
 */
export function parameterFilter(
  parameter: ParameterSpec,
  column: Expr,
  value: ParameterValue | undefined,
): Expr | { error: string } | null {
  if (!hasValue(value)) return null;
  const present = value as Exclude<ParameterValue, null>;
  if (parameter.type === "date-range") return rangeFilter(parameter, column, present);
  const type = parameter.type;
  if (typeof present === "object" && !Array.isArray(present)) return { error: EXPECTED[type] };
  const values = (Array.isArray(present) ? present : [present]).filter((item) =>
    hasValue(item as ParameterValue),
  );
  if (values.length === 0) return null;
  const operator = parameter.operator ?? "equals";
  if (values.length > 1 && !parameter.multiple && operator !== "between") {
    return { error: ONE_VALUE };
  }
  const target = { ref: column, baseType: VALUE_TYPES[type] };
  const one = (fn: string, item: string | number | boolean) =>
    buildFilter(target, fn, type === "date" ? dateInput(item) : { editor: "one", value: item });
  const first = values[0] as string | number;
  switch (operator) {
    case "equals":
    case "not-equals": {
      if (values.length === 1) return one(operator === "equals" ? "=" : "!=", first);
      return buildFilter(target, operator === "equals" ? "in" : "not-in", {
        editor: "list",
        values,
      });
    }
    case "contains":
    case "starts-with": {
      const filters: Expr[] = [];
      for (const item of values) {
        const filter = one(operator, item);
        if ("error" in filter) return filter;
        filters.push(filter);
      }
      return filters.length === 1 ? (filters[0] as Expr) : call("or", filters);
    }
    case "greater-than":
    case "less-than":
      if (values.length > 1) return { error: ONE_VALUE };
      return one(operator === "greater-than" ? ">" : "<", first);
    case "between": {
      if (values.length > 2)
        return { error: "Expected two values: where the range starts and ends." };
      const last = values[1];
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

/** A date parameter's value as the date editor's input; a number is never a date. */
const dateInput = (value: string | number | boolean) =>
  ({ editor: "date", value: typeof value === "string" ? value : "" }) as const;

/** A date range parameter's filter: "is within" the absolute range, or "is in" the relative period. */
function rangeFilter(
  parameter: ParameterSpec,
  column: Expr,
  value: Exclude<ParameterValue, null>,
): Expr | { error: string } {
  const range = dateRangeSchema.safeParse(value);
  if (!range.success) return { error: EXPECTED["date-range"] };
  const operator = parameter.operator ?? "between";
  if (operator !== "between" && operator !== "equals") {
    return { error: "A range of dates can only filter with between." };
  }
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
