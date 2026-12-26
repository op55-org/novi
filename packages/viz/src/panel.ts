import {
  type FormControl,
  type Json,
  TIME_UNITS,
  type TimeUnit,
  type TypeFamily,
  viewGroups,
} from "@novi/core";
import {
  family,
  isAdditive,
  isBinned,
  isDimension,
  isSummed,
  isTemporal,
  type VizColumn,
} from "./columns.ts";
import type { VizResources } from "./contracts.ts";
import { ownValue } from "./records.ts";
import { type ResultStats, statsOf } from "./stats.ts";
import { comparedBy, covering, holdsValues, onePerPlace } from "./suitability.ts";

/**
 * The settings panel vocabulary: sections of controls, as `core`'s forms
 * describe connection settings, with controls of the chart's own. A
 * control's `key` is the setting it edits; what it stores is exactly the
 * setting's value, so a panel saves only what a person changed.
 */

/**
 * When a control shows: while another setting has one of some values
 * (`in`), or while it has any value at all (`set`: a goal's label once
 * there is a goal).
 */
export type PanelVisibility =
  | NonNullable<FormControl["visibleWhen"]>
  | { key: string; set: true; in?: undefined };

/**
 * A panel over one result: what decides whether a control shows
 * (`shownWhen`) and which columns a picker offers (`offeredColumns`).
 */
export interface PanelState<C extends VizColumn = VizColumn> {
  panel: SettingsPanel;
  resources?: VizResources;
  /** A control may explain why its resource cannot be used here. */
  settingHelp?: Readonly<Record<string, string>> | undefined;
  /** The result's columns. */
  columns: readonly C[];
  /** The result's statistics (`resultStats`): what a picker offers may depend on its values. */
  stats: ResultStats;
  /** The settings as stored. */
  stored: Readonly<Record<string, Json>>;
  /** What a setting resolved to, by its key. */
  resolved: (key: string) => unknown;
}

/**
 * Whether a control shows: while its `visibleWhen` holds for the value its
 * key's setting resolved to, and, for a column picker, while it has a
 * choice to make over this result: more than one column it takes (a
 * column another picker holds counts, since choosing it moves that one),
 * one it can also be left without, one it does not hold, or a column
 * stored for it that it no longer holds. A picker that can only ever hold
 * the column it holds cannot act, and does not show.
 */
export function shownWhen<C extends VizColumn>(
  control: PanelControl,
  context: PanelState<C>,
): boolean {
  if (
    "requires" in control &&
    control.requires &&
    !context.resources?.[control.requires] &&
    !context.settingHelp?.[control.key]
  )
    return false;
  const when = "visibleWhen" in control ? control.visibleWhen : undefined;
  if (when !== undefined) {
    const value = context.resolved(when.key);
    const holds =
      "set" in when && when.set
        ? value !== undefined && value !== null && value !== ""
        : (when.in ?? []).some((allowed) => allowed === value);
    if (!holds) return false;
  }
  // One of several the chart reads: where it reads none, or has one to choose among, nothing is asked.
  if (control.kind === "member") {
    return (
      typeof context.resolved(control.key) === "string" && membersOf(control, context).length > 1
    );
  }
  if (control.kind !== "column") return true;
  const taken = fitting(control, context);
  const held = heldBy(context, control.key);
  return (
    taken.length > 1 ||
    (control.min === 0 && taken.length > 0) ||
    taken.some((column) => !held.includes(column.name)) ||
    storedColumns(context.stored[control.key]).some((name) => !held.includes(name))
  );
}

/**
 * A form's control as a panel takes it: shown by a `PanelVisibility`, and
 * for some, with help that depends on the answer, which the drawing gives
 * (`ChartDrawing.settingHelp`): the panel draws to read it.
 */
type PanelFormControl<C> = C extends unknown
  ? Omit<C, "visibleWhen"> & {
      visibleWhen?: PanelVisibility | undefined;
      requires?: keyof VizResources;
      helpFromDrawing?: boolean | undefined;
    }
  : never;

