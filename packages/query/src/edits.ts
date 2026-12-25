import type {
  ColumnExpr,
  ColumnInfo,
  CustomExpr,
  Expr,
  FieldOrigin,
  FieldRef,
  Join,
  JoinSource,
  MetadataProvider,
  NamedExpr,
  OrderBy,
  OutputRef,
  Source,
  Stage,
  StructuredQuery,
} from "@novi/core";
import {
  columnExprSchema,
  customExprSchema,
  exprSchema,
  joinSchema,
  namedExprSchema,
  orderBySchema,
  sourceSchema,
  structuredQuerySchema,
} from "@novi/core";
import { z } from "zod";
import { describedColumn, foreignKeyOf } from "./columns.ts";
import { type Diagnostic, parsePath } from "./diagnostics.ts";
import { exprText, humanize } from "./display.ts";
import { sameExpr } from "./equal.ts";
import { keyField, keyMatch } from "./keys.ts";
import { customNames, joinAlias, outputNames, suggestName, uniqueName } from "./names.ts";
import { type OpeningSettings, openingFilter } from "./opening.ts";
import { requiredMetadata } from "./required.ts";
import { type ResolveOptions, resolve } from "./resolve.ts";
import type { ResolvedQuery, ScopeColumn } from "./resolved.ts";
import { filterText } from "./sentence.ts";

/**
 * Edits: each takes a query and returns an `EditResult` with a new query and
 * the names it gave the parts it added. Edits are pure: the query given is
 * never changed.
 *
 * - **Refused edits.** An edit that cannot be made returns the query it was
 *   given, unchanged, with `refused` saying why in words for the person. An
 *   edit never throws for a query the schema accepts.
 * - **Indexes.** A stage index or a part index is in range when it is a whole
 *   number from 0 to one less than the length of its list. An edit given one
 *   out of range is refused ("That step is no longer in the question."); a
 *   function that reads (`partAt`, `scope`) gives nothing.
 * - **Dropped parts.** When an edit breaks parts that worked before (a filter
 *   in a later stage on a removed summary, a sort by a removed grouping),
 *   those parts are dropped and listed in `dropped`, so the UI can say what
 *   went and offer undo. Parts that were broken before the edit, and the
 *   part the edit made, are kept so their problem is shown.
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
  /** The edited query; the query given, unchanged, when the edit was refused. */
  query: StructuredQuery;
  /** Parts removed because the edit broke them. */
  dropped: DroppedPart[];
  /** The name given to the part the edit added or replaced: a join's alias, or a named part's name. */
  name?: string | undefined;
  /**
   * Why the edit was not made, in words for the person ("A question needs at
   * least one column."). Absent when it was made.
   */
  refused?: string | undefined;
  /**
   * Whether the query is now as a new question on its data opens, with
   * nothing in it of the person's (`setSource`). Whoever keeps the question
   * keeps this with it, and gives it back with the next edit
   * (`EditContext.asOpened`); after any other edit it is not so.
   */
  asOpened?: true | undefined;
}

/** What edits need to check their result. */
export interface EditContext extends ResolveOptions {
  metadata: MetadataProvider;
  /**
   * How a table opens (`setSource`, which starts a question that is as it
   * opened afresh on its new table). Absent, every table opens whole.
   */
  opening?: OpeningSettings | undefined;
  /**
   * Whether the question is as it opened on its data (`newQuery`), untouched
   * since: said by whoever keeps it, since a query does not tell. What a
   * person made may look the same (a period they removed, or a saved
   * question of a whole table) and is theirs.
   */
  asOpened?: boolean | undefined;
}

/** What a clause holds. */
type PartValue = Join | NamedExpr | Expr | ColumnExpr | CustomExpr | OrderBy;

const CLAUSES: readonly Clause[] = [
  "joins",
  "custom",
  "filters",
  "breakouts",
  "aggregations",
  "fields",
  "orderBy",
];

