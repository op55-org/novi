import type { EngineCapabilities, TableSummary } from "@novi/core";

/**
 * Whether a question can be built here, without writing a query: the one
 * answer, for the pages that offer data to build on, and for the server
 * where it tells something only to someone who can build.
 */

/** What an engine takes, as its driver declares it; null for an engine this server does not have. */
export type BuildingEngine = Pick<EngineCapabilities, "structured"> | null | undefined;

/** Whether questions can be built on an engine's data at all: one with no SQL of its own takes none. */
export function takesBuiltQuestions(engine: BuildingEngine): boolean {
  return engine?.structured === true;
}

/**
 * Whether a person can build a question on a table: its engine takes one,
 * the data model shows the table, and they may query it. `table` is as they
 * are told it.
 */
export function canBuildOn(
  table: Pick<TableSummary, "visible" | "access">,
  engine: BuildingEngine,
): boolean {
  return takesBuiltQuestions(engine) && table.visible && table.access.level === "query";
}
