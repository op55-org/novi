import type {
  ColumnExpr,
  CustomExpr,
  Expr,
  Join,
  MetadataProvider,
  NamedExpr,
  OrderBy,
  OutputRef,
  Source,
  Stage,
  StructuredQuery,
} from "@novi/core";
import { type Diagnostic, parsePath } from "./diagnostics.ts";
import { exprText, humanize } from "./display.ts";
import { customNames, joinAlias, outputNames, suggestName, uniqueName } from "./names.ts";
import { type ResolveOptions, resolve } from "./resolve.ts";
import type { ResolvedQuery } from "./resolved.ts";

/**
 * Edits: each takes a query and returns a new one, with names assigned to
 * the parts it adds. When an edit breaks parts that worked before (a filter
 * in a later stage on a removed summary, a sort by a removed grouping), those
 * parts are dropped and listed, so the UI can say what went. Parts that were
 * broken before the edit are left for the person to fix.
 */

/** The clauses of a stage that hold lists of parts. */
export type Clause =
  | "joins"
  | "custom"
  | "filters"
  | "breakouts"
  | "aggregations"
  | "fields"
  | "orderBy";

/** One part of a query: the `index`th entry of a clause of a stage. */
export interface PartRef {
  stage: number;
  clause: Clause;
  index: number;
}

/** A part an edit removed because it no longer worked. */
export interface DroppedPart {
  stage: number;
  clause: Clause;
  /** What people called it: "Sum of Total", "Status is Paid". */
  displayName: string;
  /** Why it stopped working. */
  reason: string;
}

export interface EditResult {
  query: StructuredQuery;
  /** Parts removed because the edit broke them. */
  dropped: DroppedPart[];
  /** The name given to the part the edit added, for named parts. */
  name?: string | undefined;
}

/** What edits need to check their result. */
export interface EditContext extends ResolveOptions {
  metadata: MetadataProvider;
}

type PartValue = Join | NamedExpr | Expr | ColumnExpr | CustomExpr | OrderBy;

const cloneStage = (stage: Stage): Stage => ({ ...stage });

function withStage(
  query: StructuredQuery,
  index: number,
  change: (stage: Stage) => Stage,
): StructuredQuery {
  const stage = query.stages[index];
  if (!stage) throw new Error(`The query has no stage ${index}.`);
  const stages = query.stages.slice();
  stages[index] = change(cloneStage(stage));
  return { ...query, stages };
}

function list<T>(stage: Stage, clause: Clause): T[] {
  return ((stage[clause] as T[] | undefined) ?? []).slice();
}

function setList(stage: Stage, clause: Clause, values: unknown[]): Stage {
  const next: Record<string, unknown> = { ...stage };
  if (values.length === 0) delete next[clause];
  else next[clause] = values;
  return next as Stage;
}

/** The part at `ref`, or undefined. */
export function partAt(query: StructuredQuery, ref: PartRef): PartValue | undefined {
  const stage = query.stages[ref.stage];
  return stage ? (list<PartValue>(stage, ref.clause)[ref.index] ?? undefined) : undefined;
}

// ---------------------------------------------------------------------------
// Generic operations
// ---------------------------------------------------------------------------

/** Adds a part at the end of a clause, as given (names are the caller's). */
function insert(
  query: StructuredQuery,
  stage: number,
  clause: Clause,
  value: PartValue,
  context: EditContext,
  name?: string,
): EditResult {
  const next = withStage(query, stage, (s) => setList(s, clause, [...list(s, clause), value]));
  return { ...settle(query, next, context, new Set([value])), name };
}

