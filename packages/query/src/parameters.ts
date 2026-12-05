import type {
  BaseType,
  ColumnExpr,
  CustomExpr,
  DateRange,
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
import { call, dateRangeSchema, isDateOnly, lit, parseTime, typeFamily } from "@novi/core";
import type { Diagnostic } from "./diagnostics.ts";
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

/**
 * The filter a parameter's value makes on a column: null when it has no
 * value, `{ error }` when the value does not fit the parameter's type.
 */
export function parameterFilter(
  parameter: ParameterSpec,
  column: Expr,
  value: ParameterValue | undefined,
): Expr | { error: string } | null {
  if (!hasValue(value)) return null;
  const present = value as Exclude<ParameterValue, null>;
  switch (parameter.type) {
    case "text":
    case "number": {
      const type = parameter.type;
      const list = (Array.isArray(present) ? present : [present]).filter((item) =>
        hasValue(item as ParameterValue),
      );
      const converted = list.map((item) => convert(type, item));
      if (converted.some((item) => item === undefined)) {
        return { error: parameter.type === "number" ? "Expected a number." : "Expected text." };
      }
      return compare(parameter.operator ?? "equals", column, converted as (string | number)[]);
    }
    case "boolean": {
      const flag =
        typeof present === "boolean"
          ? present
          : present === "true"
            ? true
            : present === "false"
              ? false
              : undefined;
      if (flag === undefined) return { error: "Expected true or false." };
      return call(parameter.operator === "not-equals" ? "!=" : "=", [column, lit(flag)]);
    }
    case "date":
    case "date-range":
      return dateFilter(parameter, column, present);
  }
}

function convert(type: "text" | "number", value: unknown): string | number | undefined {
  if (type === "text")
    return typeof value === "string" || typeof value === "number" ? String(value) : undefined;
  const number =
    typeof value === "number"
      ? value
      : typeof value === "string"
        ? Number(value.trim())
        : Number.NaN;
  return Number.isFinite(number) ? number : undefined;
}

function compare(
  operator: NonNullable<Parameter["operator"]>,
  column: Expr,
  values: (string | number)[],
): Expr | { error: string } {
  const literals = values.map((value) => lit(value));
  const first = literals[0];
  if (!first) return { error: "Expected a value." };
  const anyOf = (fn: string) =>
    literals.length === 1
      ? call(fn, [column, first])
      : call(
          "or",
          literals.map((value) => call(fn, [column, value])),
        );
  switch (operator) {
    case "equals":
      return literals.length === 1 ? call("=", [column, first]) : call("in", [column, ...literals]);
    case "not-equals":
      return literals.length === 1
        ? call("!=", [column, first])
        : call("not-in", [column, ...literals]);
    case "contains":
      return anyOf("contains");
    case "starts-with":
      return anyOf("starts-with");
    case "greater-than":
      return call(">", [column, first]);
    case "less-than":
      return call("<", [column, first]);
    case "between": {
      const second = literals[1];
      return second ? call("between", [column, first, second]) : call(">=", [column, first]);
    }
  }
}

/** A day (`YYYY-MM-DD`) plus one. */
function nextDay(day: string): string {
  const epoch = parseTime(day, "UTC") as number;
  return new Date(epoch + 86_400_000).toISOString().slice(0, 10);
}

/** A date or time constant: a day as a date, anything else as a datetime. */
const timeLiteral = (text: string): Expr =>
  lit(text.trim(), isDateOnly(text.trim()) ? "date" : "datetime");

/** The end of a range that includes `text`: the next day for a day, the instant itself otherwise. */
const exclusiveEnd = (text: string): Expr =>
  isDateOnly(text.trim()) ? lit(nextDay(text.trim()), "date") : lit(text.trim(), "datetime");

function dateFilter(
  parameter: ParameterSpec,
  column: Expr,
  value: Exclude<ParameterValue, null>,
): Expr | { error: string } {
  const range = dateRangeSchema.safeParse(value);
  if (range.success) return rangeFilter(column, range.data);
  if (typeof value !== "string" || parseTime(value, "UTC") === null) {
    return { error: "Expected a date or a range of dates." };
  }
  const day = value.trim();
  const whole = call("time-range", [column, timeLiteral(day), exclusiveEnd(day)]);
  switch (parameter.operator ?? (parameter.type === "date" ? "equals" : "between")) {
    case "not-equals":
      return call("not", [whole]);
    case "greater-than":
      return call("time-range", [column, exclusiveEnd(day), lit(null)]);
    case "less-than":
      return call("time-range", [column, lit(null), timeLiteral(day)]);
    default:
      return whole;
  }
}

function rangeFilter(column: Expr, range: DateRange): Expr | { error: string } {
  if (range.type === "relative") {
    const { direction, amount, unit, includeCurrent } = range;
    return call("time-relative", [column], { direction, amount, unit, includeCurrent });
  }
  const from = range.from?.trim() || null;
  const to = range.to?.trim() || null;
  for (const end of [from, to]) {
    if (end !== null && parseTime(end, "UTC") === null) return { error: `"${end}" is not a date.` };
  }
  if (from === null && to === null) return { error: "A range needs at least one end." };
  return call("time-range", [
    column,
    from === null ? lit(null) : timeLiteral(from),
    to === null ? lit(null) : exclusiveEnd(to),
  ]);
}
