import {
  FIELD_EDITS,
  type Field,
  type FieldEdit,
  metadataRoutes,
  type RouteInput,
  TABLE_EDITS,
  type TableEdit,
  type TableMetadata,
} from "@novi/core";
import { useQueryClient } from "@tanstack/react-query";
import { useCallback, useState } from "react";
import { call } from "../../../api/index.ts";
import { t } from "../../../i18n/index.ts";
import { useToast } from "../../../ui/index.ts";
import { tablesQuery } from "../datasources/index.ts";

/**
 * Saving the data model a property at a time. Each save updates the
 * source's tables in the cache with the server's answer and offers Undo,
 * which sends the earlier value back, or puts the property back to what
 * sync found when it was sync's before.
 */

export type TableChange = NonNullable<RouteInput<typeof metadataRoutes.updateTable>["body"]>;
export type FieldChange = NonNullable<RouteInput<typeof metadataRoutes.updateField>["body"]>;

const touches = <K extends string>(change: { reset?: K[] | undefined }, key: K, value: unknown) =>
  value !== undefined || change.reset?.includes(key) === true;

/** The change that undoes `change` on `table` as it was before it. */
export function undoTableChange(table: TableMetadata, change: TableChange): TableChange {
  const edited = table.edited ?? [];
  const undo: TableChange = {};
  const reset: TableEdit[] = [];
  for (const key of TABLE_EDITS) {
    if (!touches(change, key, change[key])) continue;
    if (!edited.includes(key)) {
      reset.push(key);
      continue;
    }
    if (key === "displayName") undo.displayName = table.displayName;
    else if (key === "description") undo.description = table.description;
    else undo.visible = table.visible;
  }
  return reset.length > 0 ? { ...undo, reset } : undo;
}

/** The change that undoes `change` on `field` as it was before it. */
export function undoFieldChange(field: Field, change: FieldChange): FieldChange {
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

/** Saves tables and fields of one data source, keeping its cached tables current. */
export function useMetadataEdits(datasourceId: string) {
  const queryClient = useQueryClient();
  const toast = useToast();
  const key = tablesQuery(datasourceId).queryKey;

  const putTable = useCallback(
    (table: TableMetadata) =>
      queryClient.setQueryData(key, (current) =>
        current
          ? {
              ...current,
              tables: current.tables.map((candidate) =>
                candidate.id === table.id ? table : candidate,
              ),
            }
          : current,
      ),
    [queryClient, key],
  );

  const putField = useCallback(
    (field: Field) =>
      queryClient.setQueryData(key, (current) =>
        current
          ? {
              ...current,
              tables: current.tables.map((table) =>
                table.fields.some((candidate) => candidate.id === field.id)
                  ? {
                      ...table,
                      fields: table.fields.map((candidate) =>
                        candidate.id === field.id ? field : candidate,
                      ),
                    }
                  : table,
              ),
            }
          : current,
      ),
    [queryClient, key],
  );

  /**
   * Says it saved, and offers to undo it; an undo that fails says so. A
   * `note` replaces what was saved under "Saved", for what a change means
   * that the control cannot show (that hiding does not restrict access).
   */
  const saved = useCallback(
    (what: string, undo: () => Promise<unknown>, note?: string) =>
      toast({
        tone: "success",
        title: t("Saved"),
        description: note ?? what,
        action: {
          label: t("Undo"),
          onAction: () => {
            undo().then(
              () => toast({ tone: "info", title: t("Undone"), description: what }),
              (error: unknown) =>
                toast({
                  tone: "error",
                  title: t("Novi could not undo that"),
                  description: error instanceof Error ? error.message : undefined,
                }),
            );
          },
        },
      }),
    [toast],
  );

  /** Saves a change to a table; rejects with the server's error, so the control keeps what was typed. */
  const saveTable = useCallback(
    async (table: TableMetadata, change: TableChange, what: string, note?: string) => {
      const undo = undoTableChange(table, change);
      const updated = await call(metadataRoutes.updateTable, {
        params: { id: table.id },
        body: change,
      });
      putTable(updated);
      saved(
        what,
        async () =>
          putTable(
            await call(metadataRoutes.updateTable, { params: { id: table.id }, body: undo }),
          ),
        note,
      );
      return updated;
    },
    [putTable, saved],
  );

  /** Saves a change to a field, as `saveTable` does. */
  const saveField = useCallback(
    async (field: Field, change: FieldChange, what: string, note?: string) => {
      const undo = undoFieldChange(field, change);
      const updated = await call(metadataRoutes.updateField, {
        params: { id: field.id },
        body: change,
      });
      putField(updated);
      saved(
        what,
        async () =>
          putField(
            await call(metadataRoutes.updateField, { params: { id: field.id }, body: undo }),
          ),
        note,
      );
      return updated;
    },
    [putField, saved],
  );

  return { saveTable, saveField };
}

/**
 * A value being saved: what to show (what was typed or chosen until the
 * server accepts it), whether it is saving, and the error when it failed.
 */
export function useSaving<T>(current: T, save: (next: T) => Promise<unknown>) {
  const [pending, setPending] = useState<{ value: T } | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [busy, setBusy] = useState(false);
  const commit = async (next: T) => {
    setPending({ value: next });
    setError(null);
    setBusy(true);
    try {
      await save(next);
      setPending(null);
    } catch (caught) {
      setError(caught);
    } finally {
      setBusy(false);
    }
  };
  return {
    shown: pending ? pending.value : current,
    busy,
    error,
    commit,
    retry: () => (pending ? commit(pending.value) : Promise.resolve()),
    discard: () => {
      setPending(null);
      setError(null);
    },
  };
}
