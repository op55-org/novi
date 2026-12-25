import { type Json, type ResultSet, viewGroups } from "@novi/core";
import type { FieldRule } from "herceg/fields";
import {
  accepts,
  type ColumnControl,
  columnNamed,
  type Drawing,
  type Drawn,
  family,
  isBinned,
  type SettingsPanel,
  type StoredSettings,
  type VizColumn,
} from "../src/index.ts";
import { aggregatedField, fieldOf, fieldsOf, type Spec, specOf } from "./accounting.ts";
import { addsUp } from "./adds.ts";
import { isBranching } from "./branches.ts";
import { comparedOf } from "./compared.ts";
import { handed } from "./handed.ts";
import { columnOf } from "./placed.ts";

/**
 * Which column each part of a drawing reads, worked out by the suite from
 * the result and the settings stored alone, by the panel's own rules,
 * never by the visualization's account of what it drew:
 *
 * - a column picker a person set reads the column stored, where the result
 *   has it and the picker takes it (`accepts`, the panel's filter), the
 *   first `max` of a list;
 * - a picker left unset reads a column it offers, or none where it may be
 *   empty; which one is the visualization's automatic choice, held two
 *   ways: the choice it reports is one the picker offers, and saved as it
 *   is drawn (each picker storing its choice) it draws the same marks of
 *   the same columns.
 *
 * Every column of the result a drawing reads is one a part reads, and
 * every column a person chose is read, unless the drawing says why not
 * (an issue of that setting). A chart's marks are read as Herceg was
 * handed them (`handed.ts`); a grid's columns, a pivot's groupings and
 * measures, and a tile's cell and line as the drawing gives them to the
 * page's renderer.
 */

/** A column picker of a panel, and the columns it reads for a result under stored settings. */
export interface Role {
  key: string;
  label: string;
  control: ColumnControl;
  /** The columns a person chose for it that the result has and it takes; undefined where unset. */
  stored: string[] | undefined;
  /** The columns it offers, by the panel's filter. */
  offered: ReadonlySet<string>;
}

/** Whether a picker offers a column, by the panel's filter. */
export function offers(control: ColumnControl, column: VizColumn): boolean {
  return accepts(control.accepts, {
    role: column.role,
    family: family(column),
    semanticType: column.semanticType,
    additive: addsUp(column),
    binned: isBinned(column),
    unit: column.unit,
    groups: viewGroups(column),
  });
}

/** The column pickers of a panel. */
export function pickersOf(panel: SettingsPanel): ColumnControl[] {
  return panel.sections.flatMap((section) =>
    section.controls.filter((control): control is ColumnControl => control.kind === "column"),
  );
}

/** The roles of a panel's pickers for a result under stored settings. */
export function rolesOf(panel: SettingsPanel, result: ResultSet, stored: StoredSettings): Role[] {
  return pickersOf(panel).map((control) => {
    const offered = new Set(
      result.columns.filter((column) => offers(control, column)).map((column) => column.name),
    );
    const value = stored[control.key];
    const names =
      typeof value === "string"
        ? [value]
        : Array.isArray(value)
          ? value.filter((entry): entry is string => typeof entry === "string")
          : undefined;
    const usable = names?.filter((name) => offered.has(name)).slice(0, control.max);
    return {
      key: control.key,
      label: control.label,
      control,
      stored: usable === undefined || usable.length === 0 ? undefined : [...new Set(usable)],
      offered,
    };
  });
}

/** The spec keys whose values name the fields a mark reads, beside every `…Field`. */
const CHANNELS = [
  "x",
  "x1",
  "y",
  "y1",
  "series",
  "category",
  "value",
  "path",
  "source",
  "target",
  "size",
  "latitude",
  "longitude",
  "open",
  "high",
  "low",
  "close",
  "color",
  "weight",
  "label",
  "date",
];

/** The fields a mark's spec reads: every channel, its colors' field, and its `…Field` options. */
export function specFields(spec: Spec): string[] {
  const out = new Set<string>();
  for (const key of CHANNELS) for (const field of fieldsOf(spec, key)) out.add(field);
  for (const [key, value] of Object.entries(spec)) {
    if (key.endsWith("Field") && typeof value === "string") out.add(value);
  }
  const encode = spec.encode;
  if (encode !== null && typeof encode === "object" && "color" in encode) {
    const color = fieldOf(encode as Spec, "color");
    if (color !== undefined) out.add(color);
  }
  const added = aggregatedField(spec);
  if (added !== undefined) out.add(added);
  return [...out];
}