/** Replaces the part at `ref`. Named parts keep their name, so later references stay bound. */
export function replacePart(
  query: StructuredQuery,
  ref: PartRef,
  value: Expr | Join | OrderBy | NamedExpr,
  context: EditContext,
): EditResult {
  const current = partAt(query, ref);
  if (current === undefined) return { query, dropped: [] };
  let replacement: PartValue = value;
  if (ref.clause === "breakouts" || ref.clause === "aggregations" || ref.clause === "custom") {
    const named = current as NamedExpr;
    replacement =
      "expr" in value && "name" in value
        ? { ...(value as NamedExpr), name: named.name }
        : { ...named, expr: value as Expr };
  } else if (ref.clause === "joins") {
    replacement = { ...(value as Join), alias: (current as Join).alias };
  }
  const next = withStage(query, ref.stage, (s) => {
    const values = list<PartValue>(s, ref.clause);
    values[ref.index] = replacement;
    return setList(s, ref.clause, values);
  });
  return { ...settle(query, next, context, new Set([replacement])), name: nameOf(replacement) };
}

/** Removes the part at `ref`, and whatever only worked because of it. */
export function removePart(query: StructuredQuery, ref: PartRef, context: EditContext): EditResult {
  if (partAt(query, ref) === undefined) return { query, dropped: [] };
  const next = withStage(query, ref.stage, (s) =>
    setList(
      s,
      ref.clause,
      list(s, ref.clause).filter((_, index) => index !== ref.index),
    ),
  );
  return settle(query, next, context, new Set());
}

/** Sets what people see for a named part or a join, without changing its name. */
export function setDisplayName(
  query: StructuredQuery,
  ref: PartRef,
  displayName: string | undefined,
): StructuredQuery {
  if (ref.clause !== "breakouts" && ref.clause !== "aggregations" && ref.clause !== "custom") {
    return query;
  }
  const current = partAt(query, ref) as NamedExpr | undefined;
  if (!current) return query;
  const next: NamedExpr = { name: current.name, expr: current.expr };
  if (displayName !== undefined && displayName.trim() !== "") next.displayName = displayName.trim();
  return withStage(query, ref.stage, (s) => {
    const values = list<NamedExpr>(s, ref.clause);
    values[ref.index] = next;
    return setList(s, ref.clause, values);
  });
}

const nameOf = (value: PartValue): string | undefined =>
  "alias" in value ? value.alias : "expr" in value && "name" in value ? value.name : undefined;

// ---------------------------------------------------------------------------
// Parts by kind
// ---------------------------------------------------------------------------

export const addFilter = (
  query: StructuredQuery,
  stage: number,
  filter: Expr,
  context: EditContext,
) => insert(query, stage, "filters", filter, context);

/** Adds a grouping, named after what it groups by (`created_at_month`). */
export function addBreakout(
  query: StructuredQuery,
  stage: number,
  expr: Expr,
  context: EditContext,
  displayName?: string,
): EditResult {
  const target = query.stages[stage];
  if (!target) return { query, dropped: [] };
  const name = uniqueName(suggestName(expr), outputNames(target));
  const part: NamedExpr = displayName ? { name, expr, displayName } : { name, expr };
  return insert(query, stage, "breakouts", part, context, name);
}

/** Adds a summary, named after what it computes (`sum_total`, `count_2`). */
export function addAggregation(
  query: StructuredQuery,
  stage: number,
  expr: Expr,
  context: EditContext,
  displayName?: string,
): EditResult {
  const target = query.stages[stage];
  if (!target) return { query, dropped: [] };
  const name = uniqueName(suggestName(expr), outputNames(target));
  const part: NamedExpr = displayName ? { name, expr, displayName } : { name, expr };
  return insert(query, stage, "aggregations", part, context, name);
}

/** Adds a custom column, named after its display name, distinct from what the stage reads. */
export function addCustomColumn(
  query: StructuredQuery,
  stage: number,
  expr: Expr,
  displayName: string,
  context: EditContext,
): EditResult {
  const target = query.stages[stage];
  if (!target) return { query, dropped: [] };
  const resolved = resolve(query, context.metadata, context);
  const reads = resolved.stages[stage];
  const taken = customNames(target, [
    ...(reads?.inputColumns.map((column) => column.outputName) ?? []),
    ...(reads?.joins.flatMap((join) => join.columns.map((column) => column.outputName)) ?? []),
  ]);
  const name = uniqueName(suggestName(expr, displayName), taken);
  return insert(query, stage, "custom", { name, expr, displayName }, context, name);
}

