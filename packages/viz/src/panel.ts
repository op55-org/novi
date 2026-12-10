import type { FormControl, TypeFamily } from "@novi/core";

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

/** A form's control as a panel takes it: shown by a `PanelVisibility`. */
type PanelFormControl<C> = C extends unknown
  ? Omit<C, "visibleWhen"> & { visibleWhen?: PanelVisibility | undefined }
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
   * for it (settings saved so belong to the column it chooses).
   */
  owns?: readonly string[] | undefined;
  visibleWhen?: PanelVisibility | undefined;
  advanced?: boolean | undefined;
}

/** A color: a hex value, or null for the automatic one. */
export interface ColorControl {
  kind: "color";
  key: string;
  label: string;
  help?: string | undefined;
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

/** One control of a settings panel. Secrets have no place in a chart. */
export type PanelControl =
  | PanelFormControl<Exclude<FormControl, { kind: "secret" }>>
  | ColumnControl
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

/** Whether a column fits a picker's filter. */
export function accepts(
  filter: ColumnFilter,
  column: {
    role: "dimension" | "measure";
    family: TypeFamily;
    semanticType?: string | undefined;
    /** Whether its values add up (`isAdditive`). */
    additive?: boolean | undefined;
  },
): boolean {
  if (filter.role !== undefined && filter.role !== column.role) return false;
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
