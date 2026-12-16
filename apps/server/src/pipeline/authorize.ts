import { type DataLevel, dataLevels, NoviError, type SourceAccess } from "@novi/core";
import { LINK_UNAVAILABLE } from "@novi/query";
import type { AccessChecker } from "../access/checker.ts";
import { type LoadedTable, readKey } from "./metadata.ts";
import { graphTable, type SourceGraph } from "./sources.ts";

/**
 * Authorizing a resolved query: the subject's access to every table it
 * reads anywhere (its source, explicit joins, joins made by foreign keys,
 * and the tables of every question it is built on), and to the whole data
 * source when a native query is read anywhere.
 *
 * | Run | Every table read | A native query read anywhere |
 * | --- | --- | --- |
 * | As saved (a question, a dashboard card) | `view` | `view` on the whole source, with no row policy |
 * | Composed by the client | `query` | `query` and `native` on the whole source |
 *
 * Access comes from `core`'s `resolveTableAccess` and `resolveSourceAccess`
 * through the access checker; administrators pass, and their runs still go
 * through every other phase. A table that is not among the source's active
 * tables, or a reference that did not resolve to one, cannot be decided and
 * is refused. A question over several data sources is decided the same way
 * on every table of every source it reads, all at once, before anything
 * runs; a native question read anywhere needs its own source whole.
 */

/** What a graph reads, and the subject's access to it. */
export interface GraphAccess {
  /** Whether every table and question it names was found; when not, nothing else here is complete. */
  bound: boolean;
  /** Each table read anywhere, once, by `readKey`, with the subject's access. */
  tables: Map<string, LoadedTable>;
  /** A denied target must be refused before any diagnostic names it. */
  hiddenLink?: boolean;
  readsNative: boolean;
  /** The subject's access to the whole data source; null unless a native query of it is read. */
  source: SourceAccess | null;
  /** The same for each other data source a native query of which is read, by id. */
  otherSources: Map<string, SourceAccess>;
}

/** Collects what a graph reads and the subject's access to each part. It decides nothing. */
export async function inspectAccess(
  checker: AccessChecker,
  graph: SourceGraph,
): Promise<GraphAccess> {
  const tables = new Map<string, LoadedTable>();
  let bound = graph.root.reads.bound;
  let hiddenLink = false;
  const readsList = [graph.root.reads, ...[...graph.questions.values()].map((node) => node.reads)];
  for (const reads of readsList) {
    if (!reads.bound) bound = false;
    for (const ref of reads.tables) {
      const table = graphTable(graph, ref);
      if (!table) {
        bound = false;
        continue;
      }
      if (ref.link && table.access.level === "none") hiddenLink = true;
      tables.set(readKey(ref), table);
    }
  }
  // A native query reads its whole source: the root's, or a saved question's of any source.
  const nativeSources = new Set<string>();
  if (graph.root.query.type === "native") nativeSources.add(graph.datasourceId);
  for (const node of graph.questions.values()) {
    if (node.row.query.type === "native") nativeSources.add(node.row.query.datasourceId);
  }
  const source = nativeSources.has(graph.datasourceId)
    ? await checker.sourceAccess(graph.datasourceId)
    : null;
  const otherSources = new Map<string, SourceAccess>();
  for (const id of nativeSources) {
    if (id !== graph.datasourceId) otherSources.set(id, await checker.sourceAccess(id));
  }
  return { bound, tables, hiddenLink, readsNative: graph.readsNative, source, otherSources };
}

/** The lowest level the subject holds on what a graph reads; `none` when it cannot be decided. */
export function lowestLevel(access: GraphAccess): DataLevel {
  if (!access.bound) return "none";
  let level: DataLevel = "query";
  for (const table of access.tables.values()) level = dataLevels.min(level, table.access.level);
  for (const source of nativeAccess(access)) level = dataLevels.min(level, source.level);
  return level;
}

/**
 * Refuses unless the subject may run what the graph reads: `view` on all of
 * it for a run as saved, `query` (and `native` for SQL) for one the client
 * composed. A graph that is not bound is refused too.
 */
export function requireAccess(access: GraphAccess, origin: "saved" | "composed"): void {
  requireFound(access, origin);
  if (!access.bound) {
    throw new NoviError(
      "forbidden",
      "What this query reads could not be decided, so it was not run.",
    );
  }
}

/**
 * Refuses unless the subject may run every table and source that was found,
 * whether or not everything was: run before anything about what was not
 * found is said, since that can name tables and columns.
 */
export function requireFound(access: GraphAccess, origin: "saved" | "composed"): void {
  if (access.hiddenLink) throw new NoviError("forbidden", LINK_UNAVAILABLE);
  const need: DataLevel = origin === "saved" ? "view" : "query";
  for (const table of access.tables.values()) {
    if (dataLevels.allows(table.access.level, need)) continue;
    throw new NoviError(
      "forbidden",
      table.access.level === "view"
        ? "You may see saved questions on this data, but not build your own on it. Ask an administrator for query access."
        : "You do not have access to the data this reads. Ask an administrator for access.",
    );
  }
  for (const source of nativeAccess(access)) {
    if (origin === "saved" && !dataLevels.allows(source.level, "view")) {
      throw new NoviError(
        "forbidden",
        "This reads a question written in SQL, which needs access to the whole data source. Ask an administrator for access.",
      );
    }
    if (origin === "composed" && !(source.level === "query" && source.native)) {
      throw new NoviError(
        "forbidden",
        source.level === "query"
          ? "You may build questions on this data source, but not write SQL on it or build on questions written in SQL."
          : "SQL needs access to the whole data source, and permission to write SQL on it. Ask an administrator for access.",
      );
    }
  }
}

/** The subject's access to each data source a native query of which is read. */
function nativeAccess(access: GraphAccess): SourceAccess[] {
  return [...(access.source === null ? [] : [access.source]), ...access.otherSources.values()];
}
