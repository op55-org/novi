import type { Expr, JoinSource, MetadataProvider, Query, Source, Stage } from "@novi/core";
import { walkExpr } from "@novi/core";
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

/** Whether a question reading this table may use any changed field. A native
 * statement or a foreign-key path can depend on a column without naming it directly. */
export function usesTableColumns(
  query: Query,
  source: string,
  table: string,
  changed: ReadonlySet<string>,
): boolean {
  if (query.type === "native") return true;
  let direct = false;
  for (const [index, stage] of query.stages.entries()) {
    const aliases = new Set<string | undefined>();
    if (
      index === 0 &&
      query.datasourceId === source &&
      query.source.type === "table" &&
      query.source.table === table
    )
      aliases.add(undefined);
    for (const join of stage.joins ?? []) {
      if (
        join.source.type === "table" &&
        (join.source.datasourceId ?? query.datasourceId) === source &&
        join.source.table === table
      )
        aliases.add(join.alias);
    }
    if (!aliases.size) continue;
    direct = true;
    if (!stage.fields && !stage.aggregations?.length && !stage.breakouts?.length) return true;
    let used = false;
    visitStage(stage, (node) => {
      if (
        node.type === "column" &&
        ((aliases.has(node.join) && changed.has(node.name)) ||
          node.via?.some((name) => changed.has(name)))
      )
        used = true;
    });
    if (used) return true;
  }
  return !direct;
}