/** Which columns a column picker offers. */
export interface ColumnFilter {
  /** Dimensions (to group by), measures (to measure), or either. */
  role?: "dimension" | "measure" | undefined;
  /** Kinds of values it takes; any when left out. */
  families?: readonly TypeFamily[] | undefined;
  /** Semantic types it takes; any when left out. */
  semanticTypes?: readonly string[] | undefined;
  /** Semantic types it never takes: keys, which name rows rather than measure or group them. */
  exceptSemanticTypes?: readonly string[] | undefined;
  /**
   * Only numbers whose values add up (sums and counts, `isAdditive`): for
   * what a visualization adds, stacks, or takes shares of.
   */
  additive?: boolean | undefined;
  /**
   * Only what can be put in bins: measures, and groupings the query put
   * in bins already; not a grouping's single values (`isBinned`).
   */
  binnable?: boolean | undefined;
  /**
   * Never a number a summary has for each of its groups, which is no value
   * of the rows behind it: in a summary, its groupings alone.
   */
  exceptSummed?: boolean | undefined;
  /**
   * Times only where grouped by a unit (by day, by month), not single
   * times: a bar at each single time is too thin to see (`barsAlong`).
   */
  grouped?: boolean | undefined;
  /**
   * Times only where grouped by this unit or a finer one, single times
   * among them (`noCoarser`): a month's one time stands on no day.
   */
  coarsest?: TimeUnit | undefined;
  /**
   * Only columns a table's rows may be grouped by, in the page or in the
   * database (`viewGroups`): values shown as they are stored, a time only
   * where it is a period.
   */
  groupsRows?: boolean | undefined;
  /** Only columns with at least this many values in the result: a radar's spokes. */
  minValues?: number | undefined;
  /** Only columns of exactly this many values, rows with none apart: the two a chart compares. */
  values?: number | undefined;
  /**
   * Only over results of this many groupings: a chart that draws two
   * numbers of one grouping, or one number of two, asks for each only
   * where it reads it.
   */
  groupings?: number | undefined;
  /**
   * Only columns along which the result's rows each have a place of their
   * own (`"alone"`), or of their own within the values of another grouping
   * the chart splits them by (`"split"`): elsewhere they would be drawn
   * over each other (`covering`). `"pair"`: alone in a result of one
   * grouping, else a row for each of the two values of the other
   * (`comparedBy`).
   */
  rowsPlaced?: "alone" | "split" | "pair" | undefined;
  /**
   * The key of the picker whose column places this number, where the
   * chart sums the rows of one place: a number that does not add up is
   * offered only where each value of that column has one row of the
   * result (`onePerPlace`), and while this picker holds such a number,
   * that picker offers only columns of one row a value.
   */
  summedAt?: string | undefined;
}

/** Choosing columns of the result: one (stores a name) or several (stores a list of names). */
export interface ColumnControl {
  kind: "column";
  key: string;
  label: string;
  help?: string | undefined;
  accepts: ColumnFilter;
  /** How many may be chosen; with `max` 1 the setting is one name or null. */
  min: number;
  max: number;
  /**
   * Settings written for the column it chooses, which go with that column:
   * an axis' title, a number's label, and the settings per series where
   * the column's values are the series (a color, a name). Choosing another
   * column removes them; writing one while the column is chosen
   * automatically keeps that column chosen; and they are read only while
   * the column it stored is the one it draws, or while nothing is stored
   * for it (settings saved so belong to the column it chooses). A setting
   * that several pickers own (what a comparison goes from and to) belongs to
   * the columns of all of them that hold one.
   */
  owns?: readonly string[] | undefined;
  /**
   * Pickers, by key, that may not hold a column this one holds: a column
   * is on one of them at most. Declared on either picker of a pair, it
   * holds both ways (`apartKeys`), for the panel (`offeredColumns`) and
   * for `resolve` (`SettingsReader`) alike. A picker's automatic choice
   * avoids a column another holds or stores; where two stored one column,
   * the picker read first keeps it and the other is refused.
   */
  apartFrom?: readonly string[] | undefined;
  visibleWhen?: PanelVisibility | undefined;
  advanced?: boolean | undefined;
}

