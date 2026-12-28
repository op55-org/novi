import { isNoviError } from "@novi/core";
import { outputColumns, type ResolvedQuery } from "@novi/query";
import type { AccessChecker } from "../access/checker.ts";
import type { QuestionRow } from "../content/items.ts";
import {
  awaitsRun,
  currentLayout,
  previousColumns,
  reservations,
  withReservations,
} from "../db/result-columns.ts";
import type { Services } from "../services.ts";
import { sourceOptions } from "./combine.ts";
import type { LostNames } from "./native-names.ts";
import { QueryScope } from "./scope.ts";
import { resolveSources } from "./sources.ts";

/**
 * Reads SQL awaiting its first run with the single names it had, which it
 * keeps for that run (`columnsAfterEdit`): it may still answer with them.
 * Not known yet is not lost.
 */
function waitingScope(services: Services, checker: AccessChecker): QueryScope {
  const scope = new QueryScope(services.db, checker);
  const read = scope.stored.bind(scope);
  scope.stored = async (id) => {
    const stored = await read(id);
    const columns = stored?.row.resultColumns;
    if (!stored || !columns || !awaitsRun(columns)) return stored;
    const resultColumns = withReservations(previousColumns(columns), reservations(columns));
    return { ...stored, row: { ...stored.row, resultColumns } };
  };
  return scope;
}

/** Outputs that are plain columns their query can no longer find, passed on by its later steps or not. */
function unfound(
  resolved: ResolvedQuery,
  under: ReadonlyMap<string, ReadonlySet<string>>,
): Set<string> {
  let names = new Set<string>();
  for (const { input, joins, outputs } of resolved.stages) {
    const before = names;
    names = new Set();
    for (const { name, expr } of outputs) {
      if (expr.kind === "invalid" && expr.expr.type === "column") names.add(name);
      if (expr.kind !== "column") continue;
      const { from } = expr.column;
      const relation =
        from.kind === "source"
          ? input
          : from.kind === "join"
            ? joins.find((join) => join.alias === from.alias)?.source
            : undefined;
      const lost =
        relation?.type === "stage"
          ? before
          : relation?.type === "question"
            ? under.get(relation.questionId)
            : undefined;
      if (lost?.has(expr.column.name)) names.add(name);
    }
  }
  return names;
}

/**
 * The names a builder's question gave when its columns were stored and does
 * not give now, because a question or table under it lost them. Its readers
 * were shown them as missing, and nothing wrote that down on the question:
 * a run of theirs adds the names it reads from it and gives up none
 * (`columnsSeen`, which says the one exception). So an edit asks here first
 * and reserves them (`columnsAfterEdit`), before the query that can still
 * tell is gone. It answers of any name, so of one noted after `row` was read
 * too. A question whose input is not there or not known as a whole has lost
 * no name of its own: a new query may give them all again.
 */
export async function lostNames(
  services: Services,
  checker: AccessChecker,
  row: QuestionRow,
): Promise<LostNames> {
  const none = () => false;
  if (row.query.type !== "structured" || !currentLayout(row.resultColumns).length) return none;
  try {
    const graph = await resolveSources(waitingScope(services, checker), row.query, {
      rootQuestionId: row.id,
      rootScope: "all",
      resolve: ({ engine }) => sourceOptions(services, services.engines.get(engine)?.dialect),
      trash: "read",
    });
    const { resolved, reads } = graph.root;
    const nodes = [...graph.questions];
    if (!resolved || !reads.bound) return none;
    if (nodes.some(([, node]) => !node.reads.bound || !node.columns.length)) return none;
    const under = new Map<string, ReadonlySet<string>>();
    for (const [id, node] of nodes) if (node.resolved) under.set(id, unfound(node.resolved, under));
    const missing = unfound(resolved, under);
    const given = new Set(outputColumns(resolved).map((column) => column.name));
    return (name) => missing.has(name) || !given.has(name);
  } catch (error) {
    if (isNoviError(error)) return none;
    throw error;
  }
}
