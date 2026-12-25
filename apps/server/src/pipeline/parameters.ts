import {
  type Json,
  type NativeQuery,
  NoviError,
  type Parameter,
  type ParameterTarget,
  type ParameterValues,
  type Query,
} from "@novi/core";
import {
  applyParameters,
  type Diagnostic,
  hasValue,
  type ParameterWiring,
  parameterFilter,
} from "@novi/query";

/**
 * Binding a run's values to its query: a dashboard's filters through a
 * card's wiring, or a SQL question's values by tag name. A refusal about one
 * filter or tag names it in `details` (`parameterId`, `tag`), so a card can
 * ask for a value or point at the broken filter.
 *
 * - A required filter (or tag) with no value and no default refuses the run
 *   (`missing`), after it is authorized.
 * - A filter with a value whose wire no longer fits the question (a tag it
 *   no longer has, a column of a query that is now SQL, a step or column it
 *   no longer has, a column of another type now) refuses the run: it never
 *   runs unfiltered. A wire whose
 *   filter has no value filters nothing, so it does not stop the card.
 */

/** A query with its values bound. */
export interface Bound {
  query: Query;
  /** Values for a native query's tags, by tag name. */
  tagValues: ParameterValues;
  /**
   * Where each dashboard filter's condition was added, as a diagnostic path
   * (`stages[0].filters[2]`), so a column that is gone is reported as its
   * filter's.
   */
  filters: ReadonlyMap<string, Parameter>;
  /**
   * The refusal for a value the run needs and lacks (a required filter or
   * tag), or null. A run throws it once authorized; deciding whether a
   * query may be saved needs no values.
   */
  missing: NoviError | null;
}

/** The value a wired filter applies: the one given, else its default. */
const appliedValue = (parameter: Parameter, values: ParameterValues) =>
  values[parameter.id] ?? parameter.default ?? null;

/** A refusal about one dashboard filter. */
function aboutFilter(
  code: "invalid-request" | "invalid-query",
  message: string,
  parameter: Parameter,
  diagnostics?: readonly Diagnostic[],
): NoviError {
  return new NoviError(code, message, {
    details: {
      parameterId: parameter.id,
      ...(diagnostics ? { diagnostics: diagnostics as unknown as Json } : {}),
    },
  });
}

/** The refusal of a run whose filter is wired to something its question no longer has. */
export const staleWire = (parameter: Parameter): NoviError =>
  aboutFilter(
    "invalid-query",
    `The filter “${parameter.name}” is wired to something this question no longer has. Edit the dashboard to wire it again.`,
    parameter,
  );

/** The refusal of a run whose filter is wired to a field that is there and is of another type than its value. */
export const mismatchedWire = (parameter: Parameter, why: string): NoviError =>
  aboutFilter(
    "invalid-query",
    `The filter “${parameter.name}” does not fit this question. ${why}`,
    parameter,
  );

/** A target as one string: the same for the same tag, or the same column at the same step. */
export function targetKey(target: ParameterTarget): string {
  if (target.type === "tag") return JSON.stringify(["tag", target.name]);
  const column = target.column;
  return JSON.stringify(
    column.type === "custom"
      ? ["custom", target.stage, column.name]
      : ["column", target.stage, column.name, column.join ?? null, column.via ?? null],
  );
}

/** Binds a run's values: through `wiring` when it has one, else as a SQL question's tag values. */
export function bindValues(
  query: Query,
  wiring: readonly ParameterWiring[] | undefined,
  values: ParameterValues,
): Bound {
  if (wiring) return bindWiring(query, wiring, values);
  const names = Object.keys(values);
  if (query.type === "structured") {
    if (names.length > 0) {
      throw new NoviError(
        "invalid-request",
        `This query takes no parameter values, but was sent ${names.map((name) => `"${name}"`).join(", ")}.`,
      );
    }
    return { query, tagValues: {}, filters: new Map(), missing: null };
  }
  const tags = new Set(query.tags.map((tag) => tag.name));
  const unknown = names.find((name) => !tags.has(name));
  if (unknown !== undefined) {
    throw new NoviError("invalid-request", `This query has no parameter named "${unknown}".`);
  }
  return { query, tagValues: values, filters: new Map(), missing: missingTag(query, values, []) };
}