/** Adds an explicit join, with an alias made from the joined table's name. */
export function addJoin(
  query: StructuredQuery,
  stage: number,
  join: Omit<Join, "alias">,
  context: EditContext,
): EditResult {
  const target = query.stages[stage];
  if (!target) return { query, dropped: [] };
  const table =
    join.source.type === "table"
      ? context.metadata.table({ schema: join.source.schema, table: join.source.table })
      : undefined;
  const question =
    join.source.type === "question" ? context.metadata.question(join.source.questionId) : undefined;
  const alias = joinAlias(target, join.source, table?.name ?? question?.name);
  return insert(query, stage, "joins", { ...join, alias }, context, alias);
}

export const addOrderBy = (
  query: StructuredQuery,
  stage: number,
  by: OutputRef | Expr,
  direction: "asc" | "desc",
  context: EditContext,
) => insert(query, stage, "orderBy", { by, direction }, context);

/** Adds a column to an unaggregated stage's list; starting the list from the default columns. */
export function addField(
  query: StructuredQuery,
  stage: number,
  field: ColumnExpr | CustomExpr,
  context: EditContext,
): EditResult {
  const target = query.stages[stage];
  if (!target) return { query, dropped: [] };
  const current = target.fields ?? defaultFields(query, stage, context);
  return setFields(query, stage, [...current, field], context);
}

/** Sets the columns an unaggregated stage returns; `undefined` returns the defaults. */
export function setFields(
  query: StructuredQuery,
  stage: number,
  fields: (ColumnExpr | CustomExpr)[] | undefined,
  context: EditContext,
): EditResult {
  if (!query.stages[stage]) return { query, dropped: [] };
  const next = withStage(query, stage, (s) => {
    const copy: Stage = { ...s };
    if (fields === undefined) delete copy.fields;
    else copy.fields = fields;
    return copy;
  });
  return settle(query, next, context, new Set(fields ?? []));
}

/** The references of the columns a stage returns by default. */
function defaultFields(query: StructuredQuery, stage: number, context: EditContext): ColumnExpr[] {
  const resolved = resolve(query, context.metadata, context).stages[stage];
  return (
    resolved?.outputs.flatMap((output) =>
      output.expr.kind === "column" ? [output.expr.column.ref] : [],
    ) ?? []
  );
}

/** Sets a stage's row limit; `undefined` removes it. */
export function setLimit(
  query: StructuredQuery,
  stage: number,
  limit: number | undefined,
): StructuredQuery {
  if (!query.stages[stage]) return query;
  return withStage(query, stage, (s) => {
    const copy: Stage = { ...s };
    if (limit === undefined) delete copy.limit;
    else copy.limit = Math.max(1, Math.min(1_000_000, Math.floor(limit)));
    return copy;
  });
}

/** Reads another table or question; parts that no longer resolve are dropped. */
export function setSource(
  query: StructuredQuery,
  source: Source,
  context: EditContext,
): EditResult {
  return settle(query, { ...query, source }, context, new Set());
}

/** Adds an empty stage at the end, which reads the output of the one before. */
export function addStage(query: StructuredQuery): StructuredQuery {
  return { ...query, stages: [...query.stages, {}] };
}

/** Removes a stage (not the first); later stages then read the one before it. */
export function removeStage(
  query: StructuredQuery,
  index: number,
  context: EditContext,
): EditResult {
  if (index <= 0 || index >= query.stages.length) return { query, dropped: [] };
  const next = { ...query, stages: query.stages.filter((_, i) => i !== index) };
  return settle(query, next, context, new Set());
}

// ---------------------------------------------------------------------------
// Settling: dropping what an edit broke
// ---------------------------------------------------------------------------

const CLAUSES: readonly Clause[] = [
  "joins",
  "custom",
  "filters",
  "breakouts",
  "aggregations",
  "fields",
  "orderBy",
];

