import type {
  Expr,
  FieldRef,
  JoinSource,
  MetadataProvider,
  ParameterTarget,
  Query,
  Source,
  Stage,
  StructuredQuery,
} from "@novi/core";
import { call, walkExpr } from "@novi/core";
import { sameExpr } from "./equal.ts";
import { filterTargets } from "./parameters.ts";
import { type ResolveOptions, resolve } from "./resolve.ts";
import { followedKeys } from "./scope.ts";

/** A table of the query's data source. */
export interface TableRef {
  schema: string | null;
  table: string;
}

/** A table of the query's data source, or of another where `datasourceId` names it. */
export interface SourceTableRef extends TableRef {
  datasourceId?: string | undefined;
}

/** What a query reads, so a caller can load its metadata (and authorize it). */
export interface RequiredMetadata {
  /** Tables of the query's data source. */
  tables: TableRef[];
  /** Saved questions read as sources or joined, of any data source. */
  questions: string[];
  /** Tables of other data sources its joins read, by data source, each data source once. */
  sources: { datasourceId: string; tables: TableRef[] }[];
}

/**
 * The tables and questions a query reads. Tables reached through foreign
 * keys (`via`) are known only from the metadata of the tables before them:
 * pass a provider holding what the first call returned to get those too.
 * Questions are listed, not opened: their own tables are what they read.
 */
export function requiredMetadata(query: Query, metadata?: MetadataProvider): RequiredMetadata {
  const tables = new Map<string, TableRef>();
  const questions = new Set<string>();
  const others = new Map<string, Map<string, TableRef>>();
  const key = (ref: TableRef) => `${ref.schema ?? ""}\u0000${ref.table}`;
  const addTable = (ref: TableRef) => tables.set(key(ref), ref);
  const addSource = (source: Source | JoinSource) => {
    if (source.type === "question") {
      questions.add(source.questionId);
      return;
    }
    const ref = { schema: source.schema, table: source.table };
    const other = "datasourceId" in source ? source.datasourceId : undefined;
    if (other === undefined) {
      addTable(ref);
      return;
    }
    const list = others.get(other) ?? new Map<string, TableRef>();
    list.set(key(ref), ref);
    others.set(other, list);
  };

  if (query.type === "native") {
    for (const tag of query.tags) {
      if (tag.field) addTable({ schema: tag.field.schema, table: tag.field.table });
    }
    return { tables: [...tables.values()], questions: [], sources: [] };
  }

  addSource(query.source);
  for (const stage of query.stages) for (const join of stage.joins ?? []) addSource(join.source);

  const first = query.stages[0];
  if (metadata && first && query.source.type === "table") {
    for (const path of viaPaths(first)) {
      let table = metadata.table({ schema: query.source.schema, table: query.source.table });
      for (const key of path) {
        const reference = table?.columns.find((column) => column.name === key)?.foreignKey;
        if (!reference) break;
        addTable({ schema: reference.schema, table: reference.table });
        table = metadata.table({ schema: reference.schema, table: reference.table });
      }
    }
  }
  return {
    tables: [...tables.values()],
    questions: [...questions],
    sources: [...others].map(([datasourceId, list]) => ({
      datasourceId,
      tables: [...list.values()],
    })),
  };
}

/**
 * The tables a question's editor reads that `known` does not cover yet:
 * those the question reads (`requiredMetadata`, `via` included), and those
 * one foreign key away that its scope offers (`followedKeys`, the scope's
 * own rule), with, for a column a saved question returns, the table its
 * values come from, which says whether it is a key. `known` is true of a
 * table held and of one known not to be there for the person.
 *
 * What is named depends on what `metadata` holds: a key is followed once
 * the table it is a column of is there. A caller reads what is named, adds
 * it to its metadata, and asks again until nothing is named. Each round
 * goes one key further, and the query model bounds how far: a `via` path
 * is at most four keys long, so a question takes at most five rounds, and
 * two where it follows none (its tables, then the tables one key away).
 * Saved questions it reads are not named here: `requiredMetadata` lists
 * them, and their columns must be in `metadata` for their keys to be.
 * A table a join reads of another data source is named with its
 * `datasourceId`; its keys are not followed, since only the question's
 * own source is (`via`).
 */
