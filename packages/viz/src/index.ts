/**
 * `@novi/viz`: the visualization registry and its definitions, which turn a
 * query result and settings into something Herceg draws.
 */

export { autoVisualization } from "./auto.ts";
export {
  type BrushClick,
  type CellClick,
  type ChartClick,
  clickedValues,
  type DrawingContext,
  type PivotCellClick,
  type TileClick,
  type VisualizationClick,
} from "./click.ts";
export { chosenColor, colorScale, isColor, seriesColors, seriesSlots } from "./colors.ts";
export {
  family,
  isAdditive,
  isBinned,
  isDimension,
  isLatitude,
  isLongitude,
  isMeasure,
  isTemporal,
  type VizColumn,
} from "./columns.ts";
export type {
  BuildInput,
  ChartDrawing,
  Drawing,
  GridDrawing,
  MarkInfo,
  NumberTile,
  PivotDrawing,
  ProgressTile,
  Resolved,
  SeriesInfo,
  SettingIssue,
  StoredSettings,
  Suitability,
  TileDrawing,
  TrendTile,
  VisualizationDefinition,
  VisualizationGroup,
  VisualizationImplementation,
  VizContext,
} from "./contracts.ts";
export { VISUALIZATION_GROUPS } from "./contracts.ts";
export { BUILTIN_IDS, type BuiltinId, builtinVisualizations } from "./definitions.ts";
export {
  chartToSVG,
  type Drawn,
  drawVisualization,
  drawWith,
  type VisualizationChoice,
} from "./draw.ts";
export {
  type ColumnSettings,
  type DisplayIssue,
  defaultDisplay,
  fieldKind,
  fieldRules,
  fieldRulesWithIssues,
  type ValueWriter,
  valueWriter,
} from "./fields.ts";
export {
  type GridCellAt,
  type GridColumnDescription,
  gridCellClick,
  gridModelOptions,
  pivotCellClick,
  pivotModelOptions,
} from "./grid.ts";
export type {
  BandsControl,
  ColorControl,
  ColumnControl,
  ColumnFilter,
  FormatControl,
  PanelControl,
  PanelSection,
  PerColumnControl,
  PerSeriesControl,
  SettingsPanel,
} from "./panel.ts";
export { accepts } from "./panel.ts";
export {
  createVisualizationRegistry,
  type RankedVisualization,
  type VisualizationRegistry,
} from "./registry.ts";
export type { SeriesSettings } from "./settings.ts";
export { type ColumnStats, DISTINCT_CAP, type ResultStats, resultStats } from "./stats.ts";
export { type HercegTable, toHercegTable } from "./table.ts";
export {
  type Appearance,
  hercegTheme,
  PALETTE_SIZE,
  paletteColor,
  SERIES_PALETTE,
  staticTheme,
  themeFor,
} from "./theme.ts";
