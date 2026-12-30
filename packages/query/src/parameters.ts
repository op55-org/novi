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
  TemplateTag,
} from "@novi/core";
import {
  call,
  col,
  dateRangeSchema,
  NoviError,
  type ParameterKind,
  parameterComparison,
  parameterCount,
  parameterLimit,
  parameterOperator,
  readParameterValue,
  tagMisfit,
  targetKey,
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
  /** Its own name: "Category". */
  displayName: string;
  /** Its name with where it comes from: "Product → Category". */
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

/** The kinds of filter a column is offered as, the first that fits: a period for dates and times. */
const COLUMN_KINDS = ["text", "number", "date-range", "boolean"] as const;

/** The kind of filter made on a column of `baseType`; undefined for a type nothing filters. */
export function parameterTypeOf(baseType: BaseType): ParameterType | undefined {
  return COLUMN_KINDS.find((type) => parameterFits(type, baseType));
}

/** Semantic types of values there are few of, which people choose among. */
const CATEGORIES = new Set(["category", "country", "region", "city"]);

/**
 * Where a column stands among those a filter can be made on, least first:
 * categories, dates and times (0), other columns (1), keys (2).
 */
export function filterRank(column: Pick<FilterTarget, "baseType" | "semanticType">): 0 | 1 | 2 {
  const { baseType, semanticType } = column;
  if (semanticType === "key" || semanticType === "foreign-key") return 2;
  if (semanticType !== null && CATEGORIES.has(semanticType)) return 0;
  return typeFamily(baseType) === "temporal" ? 0 : 1;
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
          displayName: column.displayName,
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

/** What a SQL variable takes: one that is a value has no comparison, and takes as many as it says. */
const tagKind = ({ kind, type, operator, multiple }: TemplateTag): ParameterKind =>
  kind === "field-filter" ? { type, operator, multiple } : { type, multiple };

/** A comparison by what it does: a period's two names are one. */
const comparisonOf = (parameter: ParameterKind) =>
  parameter.type === "date-range" && parameterCount(parameter) !== undefined
    ? "between"
    : parameterOperator(parameter);

/**
 * How a filter and a SQL variable disagree; null when the filter can be
 * wired to it. A variable takes values of its type alone, and none where
 * none could fit it (`tagMisfit`: `variable`). A field filter compares by
 * itself, so the comparison is one both make. Neither takes more values
 * than it says, and a filter that may ask for more does not fit.
 */
export function tagMismatch(
  parameter: ParameterKind,
  tag: TemplateTag,
): "type" | "variable" | "comparison" | "count" | null {
  if (parameter.type !== tag.type) return "type";
  if (tagMisfit(tag) !== undefined) return "variable";
  if (tag.kind === "field-filter" && comparisonOf(parameter) !== comparisonOf(tag)) {
    return "comparison";
  }
  return parameterLimit(parameter) > parameterLimit(tagKind(tag)) ? "count" : null;
}

/** What a filter of each type takes, in the words of a refusal. */
const TAKES: Record<ParameterType, string> = {
  text: "text",
  number: "numbers",
  boolean: "true or false",
  date: "dates",
  "date-range": "ranges of dates",
};

/**
 * Why a filter does not fit a target of a card's query, in words that name
 * the filter, for whoever saves the wire; null when it fits. `offered` is
 * what the query offers a filter (`filterTargets`): without it, a column is
 * held only to being of a step the query has. Whether someone may wire it
 * is not decided here.
 */
export function wireRefusal(
  parameter: Parameter,
  query: Query,
  target: ParameterTarget,
  offered?: readonly FilterTarget[],
): string | null {
  const named = `The filter “${parameter.name}”`;
  if (target.type === "tag") {
    const tag = query.type === "native" ? query.tags.find((t) => t.name === target.name) : null;
    const variable = `{{${target.name}}}`;
    if (!tag) return `${named} is wired to ${variable}, which the card's SQL does not have.`;
    switch (tagMismatch(parameter, tag)) {
      case "type":
        return `${named} takes ${TAKES[parameter.type]}, and ${variable} takes ${TAKES[tag.type]}.`;
      case "variable":
        return `${named} cannot be wired to ${variable}. ${tagMisfit(tag)?.message}`;
      case "comparison":
        return `${named} and ${variable} compare differently. Choose the same comparison for both.`;
      case "count":
        return `${named} can ask for more than one value, and ${variable} takes one. Let the filter take one, or ${variable} several.`;
      case null:
        return null;
    }
  }
  const lost = `${named} is wired to a column the card's question does not have.`;
  if (query.type !== "structured" || !query.stages[target.stage]) return lost;
  if (offered === undefined) return null;
  const key = targetKey(target);
  const found = offered.find((each) => targetKey({ type: "column", ...each }) === key);
  if (!found) return lost;
  return parameterFits(parameter.type, found.baseType)
    ? null
    : `${named} takes ${TAKES[parameter.type]}, and cannot filter “${found.label}”.`;
}

/**
 * Why a run cannot give a SQL variable a filter's value, for whoever reads
 * the card; null when it can. Without a value nothing is compared. A filter
 * that may ask for several, wired while the variable took several, still
 * gives one that takes one a single value.
 */
function valueRefusal(parameter: Parameter, tag: TemplateTag, value: ParameterValue) {
  const mismatch = hasValue(value) ? tagMismatch(parameter, tag) : null;
  if (mismatch === null) return null;
  if (mismatch !== "count") {
    // A plain variable, or one that must have a value, would not run without one either.
    const clears = tag.kind === "field-filter" && !tag.required && !parameter.required;
    return `The filter “${parameter.name}” does not fit this card, so the card did not run. ${
      clears ? "Clear the filter to see the card, or ask" : "Ask"
    } the dashboard's owner to mend it.`;
  }
  const given = Array.isArray(value) ? value.filter((item) => hasValue(item)).length : 1;
  return given <= parameterLimit(tagKind(tag))
    ? null
    : `This card takes one value of the filter “${parameter.name}”, so it did not run. Choose one to see the card, or ask the dashboard's owner to mend it.`;
}

/**
 * Which of a filter's settings its comparison uses, for every screen and
 * the server:
 *
 * - `list` is its fixed choices, which restrict what may be chosen whatever
 *   the comparison.
 * - `targets` is whether it lists the values of the fields it filters. With
 *   neither, a value is typed.
 * - `several` is whether it can take several values.
 *
 * The last two are `PARAMETER_COMPARISONS`' to say, as is what the
 * condition a value makes can take (`parameterFilter`), so no setting is
 * left out that the condition uses, and none kept that it refuses.
 */
export function filterOptions(parameter: ParameterKind & Pick<Parameter, "values">) {
  const { values } = parameter;
  const comparison = parameterComparison(parameter);
  return {
    list: values?.source === "list" ? values.options : undefined,
    targets: values?.source === "targets" && comparison?.lists === true,
    several: comparison?.takes === "several",
  };
}

/** Leave out settings that do not apply to the control shown to the reader. */
export function controlParameter(parameter: Parameter): Parameter {
  const { list, targets, several } = filterOptions(parameter);
  const result = { ...parameter };
  if (!list && !targets) delete result.values;
  if (!several) delete result.multiple;
  return result;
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
 * | `null`, blank text, or a list of nothing else | Cleared: no filter, even when there is a default. |
 * | a value | That value. |
 *
 * A required parameter left without a value, and a wiring to a step,
 * column kind, or tag the query does not have, are diagnostics: a filter
 * that was asked for is never dropped silently. So is a value for a SQL
 * variable that compares otherwise, or more of them than it takes
 * (`tagMismatch`): the SQL's own comparison never answers under the
 * filter's name.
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
      const tag = query.tags.find((tag) => tag.name === target.name);
      if (!tag) {
        diagnostics.push(
          problem(
            path,
            `${parameter.name} is wired to the variable {{${target.name}}}, which the question does not have.`,
          ),
        );
        continue;
      }
      const refused = valueRefusal(parameter, tag, value);
      if (refused !== null) {
        diagnostics.push(problem(path, refused));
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

/**
 * Whether a value counts as given: null, blank text, and a list of nothing
 * else do not. A condition leaves blanks out, so a list of them would pass
 * for the value a required filter needs and then filter nothing.
 */
export function hasValue(value: ParameterValue | undefined): boolean {
  if (value === null || value === undefined) return false;
  if (typeof value === "string") return value.trim() !== "";
  if (Array.isArray(value)) return value.some((item) => hasValue(item));
  return true;
}

/** A SQL review needs exactly the requested variables, by question. Missing
 * values ask for input before a stale set of keys can be accepted. */
export function reviewValuesError(
  reviewInputs: { id: string; name: string; parameters: Parameter[] }[],
  values: Record<string, ParameterValues> | undefined,
) {
  const needed = new Map(reviewInputs.map(({ id, parameters }) => [id, parameters]));
  for (const [id, parameters] of needed) {
    const supplied = values?.[id];
    if (
      !supplied ||
      parameters.some((p) => !Object.hasOwn(supplied, p.id) || !hasValue(supplied[p.id]))
    )
      return new NoviError("invalid-request", "Choose values to review the SQL.", {
        details: { reviewInputs },
      });
  }
  for (const [id, supplied] of Object.entries(values ?? {})) {
    const parameters = needed.get(id);
    if (!parameters || Object.keys(supplied).some((key) => !parameters.some((p) => p.id === key)))
      return new NoviError("conflict", "The variables changed. Review the page again.");
  }
  return null;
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
 * - Every operator it uses is Novi's own, which every registry of functions
 *   holds, so it is not given one.
 */
export function parameterFilter(
  parameter: ParameterKind,
  column: Expr,
  value: ParameterValue | undefined,
): Expr | { error: string } | null {
  if (value === undefined || value === null || !hasValue(value)) return null;
  const { type } = parameter;
  const given = Array.isArray(value) ? value.filter((item) => hasValue(item)) : [value];
  if (type === "date-range") return rangeFilter(parameter, column, value);
  const operator = parameterOperator(parameter);
  const count = parameterCount(parameter);
  if (count === undefined) {
    return { error: `Choose another condition: this one does not compare ${KIND_WORDS[type]}.` };
  }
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

/** Whether a run takes a value for a filter: one its comparison can use, or none. */
export function valueFits(parameter: ParameterKind, value: ParameterValue | undefined): boolean {
  const filter = parameterFilter(parameter, col("value"), value);
  return filter === null || !("error" in filter);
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
  const range = dateRangeSchema.safeParse(readParameterValue(parameter, value) ?? value);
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
