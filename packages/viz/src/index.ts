/**
 * `@novi/viz`: the visualization registry and its definitions, which turn a
 * query result and settings into something Herceg draws.
 */

export { autoVisualization } from "./auto.ts";
// What a visualization's definition and implementation are written with.
export {
  axisTitle,
  baseOptions,
  categoryValues,
  isSmall,
  legendOption,
  requireColumn,
  valueAxisFormat,
} from "./charts/common.ts";
export {
  type BrushClick,
  type CellClick,
  type ChartClick,
  clickedValues,
  type DrawingContext,
  type ElementClick,
  type PivotCellClick,
  type TileClick,
  type VisualizationClick,
} from "./click.ts";
export { chosenColor, colorScale, isColor, seriesColors, seriesSlots } from "./colors.ts";
export {
  columnNamed,
  family,
  isAdditive,
  isBinned,
  isDimension,
  isLatitude,
  isLongitude,
  isMeasure,
  isNumber,
  isTemporal,
  type VizColumn,
} from "./columns.ts";
export type {
  BuildInput,
  ChartDrawing,
  Drawing,
  DrawingColors,
  DrawingElement,
  ElementClickReport,
  ElementDrawing,
  ElementInput,
  ElementRenderer,
  ElementView,
  GridDrawing,
  IconAttribute,
  IconElement,
  IconShape,
  MarkInfo,
  NumberTile,
  PivotDrawing,
  ProgressTile,
  Resolved,
  SeriesInfo,
  SettingIssue,
  SkeletonShape,
  StoredSettings,
  Suitability,
  TileDrawing,
  TrendTile,
  VisualizationDefinition,
  VisualizationGroup,
  VisualizationIcon,
  VisualizationImplementation,
  VizContext,
} from "./contracts.ts";
export { GROUPS, VISUALIZATION_GROUPS } from "./contracts.ts";
export { BUILTIN_IDS, builtinVisualizations, TABLE_VISUALIZATION } from "./definitions.ts";
export {
  chartToSVG,
  type Drawn,
  drawingToSVG,
  drawsAsImage,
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
export {
  axesSection,
  type CommonSettings,
  columnsSection,
  columnTitle,
  legendControl,
  readAxes,
  readCommon,
  SettingsReader,
  titleSection,
} from "./settings.ts";
export { type ColumnStats, DISTINCT_CAP, type ResultStats, resultStats } from "./stats.ts";
export {
  distinct,
  fit,
  misfit,
  NEEDS_GROUPING,
  NEEDS_NUMBER,
  type Shape,
  shapeOf,
  zeroOrMore,
} from "./suitability.ts";
export { type HercegTable, toHercegTable } from "./table.ts";
export {
  type Appearance,
  drawingColors,
  hercegTheme,
  PALETTE_SIZE,
  paletteColor,
  SERIES_PALETTE,
  staticTheme,
  themeFor,
} from "./theme.ts";
