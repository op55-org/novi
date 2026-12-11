import type { Expr, MetadataProvider, Query, Source, Stage } from "@novi/core";
import { walkExpr } from "@novi/core";
import { type ResolveOptions, resolve } from "./resolve.ts";
import { followedKeys } from "./scope.ts";

/** A table of the query's data source. */
export interface TableRef {
  schema: string | null;
  table: string;
}

/** What a query reads, so a caller can load its metadata (and authorize it). */
export interface RequiredMetadata {
  tables: TableRef[];
  /** Saved questions read as sources or joined. */
  questions: string[];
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
  const addTable = (ref: TableRef) => tables.set(`${ref.schema ?? ""}\u0000${ref.table}`, ref);
  const addSource = (source: Source) => {
    if (source.type === "table") addTable({ schema: source.schema, table: source.table });
    else questions.add(source.questionId);
  };

  if (query.type === "native") {
    for (const tag of query.tags) {
      if (tag.field) addTable({ schema: tag.field.schema, table: tag.field.table });
    }
    return { tables: [...tables.values()], questions: [] };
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
  return { tables: [...tables.values()], questions: [...questions] };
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
 */
export function tablesToRead(
  query: Query,
  metadata: MetadataProvider,
  known: (table: TableRef) => boolean,
  options?: ResolveOptions,
): TableRef[] {
  const wanted = new Map<string, TableRef>();
  const want = (table: TableRef) => {
    if (!known(table)) wanted.set(`${table.schema ?? ""}\u0000${table.table}`, table);
  };
  for (const table of requiredMetadata(query, metadata).tables) want(table);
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
  const visit = (expr: Expr) =>
    walkExpr(expr, (node) => {
      if (node.type === "column" && node.via) paths.push(node.via);
    });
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
  return paths;
}
