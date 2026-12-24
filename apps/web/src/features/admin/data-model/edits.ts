import {
  FIELD_EDITS,
  type FieldRef,
  type FieldState,
  fieldRefSchema,
  type metadataRoutes,
  type RouteInput,
  TABLE_EDITS,
  type TableMetadata,
} from "@novi/core";

/**
 * The changes the data model sends, a property at a time, and the change
 * that undoes each: the earlier value sent back, or the property put back
 * to what sync found when it was sync's before. `saves.tsx` sends them.
 */

export type TableChange = NonNullable<RouteInput<typeof metadataRoutes.updateTable>["body"]>;
export type FieldChange = Omit<
  NonNullable<RouteInput<typeof metadataRoutes.updateField>["body"]>,
  "expected"
>;

/** What a change sets: its properties, and those it puts back. */
export function keysOf(change: TableChange | FieldChange): string[] {
  const { reset, ...rest } = change;
  return [
    ...Object.entries(rest)
      .filter(([, value]) => value !== undefined)
      .map(([key]) => key),
    ...(reset ?? []),
  ];
}

/** The change that undoes `change`, of a table or a field with `before`'s values. */
function undoOf(
  before: Readonly<Record<string, unknown>> & { edited?: readonly string[] | undefined },
  keys: readonly string[],
  change: TableChange | FieldChange,
) {
  const changed = keysOf(change);
  const touched = keys.filter((key) => changed.includes(key));
  const reset = touched.filter((key) => !before.edited?.includes(key));
  const kept = touched.filter((key) => !reset.includes(key));
  return {
    ...Object.fromEntries(kept.map((key) => [key, before[key]])),
    ...(reset.length > 0 ? { reset } : {}),
  };
}

/** The change that undoes `change` on `table` as it was before it. */
export function undoTableChange(table: TableMetadata, change: TableChange): TableChange {
  return undoOf(table, TABLE_EDITS, change) as TableChange;
}

/** The change that undoes `change` on `field` as it was before it. */
export function undoFieldChange(field: FieldState, change: FieldChange): FieldChange {
  return undoOf({ ...field, foreignKey: keyOf(field) }, FIELD_EDITS, change) as FieldChange;
}

/** The column a field points to, without who declared it: what a change of it sends. */
export function keyOf({ foreignKey }: Pick<FieldState, "foreignKey">): FieldRef | null {
  return foreignKey && fieldRefSchema.parse(foreignKey);
}
