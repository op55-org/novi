import {
  type DataLevel,
  dataLevels,
  type Expr,
  type Query,
  type Source,
  type Stage,
  walkExpr,
} from "@novi/core";
import { and, eq, isNull } from "drizzle-orm";
import { fields, questions, tables } from "../db/schema.ts";
import type { Services } from "../services.ts";
import { type AccessChecker, contentAllows } from "./checker.ts";

/**
 * What a query lets a subject do with its data: the lowest level they hold
 * on anything it reads, and whether they may write it if it is native.
 *
 * ┌──────────────────────────────────────────────────────────────────────┐
 * │ The query pipeline replaces this. Until it exists, this reads the    │
 * │ tables a structured query names (its source, its joins, the tables   │
 * │ its foreign-key paths reach) and the questions it is built on,       │
 * │ recursively. The pipeline will authorize the *resolved* query        │
 * │ instead, table by table, and collect each table's row policy. Every  │
 * │ caller goes through `queryAccess`, so that is the one call to change. │
 * └──────────────────────────────────────────────────────────────────────┘
 *
 * Anything it cannot decide (an unknown table, a question it may not see,
 * a cycle, a foreign key it cannot follow) counts as `none`.
 */
export interface QueryAccess {
  /** The lowest level the subject has on what the query reads. */
  level: DataLevel;
  /** For a native query (or one built on one): whether they may write native queries on the source. */
  native: boolean;
  /** Whether the query is native, or reads a native question. */
  readsNative: boolean;
}

/** How deep questions built on questions may go. */
const MAX_DEPTH = 8;

const NONE: QueryAccess = { level: "none", native: false, readsNative: false };

function lowest(a: QueryAccess, b: QueryAccess): QueryAccess {
  return {
    level: dataLevels.min(a.level, b.level),
    native: a.native && b.native,
    readsNative: a.readsNative || b.readsNative,
  };
}

/** Every expression of a stage, for finding foreign-key paths. */
function stageExpressions(stage: Stage): Expr[] {
  const out: Expr[] = [];
  for (const join of stage.joins ?? []) out.push(join.on);
  for (const part of stage.custom ?? []) out.push(part.expr);
  out.push(...(stage.filters ?? []));
  for (const part of stage.breakouts ?? []) out.push(part.expr);
  for (const part of stage.aggregations ?? []) out.push(part.expr);
  out.push(...(stage.fields ?? []));
  for (const order of stage.orderBy ?? []) if (order.by.type !== "output") out.push(order.by);
  return out;
}

/** The distinct foreign-key paths (`via`) a stage's expressions follow from its input. */
function foreignKeyPaths(stage: Stage): string[][] {
  const paths = new Map<string, string[]>();
  for (const expr of stageExpressions(stage)) {
    walkExpr(expr, (node) => {
      if (node.type === "column" && node.via) paths.set(JSON.stringify(node.via), node.via);
    });
  }
  return [...paths.values()];
}

export async function queryAccess(
  services: Pick<Services, "db">,
  checker: AccessChecker,
  query: Query,
  depth = 0,
  seen: ReadonlySet<string> = new Set(),
): Promise<QueryAccess> {
  if (checker.isAdmin)
    return { level: "query", native: true, readsNative: query.type === "native" };
  if (depth > MAX_DEPTH) return NONE;

  if (query.type === "native") {
    const source = await checker.sourceAccess(query.datasourceId);
    return { level: source.level, native: source.native, readsNative: true };
  }

  const datasourceId = query.datasourceId;
  const readSource = async (source: Source): Promise<QueryAccess> => {
    if (source.type === "table") {
      const access = await checker.namedTableAccess(datasourceId, source);
      return { level: access.level, native: true, readsNative: false };
    }
    if (seen.has(source.questionId)) return NONE;
    const [question] = await services.db
      .select({
        query: questions.query,
        collectionId: questions.collectionId,
        dashboardId: questions.dashboardId,
        archivedAt: questions.archivedAt,
      })
      .from(questions)
      .where(eq(questions.id, source.questionId));
    if (!question || question.query.datasourceId !== datasourceId) return NONE;
    if (!contentAllows(await checker.questionContentLevel(question), "view")) return NONE;
    const nested = await queryAccess(
      services,
      checker,
      question.query,
      depth + 1,
      new Set([...seen, source.questionId]),
    );
    // Building on a native question reads the whole source, but does not write SQL.
    return nested.readsNative ? { ...nested, native: true } : nested;
  };

  let access: QueryAccess = { level: "query", native: true, readsNative: false };
  access = lowest(access, await readSource(query.source));
  for (const stage of query.stages) {
    for (const join of stage.joins ?? []) access = lowest(access, await readSource(join.source));
  }

  const first = query.stages[0];
  if (first && query.source.type === "table") {
    for (const path of foreignKeyPaths(first)) {
      const reached = await followForeignKeys(services, datasourceId, query.source, path);
      if (reached === null) return NONE;
      for (const table of reached) {
        const tableAccess = await checker.namedTableAccess(datasourceId, table);
        access = lowest(access, { level: tableAccess.level, native: true, readsNative: false });
      }
    }
  }
  return access;
}

/**
 * The tables a foreign-key path reaches from `start`, in order, following
 * the keys sync and administrators recorded. Null when a step cannot be
 * followed.
 */
async function followForeignKeys(
  services: Pick<Services, "db">,
  datasourceId: string,
  start: { schema: string | null; table: string },
  path: readonly string[],
): Promise<{ schema: string | null; table: string }[] | null> {
  const reached: { schema: string | null; table: string }[] = [];
  let current = start;
  for (const column of path) {
    const [field] = await services.db
      .select({ foreignKey: fields.foreignKey })
      .from(fields)
      .innerJoin(tables, eq(tables.id, fields.tableId))
      .where(
        and(
          eq(tables.datasourceId, datasourceId),
          current.schema === null ? isNull(tables.schema) : eq(tables.schema, current.schema),
          eq(tables.name, current.table),
          eq(fields.name, column),
          eq(fields.active, true),
        ),
      );
    if (!field?.foreignKey) return null;
    current = { schema: field.foreignKey.schema, table: field.foreignKey.table };
    reached.push(current);
  }
  return reached;
}

/** Whether a query may be seen and run as saved: `view` on what it reads (the whole source if native). */
export const canSeeData = (access: QueryAccess): boolean => dataLevels.allows(access.level, "view");

/** Whether a query may be built or changed: `query` on what it reads, and `native` to write SQL. */
export function canChangeQuery(query: Query, access: QueryAccess): boolean {
  if (!dataLevels.allows(access.level, "query")) return false;
  return query.type !== "native" || access.native;
}