/**
 * One of the columns a picker holds, stored by its name: which of a
 * chart's measures a goal is for. It is asked only while the chart reads
 * it (its setting resolved to a column) and that picker holds more than
 * one (`shownWhen`), and offers them in the picker's order (`membersOf`)
 * under the names the chart shows them by. A stored name the picker no
 * longer holds is said and stays stored; the chart reads the first.
 */
export interface MemberControl {
  kind: "member";
  key: string;
  label: string;
  help?: string | undefined;
  /** The key of the picker whose columns it chooses among. */
  of: string;
  visibleWhen?: PanelVisibility | undefined;
  advanced?: boolean | undefined;
}

/** A color: a hex value, or null for the automatic one. */
export interface ColorControl {
  kind: "color";
  key: string;
  label: string;
  help?: string | undefined;
  /**
   * The color drawn while none is chosen, as a page paints it
   * (`paletteColor(slot, "auto")`), which the panel shows as the automatic
   * one; the palette's first without it.
   */
  automatic?: string | undefined;
  visibleWhen?: PanelVisibility | undefined;
  advanced?: boolean | undefined;
}

/**
 * How a column's values are written and colored: a Herceg field display
 * (format, missing text, mappings, thresholds). The editor offers what the
 * column's kind takes.
 */
export interface FormatControl {
  kind: "format";
  key: string;
  label: string;
  help?: string | undefined;
  visibleWhen?: PanelVisibility | undefined;
  advanced?: boolean | undefined;
}

/** A list of numbers with labels and colors: gauge bands, goal lines. */
export interface BandsControl {
  kind: "bands";
  key: string;
  label: string;
  help?: string | undefined;
  visibleWhen?: PanelVisibility | undefined;
  advanced?: boolean | undefined;
}

/**
 * Settings repeated for each series the chart draws (`ChartDrawing.series`
 * lists them), stored under `key` as an object by series key.
 */
export interface PerSeriesControl {
  kind: "per-series";
  key: string;
  label: string;
  controls: readonly PanelControl[];
}

/**
 * Settings repeated for each column of the result, stored under `key` as
 * an object by column name.
 */
export interface PerColumnControl {
  kind: "per-column";
  key: string;
  label: string;
  /** The columns it is offered for; every column when left out. */
  accepts?: ColumnFilter | undefined;
  controls: readonly PanelControl[];
}

/** One control of a settings panel. A chart has no connection settings. */
export type PanelControl =
  | PanelFormControl<Exclude<FormControl, { kind: "secret" | "listed" }>>
  | ColumnControl
  | MemberControl
  | ColorControl
  | FormatControl
  | BandsControl
  | PerSeriesControl
  | PerColumnControl;

export interface PanelSection {
  title: string;
  description?: string | undefined;
  controls: readonly PanelControl[];
}

/** A visualization's settings panel: its sections, in order. */
export interface SettingsPanel {
  sections: readonly PanelSection[];
}

/**
 * What a section of a panel is for, read from what it holds: the names
 * and colors of what is drawn (settings per series), the data mapping (a
 * section more of column pickers than of anything else), or the rest.
 */
export type SectionPurpose = "names" | "mapping" | "other";

/** What a section is for (`SectionPurpose`). */
export function sectionPurpose(section: PanelSection): SectionPurpose {
  if (section.controls.some((control) => control.kind === "per-series")) return "names";
  const pickers = section.controls.filter((control) => control.kind === "column").length;
  return pickers > section.controls.length - pickers ? "mapping" : "other";
}

/**
 * The order every visualization's panel shows its sections in, by what
 * people change most: the names and colors of what is drawn, then the
 * data mapping (which the panel keeps closed while the automatic mapping
 * stands), then the rest in the order the visualization declares them.
 */
export const SECTION_ORDER: readonly SectionPurpose[] = ["names", "mapping", "other"];

