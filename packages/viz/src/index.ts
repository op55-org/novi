/**
 * `@novi/viz`: the visualization registry and its definitions, which turn a
 * query result and settings into something Herceg draws.
 */

export { asTable, type ToldAsTable } from "./as-table.ts";
export {
  FALLBACK,
  PREFERRED,
  preferring,
  type ResultKind,
  resultKind,
} from "./auto.ts";
// What a visualization's definition and implementation are written with.
export {
  axisTitle,
  baseOptions,
  categoryValues,
  isSmall,
  legendOption,
  MOVABLE_VIEW,
  requireColumn,
  valueAxisFormat,
  valueNames,
} from "./charts/common.ts";
export {
  type BrushClick,
  type CellClick,
  type ChartClick,
  clickedValues,
  type DrawingContext,
  type ElementClick,
  namedValues,
  type PivotCellClick,
  type RowClick,
  type TileClick,
  type VisualizationClick,
} from "./click.ts";
export {
  chosenColor,
  colorScale,
  emptyColor,
  isColor,
  pairColors,
  seriesColors,
  seriesSlots,
} from "./colors.ts";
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
  DrawingIssue,
  DrawingIssueReason,
  DrawnLine,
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
  Notice,
  NumberTile,
  PivotDrawing,
  ProgressTile,
  Resolved,
  SeriesInfo,
  SettingIssue,
  SettingIssueReason,
  SettingsUpgrade,
  SkeletonShape,
  StoredSettings,
  Suitability,
  TileDrawing,
  TrendTile,
  VisualizationDefinition,
  VisualizationExample,
  VisualizationGroup,
  VisualizationIcon,
  VisualizationImplementation,
  VizContext,
  VizResources,
} from "./contracts.ts";
export { GROUPS, VISUALIZATION_GROUPS } from "./contracts.ts";
export { BUILTIN_IDS, builtinVisualizations, TABLE_VISUALIZATION } from "./definitions.ts";
export {
  type ChosenVisualization,
  chartToSVG,
  type Drawn,
  drawingToSVG,
  drawsAsImage,
  drawVisualization,
  drawWith,
  loadChosen,
  type StaleSetting,
  staleSettings,
  type VisualizationChoice,
} from "./draw.ts";
export { shopExample } from "./examples.ts";
export {
  type ColumnSettings,
  type DisplayIssue,
  defaultDisplay,
  fieldKind,
  fieldRules,
  fieldRulesWithIssues,
  type RuleWords,
  type ValueWriter,
  valueWriter,
} from "./fields.ts";
export {
  columnWidth,
  type GridCellAt,
  type GridColumnDescription,
  gridCellClick,
  gridGroupClick,
  gridModelOptions,
  NUMBER_WIDTH_MOST,
  numberWidth,
  pivotCellClick,
  pivotModelOptions,
} from "./grid.ts";
export {
  ISSUE_MESSAGES,
  type IssueDetail,
  IssueList,
  keptRows,
  type Need,
  type Needed,
  rowsMeeting,
} from "./issues.ts";
export { measureNames } from "./names.ts";
export { linesText, noticesOf, noticeTexts } from "./notices.ts";
export { omissionNotices } from "./omissions.ts";
export { PAIR_LABEL, pairKey, pairName, pairOf, seriesPair } from "./pairs.ts";
export type {
  BandsControl,
  ColorControl,
  ColumnControl,
  ColumnFilter,
  FormatControl,
  MemberControl,
  PanelControl,
  PanelSection,
  PanelState,
  PanelVisibility,
  PerColumnControl,
  PerSeriesControl,
  SectionPurpose,
  SettingsPanel,
} from "./panel.ts";
export {
  accepts,
  acceptsColumn,
  apartKeys,
  columnPickers,
  holdersOf,
  membersOf,
  offeredColumns,
  orderedSections,
  SECTION_ORDER,
  sectionPurpose,
  shownWhen,
  storedColumns,
} from "./panel.ts";
export {
  checkPicture,
  drawPicture,
  drawsAsPicture,
  PICTURE_SCALE,
  PICTURE_SIZE,
  type Picture,
  type PictureOptions,
} from "./picture.ts";
export { ownValue, recordByName } from "./records.ts";
export {
  createVisualizationRegistry,
  type RankedVisualization,
  type VisualizationRegistry,
} from "./registry.ts";
export {
  pivotAggregates,
  ReadingRefused,
  type ReadingState,
  ReadingTooLarge,
  remoteCellClick,
  remoteFieldKind,
  remoteFieldRules,
  remoteGridModelOptions,
  remotePivotModelOptions,
  type TableSource,
  type TableSourceOptions,
  tableSchema,
  tableSource,
  viewOfQuery,
  type WindowAsk,
  type WindowReader,
} from "./remote.ts";
export {
  PivotHeadingMismatch,
  ReadingPivotModel,
  remotePivotClick,
} from "./remote-pivot.ts";
export { resolveSettings } from "./resolve.ts";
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
  seriesSection,
  titleSection,
} from "./settings.ts";
export { type ColumnStats, DISTINCT_CAP, type ResultStats, resultStats } from "./stats.ts";
export {
  type AxisChart,
  axisGrouping,
  covering,
  distinct,
  fit,
  isAdditiveMeasure,
  misfit,
  NEEDS_ADDITIVE,
  NEEDS_GROUPING,
  NEEDS_NUMBER,
  type Shape,
  shapeOf,
  zeroOrMore,
} from "./suitability.ts";
export {
  chartTable,
  EMPTY,
  type HercegTable,
  isEmptyKey,
  toHercegTable,
  visibleKey,
} from "./table.ts";
export {
  type Appearance,
  drawingColors,
  hercegTheme,
  PALETTE_SIZE,
  paletteColor,
  SERIES_PALETTE,
  STATIC_FONT,
  staticTheme,
  themeFor,
} from "./theme.ts";
export {
  isNewerThan,
  NEWER_SETTINGS,
  newerSettings,
  settingsVersionOf,
  storedVersionOf,
  upgradeSettings,
} from "./versions.ts";
export {
  english,
  type MessageValues,
  type Translate,
  VIZ_MESSAGES,
  wordsOf,
} from "./words.ts";
export { escapeText } from "./xml.ts";
