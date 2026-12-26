import {
  FIELD_EDITS,
  type FieldEdit,
  type FieldState,
  type metadataRoutes,
  type RouteInput,
  TABLE_EDITS,
  type TableEdit,
  type TableState,
} from "@novi/core";

/**
 * The changes the data model sends, a property at a time, and the change
 * that undoes each: the earlier value sent back, or the property put back
 * to what sync found when it was sync's before. `saves.tsx` sends them.
 */

export type TableChange = Omit<
  NonNullable<RouteInput<typeof metadataRoutes.updateTable>["body"]>,
  "expected"
>;
export type FieldChange = Omit<
  NonNullable<RouteInput<typeof metadataRoutes.updateField>["body"]>,
  "expected"
>;

const touches = <K extends string>(change: { reset?: K[] | undefined }, key: K, value: unknown) =>
  value !== undefined || change.reset?.includes(key) === true;

/** The change that undoes `change` on `table` as it was before it. */
export function undoTableChange(table: TableState, change: TableChange): TableChange {
  const edited = table.edited ?? [];
  const undo: TableChange = {};
  const reset: TableEdit[] = [];
  for (const key of TABLE_EDITS) {
    if (!touches(change, key, change[key])) continue;
    if (!edited.includes(key)) {
      reset.push(key);
      continue;
    }
    switch (key) {
      case "displayName":
        undo.displayName = table.displayName;
        break;
      case "description":
        undo.description = table.description;
        break;
      case "visible":
        undo.visible = table.visible;
        break;
      case "mainTime":
        undo.mainTime = table.mainTime;
        break;
    }
  }
  return reset.length > 0 ? { ...undo, reset } : undo;
}

/** The change that undoes `change` on `field` as it was before it. */
export function undoFieldChange(field: FieldState, change: FieldChange): FieldChange {
  const edited = field.edited ?? [];
  const undo: FieldChange = {};
  const reset: FieldEdit[] = [];
  for (const key of FIELD_EDITS) {
    if (!touches(change, key, change[key])) continue;
    if (!edited.includes(key)) {
      reset.push(key);
      continue;
    }
    switch (key) {
      case "displayName":
        undo.displayName = field.displayName;
        break;
      case "description":
        undo.description = field.description;
        break;
      case "semanticType":
        undo.semanticType = field.semanticType;
        break;
      case "visibility":
        undo.visibility = field.visibility;
        break;
      case "display":
        undo.display = field.display;
        break;
      case "temporalStorage":
        undo.temporalStorage = field.temporalStorage;
        break;
      case "foreignKey":
        undo.foreignKey =
          field.foreignKey === null
            ? null
            : {
                schema: field.foreignKey.schema,
                table: field.foreignKey.table,
                column: field.foreignKey.column,
              };
        break;
    }
  }
  return reset.length > 0 ? { ...undo, reset } : undo;
}