function bindWiring(
  query: Query,
  wiring: readonly ParameterWiring[],
  values: ParameterValues,
): Bound {
  let missing: NoviError | null = null;
  for (const { parameter, target } of wiring) {
    if (!hasValue(appliedValue(parameter, values))) {
      if (parameter.required && missing === null) {
        missing = aboutFilter("invalid-request", `${parameter.name} needs a value.`, parameter);
      }
      continue;
    }
    const fits =
      target.type === "tag"
        ? query.type === "native" && query.tags.some((tag) => tag.name === target.name)
        : query.type === "structured";
    if (!fits) throw staleWire(parameter);
  }
  const applied = applyParameters(query, wiring, values);
  // A value the run lacks is the request's to supply, refused once the run is
  // authorized (`missing`, above); every other problem is the wiring's.
  const problems = applied.diagnostics.filter(
    (diagnostic) => diagnostic.code !== "parameter-required",
  );
  const first = problems[0];
  if (first) {
    const id = /^parameters\.(.+)$/.exec(first.path)?.[1];
    const parameter = wiring.find((wire) => wire.parameter.id === id)?.parameter;
    if (parameter) {
      throw aboutFilter("invalid-query", first.message, parameter, problems);
    }
    throw new NoviError("invalid-query", first.message, {
      details: { diagnostics: problems as unknown as Json },
    });
  }
  // `applyParameters` adds each filter's condition after the step's own, in the wiring's order.
  const filters = new Map<string, Parameter>();
  if (query.type === "structured") {
    const counts = query.stages.map((stage) => (stage.filters ?? []).length);
    for (const { parameter, target } of wiring) {
      if (target.type !== "column") continue;
      const count = counts[target.stage];
      if (count === undefined) continue;
      const filter = parameterFilter(parameter, target.column, appliedValue(parameter, values));
      if (filter === null || "error" in filter) continue;
      filters.set(`stages[${target.stage}].filters[${count}]`, parameter);
      counts[target.stage] = count + 1;
    }
  }
  if (applied.query.type === "native") {
    missing ??= missingTag(applied.query, applied.tagValues, wiring);
  }
  return { query: applied.query, tagValues: applied.tagValues, filters, missing };
}

/** The refusal for SQL whose required tag has no value, naming the tag and the filter that sets it. */
function missingTag(
  query: NativeQuery,
  tagValues: ParameterValues,
  wiring: readonly ParameterWiring[],
): NoviError | null {
  const tag = query.tags.find(
    (candidate) =>
      candidate.required === true &&
      !hasValue(tagValues[candidate.name]) &&
      !hasValue(candidate.default),
  );
  if (!tag) return null;
  return new NoviError("invalid-request", `${tag.displayName ?? tag.name} needs a value.`, {
    details: { tag: tag.name, ...wiredTo(tag.name, wiring) },
  });
}

/** The filter wired to a tag, as `details` name it. */
function wiredTo(tag: string, wiring: readonly ParameterWiring[]): { parameterId?: string } {
  const wire = wiring.find(({ target }) => target.type === "tag" && target.name === tag);
  return wire ? { parameterId: wire.parameter.id } : {};
}

/** The dashboard filter a diagnostic of the bound query is about, if it is about one. */
export function filterOf(bound: Bound, diagnostics: readonly Diagnostic[]): Parameter | null {
  for (const diagnostic of diagnostics) {
    for (const [path, parameter] of bound.filters) {
      const rest = diagnostic.path.slice(path.length);
      if (diagnostic.path.startsWith(path) && (rest === "" || /^[.[]/.test(rest))) return parameter;
    }
  }
  return null;
}

/**
 * A refusal from rendering SQL that is about one of its tags (`tags.<name>`),
 * with the tag, and the filter wired to it, named in `details`.
 */
export function namingTag(error: unknown, wiring: readonly ParameterWiring[] = []): unknown {
  if (!(error instanceof NoviError)) return error;
  const diagnostics = error.details?.diagnostics;
  const first = Array.isArray(diagnostics) ? diagnostics[0] : undefined;
  const path =
    typeof first === "object" && first !== null && !Array.isArray(first) ? first.path : undefined;
  const tag = typeof path === "string" ? /^tags\.(.+)$/.exec(path)?.[1] : undefined;
  if (tag === undefined) return error;
  return new NoviError(error.code, error.message, {
    details: { ...error.details, tag, ...wiredTo(tag, wiring) },
  });
}