export function tablesToRead(
  query: Query,
  metadata: MetadataProvider,
  known: (table: SourceTableRef) => boolean,
  options?: ResolveOptions,
): SourceTableRef[] {
  const wanted = new Map<string, SourceTableRef>();
  const want = (table: SourceTableRef) => {
    if (!known(table)) {
      wanted.set(
        `${table.datasourceId ?? ""}\u0000${table.schema ?? ""}\u0000${table.table}`,
        table,
      );
    }
  };
  const required = requiredMetadata(query, metadata);
  for (const table of required.tables) want(table);
  for (const { datasourceId, tables } of required.sources) {
    for (const table of tables) want({ datasourceId, ...table });
  }
  if (query.type === "structured") {
    const first = resolve(query, metadata, options).stages[0];
    for (const key of first ? followedKeys(first, metadata) : []) {
      if (key.origin) want(key.origin);
      if (key.target) want({ schema: key.target.schema, table: key.target.table });
    }
  }
  return [...wanted.values()];
}

/**
 * Whether a query follows a foreign key anywhere (`via`, which only its
 * first stage may): the tables it reads then depend on the data source's
 * metadata, and on the columns of a question it is built on, not on the
 * query alone.
 */
export function followsForeignKeys(query: Query): boolean {
  const first = query.type === "structured" ? query.stages[0] : undefined;
  return first !== undefined && viaPaths(first).length > 0;
}

/** Every `via` path the first stage uses. */
function viaPaths(stage: Stage): string[][] {
  const paths: string[][] = [];
  visitStage(stage, (node) => {
    if (node.type === "column" && node.via) paths.push(node.via);
  });
  return paths;
}
function visitStage(stage: Stage, each: (node: Expr) => void) {
  const visit = (expr: Expr) => walkExpr(expr, each);
  for (const join of stage.joins ?? []) visit(join.on);
  for (const part of [
    ...(stage.custom ?? []),
    ...(stage.breakouts ?? []),
    ...(stage.aggregations ?? []),
  ]) {
    visit(part.expr);
  }
  for (const filter of stage.filters ?? []) visit(filter);
  for (const field of stage.fields ?? []) visit(field);
  for (const order of stage.orderBy ?? []) if (order.by.type !== "output") visit(order.by);
}

/** Read a wire as the filter it inserts, including the keys needed to reach its field. */
export function withFilterTargets(
  query: StructuredQuery,
  targets: readonly ParameterTarget[],
): StructuredQuery {
  const stages = query.stages.slice();
  for (const target of targets) {
    if (target.type !== "column") continue;
    const stage = stages[target.stage];
    if (stage)
      stages[target.stage] = {
        ...stage,
        filters: [...(stage.filters ?? []), call("not-null", [target.column])],
      };
  }
  return { ...query, stages };
}

/** A policy is an expression in the scope of its own table. */
export function usesColumns(expr: Expr, changed: ReadonlySet<string>): boolean {
  let used = false;
  walkExpr(expr, (node) => {
    if (
      node.type === "column" &&
      (changed.has(node.name) || node.via?.some((key) => changed.has(key)))
    )
      used = true;
  });
  return used;
}

