import { type FileReading, NoviError } from "@novi/core";
import { duckdbColumnType } from "../../../drivers/duckdb/column-type.ts";
import { storedType } from "../../store.ts";
import type { SyncedColumn, SyncedKind, SyncedTable } from "../../types.ts";

function stored({ name, type, scale }: FileReading["columns"][number]): SyncedColumn {
  return { name, type: type === "day-first" || type === "month-first" ? "date" : type, scale };
}

/** The column the copy will expose, using the writer and driver's own types. */
export function uploadedColumn(column: FileReading["columns"][number]) {
  const databaseType = storedType(stored(column));
  return { name: column.name, databaseType, ...duckdbColumnType(databaseType) };
}

// Keep the file's positions intact. The writer reads each file by name into this declaration.
function declaration(reading: FileReading | undefined, order?: string[]): SyncedColumn[] {
  const columns = (reading?.columns ?? []).filter((c) => !c.omit).map(stored);
  if (!order) return columns;
  const byName = new Map(columns.map((c) => [c.name, c]));
  const invalid = () =>
    new NoviError(
      "unsupported",
      "The column order does not match the uploaded file. Check the file again.",
    );
  if (order.length !== columns.length) throw invalid();
  return order.map((name) => {
    const column = byName.get(name);
    if (!column) throw invalid();
    byName.delete(name);
    return column;
  });
}

/** The installation's immutable files, pulled whole in the order they were added. */
export function uploadedFiles(): SyncedKind {
  return {
    id: "uploaded-files",
    displayName: "Uploaded files",
    experimental: false,
    managedFiles: true,
    form: { sections: [] },
    limits: { defaultIntervalMinutes: 1440, minIntervalMinutes: 1 },
    scope: () => null,
    async connect(_config, context) {
      const files = context.files ?? [];
      const tables: SyncedTable[] = files.map(({ name, inputs, columnOrder }) => ({
        name,
        key: [],
        allRows: true,
        columns: declaration(inputs[0]?.reading, columnOrder),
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
