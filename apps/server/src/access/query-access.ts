import {
  type DataLevel,
  dataLevels,
  isNoviError,
  NoviError,
  type Parameter,
  type ParameterTarget,
  type ParameterType,
  type Query,
  type QueryColumn,
} from "@novi/core";
import {
  filterTargets,
  followsForeignKeys,
  outputColumns,
  parameterFits,
  withFilterTargets,
} from "@novi/query";
import type { Executor } from "../db/database.ts";
import { inspectAccess, lowestLevel } from "../pipeline/authorize.ts";
import { targetKey } from "../pipeline/parameters.ts";
import { authorizeOnly, type RunEnvironment } from "../pipeline/run.ts";
import { scopeFor } from "../pipeline/scope.ts";
import { graphColumns, resolveSources } from "../pipeline/sources.ts";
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
 * large) counts as `none`. A question in the trash that it reads is read as
 * it is: being in the trash is not a lack of access.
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
  services: { db: Executor },
  checker: AccessChecker,
  query: Query,
): Promise<QueryAccess> {
  // Administrators may see and change every question; their runs still go through the pipeline.
  if (checker.isAdmin)
    return { level: "query", native: true, readsNative: query.type === "native" };
  try {
    // What it reads that is in the trash is read as it is: access is decided on what the
    // question reads, and a run of it says what is wrong.
    const graph = await resolveSources(scopeFor(services, checker), query, {
      rootScope: "all",
      resolve: () => ({}),
      trash: "read",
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
  const graph = await authorizeOnly(environment(services, checker), {
    kind: "ad-hoc",
    origin: "composed",
    source: { type: "query", query },
    replaces: questionId,
  });
  const resolved = graph.root.resolved;
  return { resultColumns: resolved ? outputColumns(resolved) : null };
}

/** An environment for deciding, not running: nothing is executed in it. */
const environment = (services: Services, checker: AccessChecker): RunEnvironment => ({
  services,
  subject: checker.subject,
  scope: scopeFor(services, checker),
  signal: new AbortController().signal,
  now: services.clock.now().getTime(),
});

/** What a filter of each type takes, in the words of a refusal. */
const TAKES: Record<ParameterType, string> = {
  text: "text",
  number: "numbers",
  boolean: "true or false",
  date: "dates",
  "date-range": "ranges of dates",
};

/**
 * Refuses a dashboard filter's wire to a card that the saver may not make.
 * Wiring is part of a query: the card's question with a condition on the
 * wired column is authorized as a query the client composed (nothing is
 * executed), so it needs `query` on everything it reads, and a wire to a
 * SQL question's tag needs `native` on its source. The target must be one
 * the builder offers for the question as it is now (a column of that step,
 * of its joins, one foreign key away, or a custom column; or a tag the SQL
 * has), and fit the filter's type. Each refusal names the filter.
 */
export async function authorizeWire(
  services: Services,
  checker: AccessChecker,
  query: Query,
  parameter: Parameter,
  target: ParameterTarget,
): Promise<void> {
  const refuse = (message: string) =>
    new NoviError("invalid-request", message, { details: { parameterId: parameter.id } });
  const named = `The filter “${parameter.name}”`;
  if (target.type === "tag") {
    const tag =
      query.type === "native" ? query.tags.find((t) => t.name === target.name) : undefined;
    if (!tag)
      throw refuse(`${named} is wired to {{${target.name}}}, which the card's SQL does not have.`);
    if (tag.type !== parameter.type) {
      throw refuse(
        `${named} takes ${TAKES[parameter.type]}, and {{${tag.name}}} takes ${TAKES[tag.type]}.`,
      );
    }
    await authorizeWired(services, checker, query, parameter);
    return;
  }
  const stage = query.type === "structured" ? query.stages[target.stage] : undefined;
  if (query.type !== "structured" || !stage) {
    throw refuse(`${named} is wired to a column the card's question does not have.`);
  }
  const graph = await authorizeWired(
    services,
    checker,
    withFilterTargets(query, [target]),
    parameter,
  );
  // Every column of every data source the card reads, as its run resolves them.
  const provider = graph.metadata.provider(graphColumns(graph), "visible", undefined, (id) =>
    graph.sources.get(id),
  );
  const offered = filterTargets(query, provider, undefined, {
    functions: services.pipeline.functions,
  }).find((candidate) => targetKey({ type: "column", ...candidate }) === targetKey(target));
  if (!offered) throw refuse(`${named} is wired to a column the card's question does not have.`);
  if (!parameterFits(parameter.type, offered.baseType)) {
    throw refuse(`${named} takes ${TAKES[parameter.type]}, and cannot filter “${offered.label}”.`);
  }
}

/** Authorizes a wired query as composed; a refusal names the filter. */
async function authorizeWired(
  services: Services,
  checker: AccessChecker,
  query: Query,
  parameter: Parameter,
) {
  try {
    return await authorizeOnly(environment(services, checker), {
      kind: "ad-hoc",
      origin: "composed",
      source: { type: "query", query },
    });
  } catch (error) {
    if (!isNoviError(error)) throw error;
    const message =
      error.code === "forbidden"
        ? `You may not filter this card by “${parameter.name}”: that needs permission to query what its question reads${query.type === "native" ? ", and to write SQL on its data source" : ""}. Ask an administrator for it.`
        : `The filter “${parameter.name}” cannot be wired to this card. ${error.message}`;
    throw new NoviError(error.code, message, {
      details: { ...error.details, parameterId: parameter.id },
    });
  }
}

/** A filter can follow a key the question alone never reads. Resolve all such
 * paths together, under the same authority used to record a question's reads. */
export async function dependencyOrigins(
  db: Executor,
  checker: AccessChecker,
  query: Query,
  targets: ParameterTarget[],
) {
  if (query.type === "native" || (!targets.length && !followsForeignKeys(query))) return;
  try {
    const graph = await resolveSources(
      scopeFor({ db }, checker),
      withFilterTargets(query, targets),
      {
        rootScope: "all",
        resolve: () => ({}),
        trash: "read",
      },
    );
    return graph.metadata.provider(graphColumns(graph), "all", undefined, (id) =>
      graph.sources.get(id),
    );
  } catch (error) {
    // A broken saved question can still name a table or field directly.
    if (!isNoviError(error)) throw error;
  }
}