/** The parts an error diagnostic falls in. */
function brokenParts(
  query: StructuredQuery,
  diagnostics: readonly Diagnostic[],
): Map<PartValue, string> {
  const broken = new Map<PartValue, string>();
  for (const diagnostic of diagnostics) {
    if (diagnostic.severity !== "error") continue;
    const path = parsePath(diagnostic.path);
    if (path?.[0] !== "stages" || typeof path[1] !== "number") continue;
    const clause = path[2];
    const index = path[3];
    if (
      typeof clause !== "string" ||
      !CLAUSES.includes(clause as Clause) ||
      typeof index !== "number"
    )
      continue;
    const stage = query.stages[path[1]];
    const part = stage ? list<PartValue>(stage, clause as Clause)[index] : undefined;
    if (part !== undefined && !broken.has(part)) broken.set(part, diagnostic.message);
  }
  return broken;
}

/**
 * Drops the parts of `after` that the edit broke: ones with errors that did
 * not have errors in `before`, except those the edit itself made (`kept`),
 * which stay so their problem is shown. Dropping one part can break another
 * (a filter on a custom column that was dropped), so it repeats until stable.
 */
function settle(
  before: StructuredQuery,
  after: StructuredQuery,
  context: EditContext,
  kept: ReadonlySet<unknown>,
): EditResult {
  const resolvedBefore = resolve(before, context.metadata, context);
  const brokenBefore = brokenParts(before, resolvedBefore.diagnostics);
  // Parts are named as they read before the edit, when they existed then.
  const placesBefore = new Map<PartValue, { stage: number; index: number }>();
  before.stages.forEach((stage, stageIndex) => {
    for (const clause of CLAUSES) {
      list<PartValue>(stage, clause).forEach((part, index) => {
        placesBefore.set(part, { stage: stageIndex, index });
      });
    }
  });
  const dropped: DroppedPart[] = [];
  let query = after;
  for (let round = 0; round < 50; round++) {
    const resolved = resolve(query, context.metadata, context);
    const broken = brokenParts(query, resolved.diagnostics);
    const drop = new Map<PartValue, string>();
    for (const [part, reason] of broken) {
      if (!brokenBefore.has(part) && !kept.has(part)) drop.set(part, reason);
    }
    if (drop.size === 0) break;
    query = {
      ...query,
      stages: query.stages.map((stage, stageIndex) => {
        let next = stage;
        for (const clause of CLAUSES) {
          const values = list<PartValue>(stage, clause);
          const remaining = values.filter((part, index) => {
            const reason = drop.get(part);
            if (reason === undefined) return true;
            const place = placesBefore.get(part);
            dropped.push({
              stage: stageIndex,
              clause,
              displayName: place
                ? partText(resolvedBefore, place.stage, clause, place.index, part)
                : partText(resolved, stageIndex, clause, index, part),
              reason,
            });
            return false;
          });
          if (remaining.length !== values.length) next = setList(next, clause, remaining);
        }
        return next;
      }),
    };
  }
  return { query, dropped };
}

/** What people called a part, for the list of what an edit dropped. */
function partText(
  resolved: ResolvedQuery,
  stage: number,
  clause: Clause,
  index: number,
  part: PartValue,
): string {
  const resolvedStage = resolved.stages[stage];
  if (!resolvedStage) return clause;
  switch (clause) {
    case "joins":
      return resolvedStage.joins[index]?.columns[0]?.prefix ?? humanize((part as Join).alias);
    case "custom":
    case "breakouts":
    case "aggregations": {
      const named = resolvedStage[clause][index];
      return (
        named?.displayName ?? (named ? exprText(named.expr) : humanize((part as NamedExpr).name))
      );
    }
    case "filters": {
      const filter = resolvedStage.filters[index];
      return filter ? exprText(filter, { quote: false }) : "A filter";
    }
    case "orderBy": {
      const order = resolvedStage.orderBy.filter((o) => !o.implied)[index];
      return order ? `Sort by ${exprText(order.expr)}` : "A sort";
    }
    case "fields": {
      const field = part as ColumnExpr | CustomExpr;
      return humanize(field.name);
    }
  }
}
