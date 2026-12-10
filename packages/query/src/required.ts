import type { Expr, MetadataProvider, Query, Source, Stage } from "@novi/core";
import { walkExpr } from "@novi/core";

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
