import { type DataLevel, dataLevels, isNoviError, type Query, type QueryColumn } from "@novi/core";
import { outputColumns } from "@novi/query";
import { inspectAccess, lowestLevel } from "../pipeline/authorize.ts";
import { authorizeOnly } from "../pipeline/run.ts";
import { scopeFor } from "../pipeline/scope.ts";
import { resolveSources } from "../pipeline/sources.ts";
import type { Services } from "../services.ts";
import type { AccessChecker } from "./checker.ts";

/**
 * What a query lets a subject do with its data, for content: whether they
 * may see a saved question, and whether they may change its query. Both
 * are decided by the query pipeline's own resolution and authorization
 * (`pipeline/sources.ts`, `pipeline/authorize.ts`): the saved questions it
 * is built on are expanded as a graph and each decided once, and every
 * table the resolved query reads (through joins, foreign keys, and nested
 * questions alike) is judged with `core`'s rules. Saving a query is
 * authorized exactly as running one the client composed.
 *
 * Anything that cannot be decided (a table or question that is not found,
 * a question the subject may not see, a cycle, a chain too deep or too
 * large) counts as `none`.
 */
export interface QueryAccess {
  /** The lowest level the subject has on what the query reads (the whole source, for SQL). */
  level: DataLevel;
  /** For a query that reads SQL: whether they may write SQL on the source. */
  native: boolean;
  /** Whether the query is native, or is built on a native question. */
  readsNative: boolean;
}

const NONE: QueryAccess = { level: "none", native: false, readsNative: false };

/** The subject's access to what a saved query reads. */
export async function queryAccess(
  services: Pick<Services, "db">,
  checker: AccessChecker,
  query: Query,
): Promise<QueryAccess> {
  // Administrators may see and change every question; their runs still go through the pipeline.
  if (checker.isAdmin)
    return { level: "query", native: true, readsNative: query.type === "native" };
  try {
    const graph = await resolveSources(scopeFor(services, checker), query, {
      rootScope: "all",
      resolve: {},
    });
    const access = await inspectAccess(checker, graph);
    return {
      level: lowestLevel(access),
      native: access.source?.native ?? false,
      readsNative: access.readsNative,
    };
  } catch (error) {
    if (isNoviError(error)) return NONE;
    throw error;
  }
}

/** Whether a query may be seen and run as saved: `view` on what it reads (the whole source if native). */
export const canSeeData = (access: QueryAccess): boolean => dataLevels.allows(access.level, "view");

/** Whether a query may be built or changed: `query` on what it reads, and `native` for SQL. */
export function canChangeQuery(access: QueryAccess): boolean {
  return dataLevels.allows(access.level, "query") && (!access.readsNative || access.native);
}

/**
 * Refuses a query the subject may not save, as the pipeline would refuse a
 * run of it composed by the client: `query` on every table it reads, `native`
 * for SQL, and no reference that does not resolve (the error then lists the
 * diagnostics with their paths). For a structured query, returns the
 * columns it returns as `describe()` gives them, for the question to store.
 */
export async function authorizeQuery(
  services: Services,
  checker: AccessChecker,
  query: Query,
  /** The question being saved over, which the query may not read, directly or not. */
  questionId?: string,
): Promise<{ resultColumns: QueryColumn[] | null }> {
  const graph = await authorizeOnly(
    {
      services,
      subject: checker.subject,
      scope: scopeFor(services, checker),
      signal: new AbortController().signal,
      now: services.clock.now().getTime(),
    },
    { kind: "ad-hoc", origin: "composed", source: { type: "query", query }, replaces: questionId },
  );
  const resolved = graph.root.resolved;
  return { resultColumns: resolved ? outputColumns(resolved) : null };
}