/** Each clause's own schema for one of its parts. */
const PART_SCHEMAS: Record<Clause, z.ZodType> = {
  joins: joinSchema,
  custom: namedExprSchema,
  filters: exprSchema,
  breakouts: namedExprSchema,
  aggregations: namedExprSchema,
  fields: z.union([columnExprSchema, customExprSchema]),
  orderBy: orderBySchema,
};

/** A part of each clause, in the words of a sentence ("cannot be used as a filter"). */
const PART_WORDS: Record<Clause, { one: string; many: string }> = {
  joins: { one: "a join", many: "joins" },
  custom: { one: "a custom column", many: "custom columns" },
  filters: { one: "a filter", many: "filters" },
  breakouts: { one: "a grouping", many: "groupings" },
  aggregations: { one: "a summary", many: "summaries" },
  fields: { one: "a column", many: "columns" },
  orderBy: { one: "a sort", many: "sorts" },
};

const NO_STAGE = "That step is no longer in the question.";
const NO_PART = "That part is no longer in the question.";
const NO_COLUMNS = "A question needs at least one column.";
const SUMMARIZED =
  "This step is summarized, so it returns its groupings and summaries. Remove them to choose columns.";

const refuse = (query: StructuredQuery, reason: string): EditResult => ({
  query,
  dropped: [],
  refused: reason,
});

/** Whether `index` is a position in a list of `length` items. */
const inRange = (index: number, length: number): boolean =>
  Number.isInteger(index) && index >= 0 && index < length;