/**
 * The result's columns each part of a drawing reads, by the part's name:
 * a chart's data marks by id (as Herceg was handed them), a grid's
 * columns, a pivot's groupings and measures, a tile's cell and its line.
 */
export function columnsRead(drawing: Drawing, result: ResultSet): Map<string, string[]> {
  const names = new Set(result.columns.map((column) => column.name));
  const own = (fields: readonly string[]) => [...new Set(fields.filter((name) => names.has(name)))];
  const out = new Map<string, string[]>();
  switch (drawing.kind) {
    case "chart":
      for (const mark of drawing.options.marks) {
        const spec = specOf(mark);
        const id = typeof spec?.id === "string" ? spec.id : undefined;
        if (spec === undefined || id === undefined || drawing.marks[id] === undefined) continue;
        const table = handed(mark)?.table;
        // A field the mark's own table does not hold is no column it reads.
        const held = specFields(spec).filter((field) => {
          try {
            table?.kind(field);
            return table !== undefined;
          } catch {
            return false;
          }
        });
        // A hierarchy's points read the groupings it declares, by no channel
        // of theirs: the suite holds each to the rows that lie in it (`branches.ts`).
        const info = drawing.marks[id];
        const read = held.map((field) => (table ? columnOf(table, field, info) : field));
        out.set(id, own(isBranching(spec, info) ? [...read, ...info.dimensions] : read));
      }
      break;
    case "grid":
      out.set("the table", own(drawing.columns.map((column) => column.column)));
      break;
    case "pivot":
      out.set(
        "the pivot",
        own([drawing.rows, drawing.pivot, ...drawing.measures.map((measure) => measure.column)]),
      );
      break;
    case "tile": {
      const fields = drawing.source === null ? [] : [drawing.source.column];
      const tile = drawing.tile;
      if (tile.type === "trend" && tile.sparkline !== null) {
        for (const mark of tile.sparkline.marks) {
          const spec = specOf(mark);
          if (spec !== undefined && handed(mark) !== undefined) fields.push(...specFields(spec));
        }
      }
      out.set("the tile", own(fields));
      break;
    }
    case "element":
      break;
  }
  return out;
}

/**
 * The result's columns drawn by the marks a chart places by fields of its
 * own (a timeline's bars, on the lines of their lanes, as far as an end
 * not known is drawn), beside those their channels read: the ones those
 * fields are labelled as, which their tooltip tells, and those it names
 * them by, in its heading and its line. What a tooltip only lists under
 * them is no drawing of it.
 */
export function columnsTold(drawing: Drawing, result: ResultSet): string[] {
  if (drawing.kind !== "chart") return [];
  const names = new Set(result.columns.map((column) => column.name));
  const rules = (drawing.options.fields ?? []) as FieldRule[];
  const labelled = (name: string) =>
    rules.findLast((rule) => rule.match === name && rule.label !== undefined)?.label;
  const told = drawing.options.marks.flatMap((mark) => {
    const spec = specOf(mark);
    if (typeof spec?.id !== "string" || drawing.marks[spec.id] === undefined) return [];
    // Segments of two rows each are drawn of the number at both, by the grouping that tells them apart.
    const { table, members } = drawing.marks[spec.id] ?? {};
    const compared = table && members && comparedOf(spec, table, members, result);
    if (compared) return [compared.measure, compared.by, compared.name];
    const own = [...fieldsOf(spec, "x"), ...fieldsOf(spec, "y")].filter((name) => !names.has(name));
    if (own.length === 0) return [];
    const labels = new Set(own.map(labelled));
    labels.delete(undefined);
    return [
      ...tooltipFields(spec, ["heading", "content"]),
      ...tooltipFields(spec, ["fields"]).filter((name) => labels.has(labelled(name))),
    ];
  });
  return [...new Set(told.filter((name) => names.has(name)))];
}

/** The fields a mark's own tooltip names: in its heading and its line, then under them. */
export function tooltipFields(
  spec: Spec,
  parts: readonly ("heading" | "content" | "fields")[] = ["heading", "content", "fields"],
): string[] {
  const { tooltip } = spec;
  if (tooltip === null || typeof tooltip !== "object") return [];
  return parts.flatMap((part) => {
    const own = (tooltip as Spec)[part];
    if (!Array.isArray(own)) return [];
    return own.flatMap((entry: unknown) =>
      typeof entry === "string"
        ? part === "fields"
          ? [entry]
          : []
        : (fieldOf({ entry }, "entry") ?? []),
    );
  });
}

