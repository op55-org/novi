import type {
  BaseType,
  ColumnExpr,
  CustomExpr,
  FieldOrigin,
  FieldRef,
  MetadataProvider,
  OutputRef,
  QueryColumn,
  RelationInfo,
  StructuredQuery,
} from "@novi/core";
import { foreignKeyOf, tableColumn, underlyingColumn } from "./columns.ts";
import { columnLabel, foreignKeyLabel, humanize } from "./display.ts";
import { type JoinColumn, joinColumn, keyField, keyMatch } from "./keys.ts";
import { joinedName } from "./names.ts";
import { type ResolveOptions, resolve } from "./resolve.ts";
import type { ResolvedQuery, ResolvedStage, ScopeColumn } from "./resolved.ts";

/**
 * Scopes: the columns that may be used at a point of a query, grouped by
 * where they come from. The builder's column pickers read this; the
 * resolver applies the same rules, so the two cannot disagree.
 */

/**
 * A point in a stage. Custom columns see those before them; a join's
 * condition sees the joins up to and including it. The index of a custom
 * column or join may be one past the last, for a part being added.
 */
export type ScopePoint =
  | "filters"
  | "breakouts"
  | "aggregations"
  | "fields"
  | "orderBy"
  | { clause: "custom"; index: number }
  | { clause: "joins"; index: number };

/** A column offered at a point. */
export interface ScopeEntry {
  /** How an expression refers to it. */
  ref: ColumnExpr | CustomExpr | OutputRef;
  name: string;
  /** Its own display name ("Category"). */
  displayName: string;
  /** Its display name with where it comes from ("Product → Category"). */
  label: string;
  baseType: BaseType;
  /** A local foreign key that can suggest the other side of a join. */
  target?: FieldRef | undefined;
  /** The stored type for pairing columns of a join. */
  stored?: JoinColumn | "calculation" | undefined;
  semanticType: string | null;
  /** `details` columns are offered but left out of a table's default columns. */
  visibility: "visible" | "details";
  /**
   * The field its values come from, when they come from one unchanged,
   * truncated, or binned: a table's column, or a custom column that is one
   * ("Created at: Month"). A dashboard filter wires to columns by it.
   */
  field?: FieldOrigin | undefined;
}

export interface ScopeGroup {
  /** Where the columns come from. */
  kind: "input" | "join" | "via" | "custom" | "output";
  /** The group's heading: "Orders", "Products", "Product", "Custom columns", "Summaries". */
  displayName: string;
  /** For `join` groups, the join's alias; for `via` groups, the foreign key followed. */
  join?: string | undefined;
  via?: string[] | undefined;
  columns: ScopeEntry[];
}

/**
 * The columns that may be used at `point` of stage `stage`, grouped by where
 * they come from. Nothing when the stage or the point's index is out of range.
 */
export function scope(
  query: StructuredQuery,
  stage: number,
  point: ScopePoint,
  metadata: MetadataProvider,
  options?: ResolveOptions,
): ScopeGroup[] {
  return scopeOf(resolve(query, metadata, options), stage, point, metadata, options);
}

/**
 * `scope` for a query already resolved. With `buildableOnly`, the columns
 * of a table the person may not build on are left out: the source's, a
 * join's, and those one foreign key away.
 */
export function scopeOf(
  resolved: ResolvedQuery,
  stageIndex: number,
  point: ScopePoint,
  metadata: MetadataProvider,
  options: Pick<ResolveOptions, "buildableOnly"> = {},
): ScopeGroup[] {
  if (resolved.keyTypes && metadata.keyTypes !== resolved.keyTypes)
    metadata = { ...metadata, keyTypes: resolved.keyTypes };
  const offered = (relation: RelationInfo | undefined) =>
    !options.buildableOnly || relation?.buildable !== false;
  const stage = resolved.stages[stageIndex];
  if (!stage || !Number.isInteger(stageIndex)) return [];
  if (typeof point === "object") {
    const length = point.clause === "custom" ? stage.custom.length : stage.joins.length;
    if (!Number.isInteger(point.index) || point.index < 0 || point.index > length) return [];
  }
  if (point === "orderBy" && stage.grouped) {
    return [
      {
        kind: "output",
        displayName: "Groupings and summaries",
        columns: stage.outputs.map((output) => outputEntry(output.column)),
      },
    ];
  }
  const inJoins = typeof point === "object" && point.clause === "joins";
  const combined = inJoins && !!stage.joins[point.index]?.combined;
  const offer = (column: ScopeColumn) => entry(column, inJoins ? metadata : undefined, combined);
  const source = resolved.source;
  const inputOffered = stageIndex > 0 || source.type !== "table" || offered(source.relation);
  const groups: ScopeGroup[] = [
    {
      kind: "input",
      displayName: inputName(resolved, stage),
      columns: inputOffered ? stage.inputColumns.flatMap(offer) : [],
    },
  ];
  const joinLimit =
    typeof point === "object" && point.clause === "joins" ? point.index + 1 : stage.joins.length;
  for (const join of stage.joins.slice(0, joinLimit)) {
    if (join.source.type === "table" && !offered(join.source.relation)) continue;
    groups.push({
      kind: "join",
      displayName: join.columns[0]?.prefix ?? humanize(join.alias),
      join: join.alias,
      columns: join.columns.flatMap(offer),
    });
  }
  if (stageIndex === 0 && inputOffered)
    groups.push(...viaGroups(stage, metadata, offered, resolved.keyTypes, offer));
  if (!inJoins) {
    const customLimit =
      typeof point === "object" && point.clause === "custom" ? point.index : stage.custom.length;
    const custom = stage.custom.slice(0, customLimit);
    if (custom.length > 0) {
      groups.push({
        kind: "custom",
        displayName: "Custom columns",
        columns: custom.map((named) => {
          const lineage = underlyingColumn(named.expr);
          const entry: ScopeEntry = {
            ref: { type: "custom", name: named.name },
            name: named.name,
            displayName: named.displayName ?? humanize(named.name),
            label: named.displayName ?? humanize(named.name),
            baseType: named.expr.type,
            semanticType: lineage?.semanticType ?? null,
            visibility: "visible",
          };
          if (lineage?.field) entry.field = lineage.field;
          return entry;
        }),
      });
    }
  }
  return groups.filter((group) => group.columns.length > 0);
}

