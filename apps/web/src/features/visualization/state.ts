import type { QueryColumn, ResultSet, Visualization } from "@novi/core";
import {
  type ResultStats,
  TABLE_VISUALIZATION,
  type VisualizationDefinition,
  type VisualizationRegistry,
} from "@novi/viz";
import { t } from "../../i18n/index.ts";
import type { VisualizationRun } from "./contracts.ts";
import { statsOf } from "./loading.ts";

/**
 * Which of the states of docs/design.md ("States") a visualization shows,
 * from the run the page gives it and the visualization chosen. Pure, so
 * every state is reached in tests without a server.
 */
export type VisualizationState =
  /** Nothing asked for yet: a skeleton in the shape of `type` (null when not known yet), not busy. */
  | { kind: "waiting"; type: string | null }
  /** Nothing to draw yet: a skeleton in the shape of `type` (null when not known yet). */
  | { kind: "loading"; type: string | null }
  | { kind: "error"; error: unknown }
  /** The run returned no rows. */
  | { kind: "empty"; result: ResultSet; busy: boolean }
  /** The visualization chosen cannot draw this result: why, and one that can. */
  | {
      kind: "misfit";
      type: string;
      name: string;
      reason: string;
      alternative: VisualizationDefinition | null;
      result: ResultSet;
      busy: boolean;
    }
  /** A result to draw as `type` (never "auto"); `busy` while a newer run is under way. */
  | { kind: "draw"; type: string; result: ResultSet; stats: ResultStats; busy: boolean };

/** What the state is chosen from. */
export interface StateInput {
  run: VisualizationRun;
  /** The stored type: a visualization's id, or "auto". */
  type: string;
  registry: VisualizationRegistry;
  /** Show the result as its table, whatever the chosen type. */
  showTable?: boolean | undefined;
}

/**
 * The visualization "auto" draws a result as: the registry's automatic
 * choice, the fitting visualization asking most strongly to draw it (the
 * table for a registry with none).
 */
export function automaticType(
  registry: VisualizationRegistry,
  result: Pick<ResultSet, "columns">,
  stats: ResultStats,
): string {
  return registry.automatic(result.columns, stats) ?? TABLE_VISUALIZATION;
}

/** The type a stored type draws as for a result: itself, or what "auto" chooses. */
export function drawnType(
  registry: VisualizationRegistry,
  type: string,
  result: ResultSet,
  stats: ResultStats = statsOf(result),
): string {
  return type === "auto" ? automaticType(registry, result, stats) : type;
}

/** The visualization "automatic" will most likely draw a question's columns as, before any rows arrive. */
export function likelyType(
  registry: VisualizationRegistry,
  columns: readonly QueryColumn[],
): string | null {
  if (columns.length === 0) return null;
  // Without something to group by, a summary is one row; with it, several.
  const grouped = columns.some((column) => column.role === "dimension");
  return (
    registry.automatic(columns, {
      rowCount: grouped ? 2 : 1,
      truncated: false,
      columns: {},
    }) ?? null
  );
}

/** The visualization a question is drawn as before its answer arrives: its own, or the likely automatic one. */
export function expectedType(
  registry: VisualizationRegistry,
  visualization: Pick<Visualization, "type">,
  columns: readonly QueryColumn[],
): string | null {
  if (visualization.type !== "auto") return visualization.type;
  return likelyType(registry, columns);
}

/**
 * The type a question draws as now, for what stands beside its drawing:
 * until there is an answer to choose for, the one its columns lead to
 * expect. Null while it is left to Novi and neither is known.
 */
export function typeNow(
  registry: VisualizationRegistry,
  visualization: Pick<Visualization, "type">,
  result: ResultSet | null,
  columns: readonly QueryColumn[] = [],
): string | null {
  if (result === null) return expectedType(registry, visualization, columns);
  return drawnType(registry, visualization.type, result);
}

/** The state to show. */
export function visualizationState({
  run,
  type,
  registry,
  showTable,
}: StateInput): VisualizationState {
  if (run.status === "failed") return { kind: "error", error: run.error };
  const result = run.result;
  if (result === undefined) {
    return {
      kind: run.status === "waiting" ? "waiting" : "loading",
      type: showTable ? TABLE_VISUALIZATION : type === "auto" ? null : type,
    };
  }
  const busy = run.status === "running";
  if (result.rowCount === 0) return { kind: "empty", result, busy };
  const stats = statsOf(result);
  const drawn = showTable ? TABLE_VISUALIZATION : drawnType(registry, type, result, stats);
  const definition = registry.get(drawn);
  const fit = definition?.suitability(result.columns, stats);
  if (definition === undefined || fit === undefined || !fit.fits) {
    return misfit(
      registry,
      result,
      stats,
      drawn,
      definition?.name ?? drawn,
      fit !== undefined && !fit.fits
        ? fit.reason
        : t("There is no visualization “{type}” in this version of Novi.", { type: drawn }),
      busy,
    );
  }
  return { kind: "draw", type: drawn, result, stats, busy };
}

/**
 * The misfit state for a type: its reason, and the best visualization that
 * fits instead (none only for a registry where nothing fits).
 */
export function misfit(
  registry: VisualizationRegistry,
  result: ResultSet,
  stats: ResultStats,
  type: string,
  name: string,
  reason: string,
  busy: boolean,
): VisualizationState {
  const alternative =
    registry
      .ranked(result.columns, stats)
      .find((entry) => entry.suitability.fits && entry.definition.id !== type)?.definition ?? null;
  return { kind: "misfit", type, name, reason, alternative, result, busy };
}