/** The stage at `index`, when it is in range. */
function stageAt(query: StructuredQuery, index: number): Stage | undefined {
  return inRange(index, query.stages.length) ? query.stages[index] : undefined;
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

/** The query with stage `index` (which must exist) replaced by `change` of a copy of it. */
function withStage(
  query: StructuredQuery,
  index: number,
  change: (stage: Stage) => Stage,
): StructuredQuery {
  return {
    ...query,
    stages: query.stages.map((stage, i) => (i === index ? change({ ...stage }) : stage)),
  };
}

/** The part at `ref`; undefined when the stage or the index is out of range. */
export function partAt(query: StructuredQuery, ref: PartRef): PartValue | undefined {
  const stage = stageAt(query, ref.stage);
  if (!stage || !CLAUSES.includes(ref.clause)) return undefined;
  const values = list<PartValue>(stage, ref.clause);
  return inRange(ref.index, values.length) ? values[ref.index] : undefined;
}

/** Why `value` cannot be a part of `clause`, if it cannot. */
function misfit(clause: Clause, value: unknown): string | undefined {
  return PART_SCHEMAS[clause].safeParse(value).success
    ? undefined
    : `That cannot be used as ${PART_WORDS[clause].one}.`;
}

/**
 * The result, or a refusal when the edited query would not match the schema
 * (too many parts, a name too long). Every edit ends here, so a result always
 * parses.
 */
function checked(original: StructuredQuery, result: EditResult): EditResult {
  if (result.refused !== undefined || result.query === original) return result;
  const parsed = structuredQuerySchema.safeParse(result.query);
  if (parsed.success) return result;
  const issue = parsed.error.issues[0];
  const path = issue?.path ?? [];
  if (issue?.code === "too_big" && issue.origin === "array") {
    const clause = path[2];
    if (path.length === 1)
      return refuse(original, `A question can have at most ${issue.maximum} steps.`);
    if (path.length === 3 && typeof clause === "string" && clause in PART_WORDS) {
      return refuse(
        original,
        `A step can have at most ${issue.maximum} ${PART_WORDS[clause as Clause].many}.`,
      );
    }
  }
  if (path[path.length - 1] === "displayName") {
    return refuse(original, "A name can be at most 255 characters.");
  }
  return refuse(original, "That change would make the question invalid.");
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
  if (!stageAt(query, stage)) return refuse(query, NO_STAGE);
  const problem = misfit(clause, value);
  if (problem) return refuse(query, problem);
  const next = withStage(query, stage, (s) => setList(s, clause, [...list(s, clause), value]));
  return checked(query, { ...settle(query, next, context, new Set([value])), name });
}

/**
 * Replaces the part at `ref` with a value of the kind its clause holds: an
 * expression in `filters`; a `NamedExpr` in `custom`, `breakouts`, and
 * `aggregations`; a `Join` in `joins`; an `OrderBy` in `orderBy`; a column or
 * custom column reference in `fields`. Anything else is refused. Named parts
 * and joins keep their name or alias whatever the value says, so later
 * references stay bound; to change a part's expression only, pass
 * `{ ...current, expr }`.
 */
export function replacePart(
  query: StructuredQuery,
  ref: PartRef,
  value: Expr | Join | OrderBy | NamedExpr | ColumnExpr | CustomExpr,
  context: EditContext,
): EditResult {
  const current = partAt(query, ref);
  if (current === undefined) return refuse(query, NO_PART);
  let replacement: PartValue = value;
  if (isRecord(value)) {
    if (ref.clause === "breakouts" || ref.clause === "aggregations" || ref.clause === "custom") {
      replacement = { ...value, name: (current as NamedExpr).name } as NamedExpr;
    } else if (ref.clause === "joins") {
      replacement = { ...value, alias: (current as Join).alias } as Join;
    }
  }
  const problem = misfit(ref.clause, replacement);
  if (problem) return refuse(query, problem);
  const next = withStage(query, ref.stage, (s) => {
    const values = list<PartValue>(s, ref.clause);
    values[ref.index] = replacement;
    return setList(s, ref.clause, values);
  });
  return checked(query, {
    ...settle(query, next, context, new Set([replacement])),
    name: nameOf(replacement),
  });
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * Removes the part at `ref`, and whatever only worked because of it. Removing
 * the last listed column of a stage is refused: going back to the default
 * columns is `useDefaultFields`.
 */
export function removePart(query: StructuredQuery, ref: PartRef, context: EditContext): EditResult {
  if (partAt(query, ref) === undefined) return refuse(query, NO_PART);
  if (ref.clause === "fields" && (query.stages[ref.stage]?.fields?.length ?? 0) <= 1) {
    return refuse(query, NO_COLUMNS);
  }
  const next = withStage(query, ref.stage, (s) =>
    setList(
      s,
      ref.clause,
      list(s, ref.clause).filter((_, index) => index !== ref.index),
    ),
  );
  return checked(query, settle(query, next, context, new Set()));
}

/**
 * Sets what people see for a summary, grouping, or custom column, without
 * changing its name. An empty or missing display name goes back to the words
 * made from the expression.
 */
export function setDisplayName(
  query: StructuredQuery,
  ref: PartRef,
  displayName: string | undefined,
): EditResult {
  const current = partAt(query, ref);
  if (current === undefined) return refuse(query, NO_PART);
  if (ref.clause !== "breakouts" && ref.clause !== "aggregations" && ref.clause !== "custom") {
    return refuse(query, "Only summaries, groupings, and custom columns have names to change.");
  }
  const named = current as NamedExpr;
  const next: NamedExpr = { name: named.name, expr: named.expr };
  const trimmed = displayName?.trim() ?? "";
  if (trimmed !== "") next.displayName = trimmed;
  const edited = withStage(query, ref.stage, (s) => {
    const values = list<NamedExpr>(s, ref.clause);
    values[ref.index] = next;
    return setList(s, ref.clause, values);
  });
  return checked(query, { query: edited, dropped: [], name: named.name });
}

const nameOf = (value: PartValue): string | undefined =>
  "alias" in value ? value.alias : "expr" in value && "name" in value ? value.name : undefined;

// ---------------------------------------------------------------------------
// Parts by kind
// ---------------------------------------------------------------------------

/** Adds a filter to a stage. */
export function addFilter(
  query: StructuredQuery,
  stage: number,
  filter: Expr,
  context: EditContext,
): EditResult {
  return insert(query, stage, "filters", filter, context);
}

/** Adds a grouping, named after what it groups by (`created_at_month`). */
export function addBreakout(
  query: StructuredQuery,
  stage: number,
  expr: Expr,
  context: EditContext,
  displayName?: string,
): EditResult {
  const target = stageAt(query, stage);
  if (!target) return refuse(query, NO_STAGE);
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
  const target = stageAt(query, stage);
  if (!target) return refuse(query, NO_STAGE);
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
  const target = stageAt(query, stage);
  if (!target) return refuse(query, NO_STAGE);
  const reads = resolve(query, context.metadata, context).stages[stage];
  const taken = customNames(target, [
    ...(reads?.inputColumns.map((column) => column.outputName) ?? []),
    ...(reads?.joins.flatMap((join) => join.columns.map((column) => column.outputName)) ?? []),
  ]);
  const name = uniqueName(suggestName(expr, displayName), taken);
  return insert(query, stage, "custom", { name, expr, displayName }, context, name);
}

/** A join to add. Its alias is chosen by `addJoin`, which passes it to `on`. */
export interface NewJoin {
  /** A table of the query's data source, or of another (`datasourceId`), or a saved question. */
  source: JoinSource;
  strategy: Join["strategy"];
  /**
   * The condition, given the alias the join gets: joined columns are
   * `col(name, { join: alias })`. Without it, the condition `joinCondition`
   * suggests from foreign keys, and the edit is refused when there is none.
   */
  on?: ((alias: string) => Expr) | undefined;
}

/**
 * Adds an explicit join, with an alias made from the joined table's or
 * question's name. The result's `name` is that alias.
 */
export function addJoin(
  query: StructuredQuery,
  stage: number,
  join: NewJoin,
  context: EditContext,
): EditResult {
  const target = stageAt(query, stage);
  if (!target) return refuse(query, NO_STAGE);
  const on = join.on ?? joinCondition(query, stage, join.source, context);
  if (!on) {
    return refuse(
      query,
      "Novi found no single key that links these. Choose the columns whose values must match.",
    );
  }
  const alias = joinAlias(target, join.source, sourceName(join.source, context.metadata));
  let condition: Expr;
  try {
    condition = on(alias);
  } catch {
    return refuse(query, "The join condition could not be made.");
  }
  const part: Join = { alias, source: join.source, strategy: join.strategy, on: condition };
  return insert(query, stage, "joins", part, context, alias);
}

function sourceName(source: JoinSource, metadata: MetadataProvider): string | undefined {
  if (source.type === "table") {
    const ref = { schema: source.schema, table: source.table };
    const other = "datasourceId" in source ? source.datasourceId : undefined;
    return other === undefined
      ? metadata.table(ref)?.name
      : metadata.source?.(other)?.table(ref)?.name;
  }
  return metadata.question(source.questionId)?.name;
}

/**
 * The condition that links a stage's input to a table or question through a
 * foreign key, in either direction: a column of the input that refers to the
 * joined table, or a column of the joined table that refers to the input's.
 * Undefined when there is no such key, or more than one, so nothing is
 * guessed. Pass it as `on` to `addJoin`, which calls it with the alias.
 * A key leads within its own data source, so none links data of two.
 */
export function joinCondition(
  query: StructuredQuery,
  stage: number,
  source: JoinSource,
  context: EditContext,
): ((alias: string) => Expr) | undefined {
  const resolved = resolve(query, context.metadata, context).stages[stage];
  if (!resolved || !stageAt(query, stage)) return undefined;
  const metadata = context.keyTypes
    ? { ...context.metadata, keyTypes: context.keyTypes }
    : context.metadata;
  const joined = joinedColumns(source, metadata, query.datasourceId);
  const input = resolved.inputColumns.filter((column) => column.visibility !== "hidden");
  const pairs = new Map<string, { left: Expr; right: string }>();
  const add = (left: ScopeColumn, right: JoinedColumn) => {
    const field = keyField(left, metadata);
    if (field && right.info && keyMatch(field, right.info, metadata.keyTypes))
      pairs.set(JSON.stringify([left.ref, right.name]), { left: left.ref, right: right.name });
  };

  // A column of the input that refers to a column of the joined table.
  for (const column of input) {
    const key = foreignKeyOf(column, metadata);
    if (!key) continue;
    const match = joined.find((candidate) => sameField(candidate.field, key));
    if (match) add(column, match);
  }
  // A column of the joined table that refers to a column of the input.
  for (const candidate of joined) {
    if (!candidate.key) continue;
    const key = candidate.key;
    const match = input.find((column) => sameField(column.field, key));
    if (match) add(match, candidate);
  }
  if (pairs.size !== 1) return undefined;
  const [pair] = [...pairs.values()];
  if (!pair) return undefined;
  return (alias) => ({
    type: "call",
    fn: "=",
    args: [pair.left, { type: "column", name: pair.right, join: alias }],
  });
}

interface JoinedColumn {
  info: ColumnInfo | undefined;
  name: string;
  /** The field it is, when known. */
  field: FieldOrigin | undefined;
  /** The field it refers to, when it is a foreign key. */
  key: FieldRef | undefined;
}

function joinedColumns(
  source: JoinSource,
  metadata: MetadataProvider,
  own: string,
): JoinedColumn[] {
  // Another data source's data: its keys lead within it, so none links it to this query's.
  if (source.type === "table" && "datasourceId" in source && source.datasourceId !== undefined) {
    return [];
  }
  if (source.type === "question") {
    const of = metadata.question(source.questionId)?.datasourceId;
    if (of !== undefined && of !== own) return [];
  }
  if (source.type === "table") {
    const relation = metadata.table({ schema: source.schema, table: source.table });
    return (relation?.columns ?? [])
      .filter((info) => info.visibility !== "hidden")
      .map((info) => ({
        name: info.name,
        field: { schema: relation?.schema ?? null, table: relation?.name ?? "", column: info.name },
        info,
        key: info.foreignKey ?? undefined,
      }));
  }
  const question = metadata.question(source.questionId);
  return (question?.columns ?? []).map((column) => {
    const field = column.field;
    const info = keyField(
      describedColumn(
        column,
        0,
        { kind: "source" },
        { type: "column", name: column.name },
        column.name,
      ),
      metadata,
    );
    return {
      name: column.name,
      field,
      info,
      key: field && !field.via ? (info?.foreignKey ?? undefined) : undefined,
    };
  });
}

/**
 * Whether a column's field is the one a key refers to (read directly, not
 * through other keys), of the query's own data source as the key is.
 */
function sameField(field: FieldOrigin | undefined, key: FieldRef): boolean {
  return (
    field !== undefined &&
    field.via === undefined &&
    field.datasourceId === undefined &&
    field.schema === key.schema &&
    field.table === key.table &&
    field.column === key.column
  );
}

/** Adds a sort: by an output of a stage that groups, by any expression over the input otherwise. */
export function addOrderBy(
  query: StructuredQuery,
  stage: number,
  by: OutputRef | Expr,
  direction: "asc" | "desc",
  context: EditContext,
): EditResult {
  return insert(query, stage, "orderBy", { by, direction }, context);
}

// ---------------------------------------------------------------------------
// Columns of an unsummarized stage
// ---------------------------------------------------------------------------

/**
 * Adds a column to an unsummarized stage's list. A stage without a list
 * returns its default columns, so the list starts from those.
 */
export function addField(
  query: StructuredQuery,
  stage: number,
  field: ColumnExpr | CustomExpr,
  context: EditContext,
): EditResult {
  const target = stageAt(query, stage);
  if (!target) return refuse(query, NO_STAGE);
  if (summarized(target)) return refuse(query, SUMMARIZED);
  const problem = misfit("fields", field);
  if (problem) return refuse(query, problem);
  const current = target.fields ?? defaultFields(query, stage, context);
  return listFields(query, stage, [...current, field], context, new Set([field]));
}

/**
 * Removes a column from an unsummarized stage's list (from its default
 * columns when it has no list). Removing the last one is refused: a stage
 * returns at least one column.
 */
export function removeField(
  query: StructuredQuery,
  stage: number,
  field: ColumnExpr | CustomExpr,
  context: EditContext,
): EditResult {
  const target = stageAt(query, stage);
  if (!target) return refuse(query, NO_STAGE);
  if (summarized(target)) return refuse(query, SUMMARIZED);
  const current = target.fields ?? defaultFields(query, stage, context);
  const index = current.findIndex((candidate) => sameExpr(candidate, field));
  if (index < 0) return refuse(query, "That column is not among the step's columns.");
  if (current.length <= 1) return refuse(query, NO_COLUMNS);
  return listFields(
    query,
    stage,
    current.filter((_, i) => i !== index),
    context,
    new Set(),
  );
}

/** Sets the columns an unsummarized stage returns, in order. An empty list is refused. */
export function setFields(
  query: StructuredQuery,
  stage: number,
  fields: (ColumnExpr | CustomExpr)[],
  context: EditContext,
): EditResult {
  const target = stageAt(query, stage);
  if (!target) return refuse(query, NO_STAGE);
  if (summarized(target)) return refuse(query, SUMMARIZED);
  if (fields.length === 0) return refuse(query, NO_COLUMNS);
  for (const field of fields) {
    const problem = misfit("fields", field);
    if (problem) return refuse(query, problem);
  }
  return listFields(query, stage, fields, context, new Set(fields));
}

/** Goes back to a stage's default columns: every visible column of its input and joins. */
export function useDefaultFields(
  query: StructuredQuery,
  stage: number,
  context: EditContext,
): EditResult {
  const target = stageAt(query, stage);
  if (!target) return refuse(query, NO_STAGE);
  if (target.fields === undefined) return { query, dropped: [] };
  const next = withStage(query, stage, (s) => setList(s, "fields", []));
  return checked(query, settle(query, next, context, new Set()));
}

const summarized = (stage: Stage): boolean =>
  (stage.breakouts?.length ?? 0) > 0 || (stage.aggregations?.length ?? 0) > 0;

function listFields(
  query: StructuredQuery,
  stage: number,
  fields: (ColumnExpr | CustomExpr)[],
  context: EditContext,
  kept: ReadonlySet<unknown>,
): EditResult {
  const next = withStage(query, stage, (s) => ({ ...s, fields }));
  return checked(query, settle(query, next, context, kept));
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

// ---------------------------------------------------------------------------
// The limit, the source, and stages
// ---------------------------------------------------------------------------

/**
 * Sets a stage's row limit, rounded down to a whole number from 1 to
 * 1,000,000; `undefined` removes it.
 */
export function setLimit(
  query: StructuredQuery,
  stage: number,
  limit: number | undefined,
): EditResult {
  if (!stageAt(query, stage)) return refuse(query, NO_STAGE);
  if (limit !== undefined && !Number.isFinite(limit)) {
    return refuse(query, "A limit must be a number of rows.");
  }
  const edited = withStage(query, stage, (s) => {
    const copy: Stage = { ...s };
    if (limit === undefined) delete copy.limit;
    else copy.limit = Math.max(1, Math.min(1_000_000, Math.floor(limit)));
    return copy;
  });
  return checked(query, { query: edited, dropped: [] });
}

/**
 * Reads another table or question; parts that no longer resolve are
 * dropped. A question that is as it opened (`EditContext.asOpened`) opens
 * on the new data as a new question does (`newQuery`), and the period it
 * opened on goes with the table it was of. Any other keeps what it holds
 * and is given nothing.
 */
export function setSource(
  query: StructuredQuery,
  source: Source,
  context: EditContext,
): EditResult {
  if (!sourceSchema.safeParse(source).success) {
    return refuse(query, "That cannot be used as the data a question reads.");
  }
  if (context.asOpened === true) {
    const opened = checked(query, {
      query: newQuery(query.datasourceId, source, context),
      dropped: [],
    });
    return opened.refused === undefined ? { ...opened, asOpened: true } : opened;
  }
  return checked(query, settle(query, { ...query, source }, context, new Set()));
}

/**
 * A new question reading a table or a saved question of a data source: one
 * stage, which returns the source's rows. Given how tables open and the
 * table's metadata, a large table that has a main time column opens on its
 * recent rows (`openingFilter`); a question is never given a period.
 */
export function newQuery(
  datasourceId: string,
  source: Source,
  opens: Pick<EditContext, "opening"> & { metadata?: Pick<MetadataProvider, "table"> } = {},
): StructuredQuery {
  const table = source.type === "table" ? opens.metadata?.table(source) : undefined;
  const period = table && opens.opening ? openingFilter(table, opens.opening) : undefined;
  return {
    type: "structured",
    version: 1,
    datasourceId,
    source,
    stages: [period ? { filters: [period] } : {}],
  };
}

/** Adds an empty stage at the end, which reads the output of the one before. */
export function addStage(query: StructuredQuery): EditResult {
  return checked(query, { query: { ...query, stages: [...query.stages, {}] }, dropped: [] });
}

/**
 * Removes a stage other than the first; the stage after it then reads the
 * one before it. The first stage reads the data and cannot be removed.
 */
export function removeStage(
  query: StructuredQuery,
  index: number,
  context: EditContext,
): EditResult {
  if (!stageAt(query, index)) return refuse(query, NO_STAGE);
  if (index === 0) return refuse(query, "The first step reads the data and cannot be removed.");
  const next = { ...query, stages: query.stages.filter((_, i) => i !== index) };
  return checked(query, settle(query, next, context, new Set()));
}

// ---------------------------------------------------------------------------
// Settling: dropping what an edit broke
// ---------------------------------------------------------------------------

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
 * When every listed column of a stage is dropped, the stage returns its
 * default columns, and `dropped` lists the ones that went.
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
  const blocked = context.buildableOnly ? newlyBlocked(before, query, context.metadata) : undefined;
  if (blocked) return refuse(before, `You may not build questions on ${blocked}.`);
  const unsupported = context.supports
    ? newlyUnsupported(
        resolvedBefore.diagnostics,
        resolve(query, context.metadata, context).diagnostics,
      )
    : undefined;
  if (unsupported) return refuse(before, unsupported);
  return { query, dropped };
}

/**
 * Why `after` uses a function the data source cannot run more often than
 * `before` did (`supports` leaves it out); undefined when it does not. A
 * question that used one already can still be changed in other ways.
 */
function newlyUnsupported(
  before: readonly Diagnostic[],
  after: readonly Diagnostic[],
): string | undefined {
  const counts = new Map<string, number>();
  for (const diagnostic of before) {
    if (diagnostic.code !== "unsupported-function") continue;
    counts.set(diagnostic.message, (counts.get(diagnostic.message) ?? 0) + 1);
  }
  for (const diagnostic of after) {
    if (diagnostic.code !== "unsupported-function") continue;
    const left = counts.get(diagnostic.message) ?? 0;
    if (left === 0) return diagnostic.message;
    counts.set(diagnostic.message, left - 1);
  }
  return undefined;
}

/**
 * The name of a table `after` reads that `before` did not and that the
 * metadata says the person may not build on; undefined when there is none.
 * A query that read such a table already may still be changed: removing a
 * part, choosing other data, or anything else that brings no new one in.
 */
function newlyBlocked(
  before: StructuredQuery,
  after: StructuredQuery,
  metadata: MetadataProvider,
): string | undefined {
  const key = (ref: { schema: string | null; table: string }) =>
    `${ref.schema ?? ""}\u0000${ref.table}`;
  const was = requiredMetadata(before, metadata);
  const now = requiredMetadata(after, metadata);
  const read = new Set(was.tables.map(key));
  for (const ref of now.tables) {
    if (read.has(key(ref))) continue;
    const relation = metadata.table(ref);
    if (relation?.buildable === false) return relation.displayName;
  }
  // Another data source's tables, each by its data source.
  const readElsewhere = new Set(
    was.sources.flatMap(({ datasourceId, tables }) =>
      tables.map((ref) => `${datasourceId}\u0000${key(ref)}`),
    ),
  );
  for (const { datasourceId, tables } of now.sources) {
    for (const ref of tables) {
      if (readElsewhere.has(`${datasourceId}\u0000${key(ref)}`)) continue;
      const relation = metadata.source?.(datasourceId)?.table(ref);
      if (relation?.buildable === false) return relation.displayName;
    }
  }
  return undefined;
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
  if (!resolvedStage) return humanize(clause);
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
      return filter ? filterText(filter) : "A filter";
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

// ---------------------------------------------------------------------------
// Sorting by a column of the result
// ---------------------------------------------------------------------------

/** A sort as a result's table shows it: the result column's name and the direction. */
export interface ResultSort {
  column: string;
  direction: "asc" | "desc";
}

/**
 * The sorts of the last stage that are columns of the result, in order, as
 * a table's headers show them. Sorts by something the result does not
 * return are left out; the sort a grouped stage gets by default is not one.
 */
export function resultSort(
  query: StructuredQuery,
  metadata: MetadataProvider,
  options?: ResolveOptions,
): ResultSort[] {
  const resolved = resolve(query, metadata, options);
  const last = resolved.stages[resolved.stages.length - 1];
  if (!last) return [];
  const names = new Set(last.outputs.map((output) => output.name));
  const sorts: ResultSort[] = [];
  for (const order of last.orderBy) {
    if (order.implied) continue;
    const expr = order.expr;
    const name =
      expr.kind === "output" || expr.kind === "custom"
        ? expr.name
        : expr.kind === "column"
          ? expr.column.outputName
          : undefined;
    if (name !== undefined && names.has(name))
      sorts.push({ column: name, direction: order.direction });
  }
  return sorts;
}

/**
 * Sorts the question by columns of its result, as clicking a table's
 * header asks: the last stage's sorts become these, in order; none removes
 * them. A name the result does not have is refused.
 */
export function sortByColumns(
  query: StructuredQuery,
  sorts: readonly ResultSort[],
  context: EditContext,
): EditResult {
  const index = query.stages.length - 1;
  const resolved = resolve(query, context.metadata, context).stages[index];
  if (!resolved || !stageAt(query, index)) return refuse(query, NO_STAGE);
  const orders: OrderBy[] = [];
  for (const sort of sorts) {
    const output = resolved.outputs.find((candidate) => candidate.name === sort.column);
    const by: OutputRef | Expr | undefined = !output
      ? undefined
      : resolved.grouped
        ? { type: "output", name: output.name }
        : output.expr.kind === "column"
          ? output.expr.column.ref
          : output.expr.kind === "custom"
            ? { type: "custom", name: output.expr.name }
            : undefined;
    if (by === undefined) return refuse(query, "That column cannot be sorted by.");
    orders.push({ by, direction: sort.direction });
  }
  const next = withStage(query, index, (s) => setList(s, "orderBy", orders));
  return checked(query, settle(query, next, context, new Set(orders)));
}