function inputName(resolved: ResolvedQuery, stage: ResolvedStage): string {
  if (stage.index > 0) return "Previous step";
  const source = resolved.source;
  if (source.type === "table") return source.relation.displayName;
  if (source.type === "question") return source.name;
  return "Source";
}

function entry(column: ScopeColumn, metadata?: MetadataProvider, combined = false): ScopeEntry[] {
  if (column.visibility === "hidden") return [];
  const target =
    metadata && !column.field?.datasourceId && !column.field?.via
      ? keyField(column, metadata)?.foreignKey
      : undefined;
  return [
    {
      ...(target ? { target } : {}),
      ref: column.ref,
      ...(metadata ? { stored: joinColumn(column, metadata, combined) } : {}),
      name: column.name,
      displayName: column.choiceLabel ?? column.displayName,
      label: columnLabel(column),
      baseType: column.baseType,
      semanticType: column.semanticType,
      visibility: column.visibility,
      field: column.field,
    },
  ];
}

function outputEntry(column: QueryColumn): ScopeEntry {
  return {
    ref: { type: "output", name: column.name },
    name: column.name,
    displayName: column.displayName,
    label: column.displayName,
    baseType: column.baseType,
    semanticType: column.semanticType ?? null,
    visibility: "visible",
    field: column.field,
  };
}

/**
 * A column of the first stage's input whose foreign key the scope follows
 * to a table one key away (a `via` group), and what is known of it.
 */
export interface FollowedKey {
  column: ScopeColumn;
  /** The field the key refers to; undefined while it is not known, or when the column has none. */
  target: FieldRef | undefined;
  /**
   * The table whose metadata says whether the column is a key: for a
   * column a saved question returns, the table its values come from.
   * Undefined for a table's own column, whose key comes with it.
   */
  origin: { schema: string | null; table: string } | undefined;
}

/**
 * The columns the scope follows one foreign key from: those of the first
 * stage's input that are not hidden. The rule the scope's `via` groups and
 * `tablesToRead` share, so what is read for a question is what its scope
 * offers.
 */
export function followedKeys(stage: ResolvedStage, metadata: MetadataProvider): FollowedKey[] {
  if (stage.index !== 0) return [];
  return stage.inputColumns
    .filter((column) => column.visibility !== "hidden")
    .map((column) => ({
      column,
      target: foreignKeyOf(column, metadata),
      origin:
        column.read.type === "table" || !column.field || column.field.datasourceId !== undefined
          ? undefined
          : { schema: column.field.schema, table: column.field.table },
    }));
}

/** The tables one foreign key away from the first stage's input that are offered, each as a group. */
function viaGroups(
  stage: ResolvedStage,
  metadata: MetadataProvider,
  offered: (relation: RelationInfo) => boolean,
  types: MetadataProvider["keyTypes"],
  offer: (column: ScopeColumn) => ScopeEntry[],
): ScopeGroup[] {
  const groups: ScopeGroup[] = [];
  for (const { column: key, target } of followedKeys(stage, metadata)) {
    if (!target) continue;
    const relation = metadata.table({ schema: target.schema, table: target.table });
    if (!relation || !offered(relation)) continue;
    // A key the resolver would refuse to follow is not offered: one whose column is gone, or holds another kind of value.
    const referred = relation.columns.find((info) => info.name === target.column);
    const field = keyField(key, metadata);
    if (!field || !referred || !keyMatch(field, referred, types)) continue;
    const prefix = foreignKeyLabel(key.displayName);
    const columns = relation.columns.flatMap((info) =>
      offer(
        tableColumn(
          info,
          relation,
          { kind: "via", path: [key.name] },
          { type: "column", name: info.name, via: [key.name] },
          joinedName(key.name, info.name),
          prefix,
        ),
      ),
    );
    groups.push({ kind: "via", displayName: prefix, via: [key.name], columns });
  }
  return groups;
}
