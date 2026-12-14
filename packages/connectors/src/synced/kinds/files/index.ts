import { NoviError } from "@novi/core";
import type { SyncedKind, SyncedTable } from "../../types.ts";

/** The installation's immutable files, pulled whole in the order they were added. */
export function uploadedFiles(): SyncedKind {
  return {
    id: "uploaded-files",
    displayName: "Uploaded files",
    managedFiles: true,
    form: { sections: [] },
    limits: { defaultIntervalMinutes: 1440, minIntervalMinutes: 1 },
    scope: () => null,
    async connect(_config, context) {
      const files = context.files ?? [];
      const tables: SyncedTable[] = files.map(({ name, inputs }) => ({
        name,
        key: [],
        allRows: true,
        columns: (inputs[0]?.reading.columns ?? [])
          .filter((c) => !c.omit)
          .map(({ name, type, scale }) => ({
            name,
            type: type === "day-first" || type === "month-first" ? "date" : type,
            scale,
          })),
      }));
      return {
        test: async () => ({ version: "Delimited text" }),
        tables: async () => tables,
        async pull(table, request) {
          const group = files.find((f) => f.name === table.name);
          if (!group) throw new NoviError("internal", "The table has no files to read.");
          const inputs = group.inputs;
          async function* batches() {
            for (let i = Number(request.resume ?? 0); i < inputs.length; i++) {
              const file = inputs[i];
              if (file) yield { rows: [], file, resume: i + 1 };
            }
            return { mark: null };
          }
          return { replaces: { kind: "table" }, batches: batches() };
        },
        async close() {},
      };
    },
  };
}
