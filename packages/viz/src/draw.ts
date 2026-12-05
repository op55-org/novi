import { NoviError, type ResultSet } from "@novi/core";
import { renderToSVG } from "herceg";
import type {
  Drawing,
  SettingIssue,
  StoredSettings,
  VisualizationImplementation,
  VizContext,
} from "./contracts.ts";
import { type ColumnSettings, fieldRulesWithIssues } from "./fields.ts";
import type { VisualizationRegistry } from "./registry.ts";
import { type ResultStats, resultStats } from "./stats.ts";
import { chartTable } from "./table.ts";
import { drawingColors } from "./theme.ts";
import { wordsOf } from "./words.ts";

/** What a question draws: its visualization's id ("auto" until someone picks one) and stored settings. */
export interface VisualizationChoice {
  type: string;
  settings: StoredSettings;
}

/** A drawing, with what it was drawn as and what of the stored settings was left out. */
export interface Drawn {
  /** The visualization drawn: the one chosen, or the automatic one. */
  type: string;
  /** The complete settings, for the panel to show. */
  settings: unknown;
  issues: SettingIssue[];
  stats: ResultStats;
  drawing: Drawing;
}

/**
 * A result drawn as a question's visualization: the one-call path for the
 * web app and exports. Chooses a visualization for "auto" (the registry's
 * `automatic`), resolves the
 * stored settings against the result, makes the field rules and the Herceg
 * table, and builds.
 */
export async function drawVisualization(
  registry: VisualizationRegistry,
  result: ResultSet,
  choice: VisualizationChoice,
  context: VizContext,
): Promise<Drawn> {
  const stats = resultStats(result);
  const type = choice.type === "auto" ? registry.automatic(result.columns, stats) : choice.type;
  if (type === undefined) {
    throw new NoviError("not-found", "There is no visualization to draw these results with.");
  }
  const implementation = await registry.load(type);
  return drawWith(implementation, type, result, choice.settings, context, stats);
}

/**
 * `drawVisualization` once the implementation is loaded: synchronous, so
 * a page that redraws as settings or its size change draws in the same
 * frame. `type` is the visualization's id (not "auto"); `stats` are
 * `resultStats(result)`, computed again when left out.
 */
export function drawWith(
  implementation: VisualizationImplementation,
  type: string,
  result: ResultSet,
  settings: StoredSettings,
  context: VizContext,
  stats: ResultStats = resultStats(result),
): Drawn {
  const resolved = implementation.resolve(result.columns, stats, settings);
  const columnSettings = columnSettingsOf(resolved.settings);
  const { rules, issues } = fieldRulesWithIssues(result.columns, columnSettings, {
    empty: wordsOf(context)("(empty)"),
  });
  const drawing = implementation.build({
    result,
    table: chartTable(result),
    fields: rules,
    stats,
    settings: resolved.settings,
    context,
  });
  return {
    type,
    settings: resolved.settings,
    issues: [
      ...resolved.issues,
      ...issues.map((issue) => ({ key: "columns", column: issue.column, message: issue.message })),
    ],
    stats,
    drawing,
  };
}

/** The per-column settings resolved settings carry, if any. */
function columnSettingsOf(settings: unknown): Record<string, ColumnSettings> | undefined {
  if (settings === null || typeof settings !== "object" || !("columns" in settings))
    return undefined;
  const columns = settings.columns;
  return columns !== null && typeof columns === "object"
    ? (columns as Record<string, ColumnSettings>)
    : undefined;
}

/**
 * A chart drawing as a standalone SVG document, for exports and scheduled
 * reports: Herceg's static rendering at a size. Only charts draw this way;
 * tables, pivots, and tiles are HTML.
 */
export function chartToSVG(drawing: Drawing, size: { width: number; height: number }): string {
  if (drawing.kind !== "chart") {
    throw new NoviError("unsupported", `A ${drawing.kind} is drawn as a page, not as an image.`);
  }
  return renderToSVG({ ...drawing.options, width: size.width, height: size.height });
}

/**
 * Whether a drawing can be drawn as an image without a page: charts can,
 * and self-drawn visualizations whose renderer writes SVG. Tables, pivots,
 * and tiles are HTML.
 */
export function drawsAsImage(drawing: Drawing): boolean {
  return (
    drawing.kind === "chart" || (drawing.kind === "element" && drawing.renderer.toSVG !== undefined)
  );
}

/**
 * A drawing as a standalone SVG document at the context's size and in its
 * (static) theme, for exports and scheduled reports. Refuses with
 * `unsupported` what cannot be drawn as an image (see `drawsAsImage`).
 */
export function drawingToSVG(
  drawn: Pick<Drawn, "drawing" | "settings">,
  result: ResultSet,
  context: VizContext,
): string {
  const { drawing } = drawn;
  const size = { width: context.width, height: context.height };
  if (drawing.kind === "chart") return chartToSVG(drawing, size);
  if (drawing.kind !== "element" || drawing.renderer.toSVG === undefined) {
    throw new NoviError("unsupported", `A ${drawing.kind} is drawn in a page, not as an image.`);
  }
  return drawing.renderer.toSVG({
    result,
    settings: drawn.settings,
    ...size,
    colors: drawingColors(context.theme),
    timeZone: result.timeZone,
    locale: context.locale,
  });
}