/** A column's name as a person reads it in a fault. */
function shown(result: ResultSet, name: string): string {
  return `“${columnNamed(result.columns, name)?.displayName ?? name}”`;
}

/**
 * The column lists a grid reflects: its columns' order (those shown and
 * hidden), its hidden ones, and its bars. A list a person chose for a
 * table is read where it is one of these.
 */
function gridLists(drawing: Extract<Drawing, { kind: "grid" }>): string[][] {
  return [
    drawing.columns.map((column) => column.column),
    drawing.columns.filter((column) => column.hidden).map((column) => column.column),
    drawing.columns.filter((column) => column.bar).map((column) => column.column),
  ];
}

/**
 * Faults of which columns a drawing reads, against what its settings chose
 * by the panel's rules: a column read that no part chose, a column chosen
 * and not read without the drawing saying why, an automatic choice the
 * picker does not offer, and a drawing that draws otherwise saved as it is
 * drawn (`again`: the drawing under `stored` with each picker's choice
 * stored too; undefined where it cannot be drawn so, which is a fault).
 */
export function roleFaults(
  panel: SettingsPanel,
  drawn: Drawn,
  result: ResultSet,
  stored: StoredSettings,
  again: (settings: StoredSettings) => Drawn | undefined,
): string[] {
  const { drawing } = drawn;
  if (drawing.kind === "element") return [];
  const faults: string[] = [];
  const roles = rolesOf(panel, result, stored);
  const read = columnsRead(drawing, result);
  const resolved = (drawn.settings ?? {}) as Record<string, unknown>;
  const setAside = new Set(drawn.changed.map((issue) => issue.key));
  // Each column read is one a part chose: as stored, or offered while unset.
  for (const [part, columns] of read) {
    for (const name of columns) {
      const chosen = roles.some((role) =>
        role.stored === undefined ? role.offered.has(name) : role.stored.includes(name),
      );
      if (!chosen) faults.push(`${part} reads ${shown(result, name)}, which no setting chose`);
    }
  }
  const all = new Set([...[...read.values()].flat(), ...columnsTold(drawing, result)]);
  // A tile of no rows shows no cell: it reads nothing a choice could be held to.
  const none = drawing.kind === "tile" && drawing.source === null && result.rowCount === 0;
  for (const role of roles) {
    if (role.stored !== undefined) {
      // Each column chosen is read, or the drawing says why not.
      if (setAside.has(role.key) || none) continue;
      const lists = drawing.kind === "grid" ? gridLists(drawing) : [];
      const reflected =
        drawing.kind === "grid"
          ? lists.some((list) => role.stored?.every((name, index) => list[index] === name)) ||
            lists.slice(1).some((list) => sameSet(list, role.stored ?? []))
          : role.stored.every((name) => all.has(name));
      if (!reflected) {
        const missing = role.stored.filter((name) => !all.has(name));
        faults.push(
          missing.length > 0
            ? `${role.label} chose ${missing.map((name) => shown(result, name)).join(", ")}, which nothing drawn reads`
            : `${role.label} chose ${role.stored.map((name) => shown(result, name)).join(", ")}, which the table does not show so`,
        );
      }
      continue;
    }
    // An automatic choice is one the picker offers.
    const choice = resolved[role.key];
    const names =
      typeof choice === "string"
        ? [choice]
        : Array.isArray(choice)
          ? choice.filter((entry): entry is string => typeof entry === "string")
          : [];
    for (const name of names) {
      if (!role.offered.has(name)) {
        faults.push(`${role.label} chooses ${shown(result, name)}, which it does not offer`);
      }
    }
  }
  // Saved as it is drawn, it draws the same: its automatic choices are what it reads.
  const pinned: Record<string, Json> = { ...stored };
  let unset = false;
  for (const role of roles) {
    const choice = resolved[role.key];
    if (role.stored !== undefined || choice === undefined || choice === null) continue;
    if (Array.isArray(choice) && choice.length === 0) continue;
    pinned[role.key] = choice as Json;
    unset = true;
  }
  if (unset) {
    const next = again(pinned);
    if (next === undefined) {
      faults.push("saved with the columns it chose, it is refused");
    } else {
      const before = JSON.stringify([...read]);
      const after = JSON.stringify([...columnsRead(next.drawing, result)]);
      if (before !== after) {
        faults.push(`saved with the columns it chose, it reads others: ${before} then ${after}`);
      }
    }
  }
  return faults;
}

function sameSet(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((name) => b.includes(name));
}