/** A panel's sections in the order it shows them (`SECTION_ORDER`). */
export function orderedSections(panel: SettingsPanel): PanelSection[] {
  return SECTION_ORDER.flatMap((purpose) =>
    panel.sections.filter((section) => sectionPurpose(section) === purpose),
  );
}

/** Whether a time's unit is `coarsest` or a finer one; single times, of no unit, are finer than any. */
export function noCoarser(unit: TimeUnit | undefined, coarsest: TimeUnit): boolean {
  return unit === undefined || TIME_UNITS.indexOf(unit) <= TIME_UNITS.indexOf(coarsest);
}

/** Whether a column fits a picker's filter. */
export function accepts(
  filter: ColumnFilter,
  column: {
    role: "dimension" | "measure";
    family: TypeFamily;
    semanticType?: string | undefined;
    /** Whether its values add up (`isAdditive`). */
    additive?: boolean | undefined;
    /** Whether the query put its values in bins (`isBinned`). */
    binned?: boolean | undefined;
    /** Whether it is a number a summary has for each of its groups (`isSummed`). */
    summed?: boolean | undefined;
    /** Whether its values are single times: times grouped by no unit. */
    single?: boolean | undefined;
    /** The unit its times are grouped by; none for single times. */
    unit?: TimeUnit | undefined;
    /** Whether a table's rows may be grouped by it (`viewGroups`). */
    groups?: boolean | undefined;
  },
): boolean {
  if (filter.role !== undefined && filter.role !== column.role) return false;
  if (filter.groupsRows === true && column.groups !== true) return false;
  if (filter.grouped === true && column.single === true) return false;
  if (filter.coarsest !== undefined && !noCoarser(column.unit, filter.coarsest)) return false;
  if (filter.binnable === true && column.role === "dimension" && column.binned !== true) {
    return false;
  }
  if (filter.exceptSummed === true && column.summed === true) return false;
  if (filter.additive === true && column.additive !== true) return false;
  if (filter.families !== undefined && !filter.families.includes(column.family)) return false;
  if (
    filter.semanticTypes !== undefined &&
    (column.semanticType === undefined || !filter.semanticTypes.includes(column.semanticType))
  ) {
    return false;
  }
  if (
    column.semanticType !== undefined &&
    filter.exceptSemanticTypes?.includes(column.semanticType) === true
  ) {
    return false;
  }
  return true;
}

/**
 * Whether a filter takes a column of a result with `columns`, by what the
 * column is: what its values are, and what pickers hold, are asked apart
 * (`offeredColumns`).
 */
export function acceptsColumn(
  filter: ColumnFilter,
  column: VizColumn,
  columns: readonly VizColumn[],
): boolean {
  return accepts(filter, {
    role: column.role,
    family: family(column),
    semanticType: column.semanticType,
    additive: isAdditive(column),
    binned: isBinned(column),
    summed: isSummed(column, columns),
    single: isTemporal(column) && column.unit === undefined,
    unit: column.unit,
    groups: viewGroups(column),
  });
}

/** The column pickers of a panel, in its order. */
export function columnPickers(panel: SettingsPanel): ColumnControl[] {
  return panel.sections.flatMap((section) =>
    section.controls.filter((control): control is ColumnControl => control.kind === "column"),
  );
}

/** The keys of the pickers that may not hold a column the picker `key` holds, both ways. */
export function apartKeys(panel: SettingsPanel, key: string): string[] {
  const keys = new Set<string>();
  for (const picker of columnPickers(panel)) {
    if (picker.key === key) for (const other of picker.apartFrom ?? []) keys.add(other);
    else if (picker.apartFrom?.includes(key) === true) keys.add(picker.key);
  }
  keys.delete(key);
  return [...keys];
}

/** The column names a picker's stored value holds: one name, a list of names, or none. */
export function storedColumns(value: Json | undefined): string[] {
  if (typeof value === "string") return [value];
  if (!Array.isArray(value)) return [];
  return value.filter((name): name is string => typeof name === "string");
}