function stageColumns(
  query: StructuredQuery,
  index: number,
  source: string,
  table: string,
  changed: ReadonlySet<string>,
  metadata?: MetadataProvider,
) {
  const stage = query.stages[index];
  const aliases = new Set<string | undefined>();
  if (
    index === 0 &&
    query.datasourceId === source &&
    query.source.type === "table" &&
    query.source.table === table
  )
    aliases.add(undefined);
  for (const join of stage?.joins ?? []) {
    if (
      join.source.type === "table" &&
      (join.source.datasourceId ?? query.datasourceId) === source &&
      join.source.table === table
    )
      aliases.add(join.alias);
  }
  const names = (node: Expr): boolean => {
    if (node.type !== "column") return false;
    if (!node.via?.length) return aliases.has(node.join) && changed.has(node.name);
    if (index !== 0 || query.datasourceId !== source) return false;
    let current: TableRef | undefined = query.source.type === "table" ? query.source : undefined;
    for (const [position, key] of node.via.entries()) {
      // A saved result can rename the key. Follow its physical origin,
      // only within this data source, just as the editor's scope does.
      let name = key;
      if (position === 0 && query.source.type === "question") {
        const field = metadata
          ?.question(query.source.questionId)
          ?.columns.find((c) => c.name === key)?.field;
        if (!field || field.datasourceId !== undefined) return false;
        current = field;
        name = field.column;
      }
      if (current?.table === table && changed.has(name)) return true;
      const ref: FieldRef | undefined = current
        ? (metadata?.table(current)?.columns.find((c) => c.name === name)?.foreignKey ?? undefined)
        : undefined;
      if (!ref) return false;
      if (ref.table === table && changed.has(ref.column)) return true;
      current = ref;
    }
    return current?.table === table && changed.has(node.name);
  };
  return { direct: aliases.size > 0, names };
}

/** Whether a question reading this table uses a changed field. All columns
 * and native SQL are conservative. Explicit projections only use their inputs. */
export function usesTableColumns(
  query: Query,
  source: string,
  table: string,
  changed: ReadonlySet<string>,
  metadata?: MetadataProvider,
): boolean {
  if (query.type === "native") return query.datasourceId === source;
  let direct = false;
  for (const [index, stage] of query.stages.entries()) {
    const columns = stageColumns(query, index, source, table, changed, metadata);
    if (columns.direct && !stage.fields && !stage.aggregations?.length && !stage.breakouts?.length)
      return true;
    direct ||= columns.direct;
    let used = false;
    visitStage(stage, (node) => {
      if (columns.names(node)) used = true;
    });
    if (used) return true;
  }
  // A caller with no metadata may know a table was reached through keys.
  return !direct && !metadata && followsForeignKeys(query);
}

/** A dashboard filter can use an input omitted by the question. Resolve
 * later stages and saved inputs by the same origins offered to the editor. */
export function targetUsesTableColumns(
  query: Query,
  target: ParameterTarget,
  source: string,
  table: string,
  changed: ReadonlySet<string>,
  metadata?: MetadataProvider,
): boolean {
  if (query.type === "native") {
    if (target.type !== "tag" || query.datasourceId !== source) return false;
    const field = query.tags.find(
      (tag) => tag.name === target.name && tag.kind === "field-filter",
    )?.field;
    return field?.table === table && changed.has(field.column);
  }
  if (target.type !== "column") return false;
  const stage = query.stages[target.stage];
  if (!stage) return false;
  const columns = stageColumns(query, target.stage, source, table, changed, metadata);
  const seen = new Set<string>();
  let offered: ReturnType<typeof filterTargets> | undefined;
  const uses = (node: Expr): boolean => {
    if (node.type === "column") {
      if (columns.names(node)) return true;
      if (!metadata) return false;
      offered ??= filterTargets(query, metadata);
      const field = offered.find(
        (t) => t.stage === target.stage && sameExpr(t.column, node),
      )?.field;
      return (
        !!field &&
        (field.datasourceId ?? query.datasourceId) === source &&
        field.table === table &&
        changed.has(field.column)
      );
    }
    if (node.type !== "custom" || seen.has(node.name)) return false;
    seen.add(node.name);
    const custom = stage.custom?.find((c) => c.name === node.name);
    let found = false;
    if (custom)
      walkExpr(custom.expr, (part) => {
        if (uses(part)) found = true;
      });
    return found;
  };
  return uses(target.column);
}
