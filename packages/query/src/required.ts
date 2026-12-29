import type {
  Expr,
  JoinSource,
  MetadataProvider,
  ParameterTarget,
  Query,
  Source,
  Stage,
  StructuredQuery,
} from "@novi/core";
import { call, walkExpr } from "@novi/core";
import type { FunctionRegistry } from "./functions/registry.ts";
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
  if (metadata && first) {
    for (const path of viaPaths(first)) {
      // A saved output may rename the field whose link the edit follows.
      // Discover its target before checking whether the key fits.
      const source = query.source;
      const origin =
        source.type === "question"
          ? metadata.question(source.questionId)?.columns.find((c) => c.name === path[0])?.field
          : undefined;
      if (source.type === "question" && (!origin || origin.datasourceId !== undefined)) continue;
      let table =
        source.type === "table" ? metadata.table(source) : origin && metadata.table(origin);
      for (const [index, key] of path.entries()) {
        const name = index === 0 && origin ? origin.column : key;
        const reference = table?.columns.find((column) => column.name === name)?.foreignKey;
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
 * A query reading other questions in place of those it names, by the ids
 * `questions` gives for them: everywhere `requiredMetadata` finds a
 * question (its source and its joins). One it has no id for stays.
 */
export function withQuestions(query: Query, questions: ReadonlyMap<string, string>): Query {
  if (query.type === "native") return query;
  const named = <S extends Source | JoinSource>(source: S): S => {
    const id = source.type === "question" ? questions.get(source.questionId) : undefined;
    return id === undefined ? source : { ...source, questionId: id };
  };
  return {
    ...query,
    source: named(query.source),
    stages: query.stages.map((stage) =>
      stage.joins === undefined
        ? stage
        : {
            ...stage,
            joins: stage.joins.map((join) => ({ ...join, source: named(join.source) })),
          },
    ),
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
    const { stages } = resolve(query, metadata, options);
    // A joined question can return a stored column. The editor needs the
    // source's type even when it has no foreign key to follow.
    for (const stage of stages)
      for (const join of stage.joins) {
        if (join.source.type !== "question" || join.source.datasource) continue;
        for (const { field } of join.columns) {
          if (field && field.datasourceId === undefined)
            want({ schema: field.schema, table: field.table });
        }
      }
    const first = stages[0];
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

/** Calls `each` with every expression a step holds, and every one within them. */
export function visitStage(stage: Stage, each: (node: Expr) => void): void {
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

/** Whether a query, or an expression, calls a function that can answer anew each time (`FunctionDef.unsteady`). */
export function isUnsteady(asked: StructuredQuery | Expr, functions: FunctionRegistry): boolean {
  let unsteady = false;
  const look = (node: Expr) => {
    if (node.type === "call" && functions.get(node.fn)?.unsteady) unsteady = true;
  };
  if (asked.type === "structured") for (const stage of asked.stages) visitStage(stage, look);
  else walkExpr(asked, look);
  return unsteady;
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