/**
 * The columns a picker offers: those its filter takes of this result
 * (`accepts`, and what its values allow: `minValues`, `summedAt`), less
 * those a picker apart from it (`apartKeys`) stores. Choosing one of these
 * is never refused by `resolve`, and its chart draws it; a picker whose
 * column is only chosen automatically moves off a column chosen here.
 */
export function offeredColumns<C extends VizColumn>(
  control: ColumnControl,
  state: PanelState<C>,
): C[] {
  const taken = new Set(
    apartKeys(state.panel, control.key).flatMap((key) => storedColumns(state.stored[key])),
  );
  return fitting(control, state).filter((column) => !taken.has(column.name));
}

/**
 * The pickers apart from `control` (`apartKeys`) that hold a column it
 * takes, in the panel's order. Where a picker that must hold a column
 * holds none, because choosing one elsewhere moved its automatic choice
 * off, what to choose is another column for one of these.
 */
export function holdersOf<C extends VizColumn>(
  control: ColumnControl,
  state: PanelState<C>,
): ColumnControl[] {
  const fits = new Set(fitting(control, state).map((column) => column.name));
  const apart = new Set(apartKeys(state.panel, control.key));
  return columnPickers(state.panel).filter(
    (picker) => apart.has(picker.key) && heldBy(state, picker.key).some((name) => fits.has(name)),
  );
}

/** The columns of this result a picker's filter takes, whatever other pickers hold. */
function fitting<C extends VizColumn>(control: ColumnControl, state: PanelState<C>): C[] {
  const filter = control.accepts;
  const byName = new Map(state.columns.map((column) => [column.name, column]));
  const oneRowEach = (column: C | undefined) =>
    column === undefined || onePerPlace(state.stats, column);
  // While a number that does not add up is summed at this picker's places,
  // each of its columns must give one row a place.
  const summedHere = columnPickers(state.panel).some(
    (other) =>
      other.accepts.summedAt === control.key &&
      heldBy(state, other.key).some((name) => {
        const held = byName.get(name);
        return held !== undefined && !isAdditive(held);
      }),
  );
  const places = filter.summedAt === undefined ? [] : heldBy(state, filter.summedAt);
  const groupings = state.columns.filter(isDimension).length;
  return state.columns.filter(
    (column) =>
      acceptsColumn(filter, column, state.columns) &&
      (filter.minValues === undefined || valuesOf(state.stats, column) >= filter.minValues) &&
      (filter.values === undefined || holdsValues(state.stats, column, filter.values)) &&
      (filter.groupings === undefined || filter.groupings === groupings) &&
      (filter.rowsPlaced === undefined ||
        ownValue(state.stats.columns, column.name) === undefined ||
        (filter.rowsPlaced === "pair" && groupings > 1
          ? comparedBy(state.columns, state.stats, column) !== undefined
          : covering(state.columns, state.stats, column, filter.rowsPlaced === "split") ===
            undefined)) &&
      (filter.summedAt === undefined ||
        isAdditive(column) ||
        places.every((name) => oneRowEach(byName.get(name)))) &&
      (!summedHere || oneRowEach(column)),
  );
}

/**
 * How many values a column has in the result, the empty group one of
 * them; as many as any picker asks where the statistics know none.
 */
function valuesOf(stats: ResultStats, column: VizColumn): number {
  if (ownValue(stats.columns, column.name) === undefined) return Number.POSITIVE_INFINITY;
  const { distinct, distinctCapped, missing } = statsOf(stats, column.name);
  if (distinctCapped) return Number.POSITIVE_INFINITY;
  return distinct + (missing > 0 ? 1 : 0);
}

/** The columns a member control chooses among: what its picker holds, in that order. */
export function membersOf(control: MemberControl, state: PanelState): string[] {
  return heldBy(state, control.of);
}

/** The column names a setting resolved to, as a picker holds them. */
function heldBy(state: PanelState, key: string): string[] {
  const resolved = state.resolved(key);
  return storedColumns(
    typeof resolved === "string" || Array.isArray(resolved) ? (resolved as Json) : undefined,
  );
}
