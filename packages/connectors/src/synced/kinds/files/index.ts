import { createHash } from "node:crypto";
import { canonicalJson, type FileReading, type Json, NoviError } from "@novi/core";
import { duckdbColumnType } from "../../../drivers/duckdb/column-type.ts";
import { LOAD_VERSION } from "../../delimited.ts";
import { copyNames } from "../../names.ts";
import { markOf, storedType } from "../../store.ts";
import type {
  DelimitedInput,
  FileTable,
  Replaces,
  SyncedColumn,
  SyncedKind,
  SyncedTable,
} from "../../types.ts";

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

const tableOf = ({ name, inputs, columnOrder }: FileTable): SyncedTable => ({
  name,
  key: [],
  allRows: true,
  columns: declaration(inputs[0]?.reading, columnOrder),
});

/**
 * What a table is made of, as its mark: how many files, and a digest of its
 * columns and of each file's id and reading, in order. A file never changes
 * under its id, so equal marks are equal rows. Of one size whatever the
 * number of files (`MAX_PLACE_BYTES`).
 */
const madeOf = ({ columns }: SyncedTable, inputs: readonly DelimitedInput[]): Json => ({
  files: inputs.length,
  digest: createHash("sha256")
    .update(canonicalJson([columns, inputs]))
    .digest("hex"),
});

/** How many of a table's files, from the first on, are all its mark says it is made of; 0 for any other mark. */
function filesHeld(mark: Json, table: SyncedTable, inputs: readonly DelimitedInput[]) {
  const files =
    typeof mark === "object" && mark !== null && "files" in mark ? Number(mark.files) : 0;
  if (!Number.isInteger(files) || files < 1 || files > inputs.length) return 0;
  const same = canonicalJson(mark) === canonicalJson(madeOf(table, inputs.slice(0, files)));
  return same ? files : 0;
}

/**
 * The installation's immutable files, in the order they were added. A table
 * whose first files are those its mark names, as they were read, has only
 * the files after them read; any other table is made again from all of its
 * files. No table is ever altered to fit other files.
 */
export function uploadedFiles(): SyncedKind {
  return {
    id: "uploaded-files",
    displayName: "Uploaded files",
    experimental: false,
    managedFiles: true,
    form: { sections: [] },
    limits: { defaultIntervalMinutes: 1440, minIntervalMinutes: 1 },
    // Another way of reading the files starts the copy over.
    scope: () => ({ load: LOAD_VERSION }),
    addsTo(marks, files) {
      const names = copyNames(files.map((file) => file.name));
      return Object.fromEntries(
        files.flatMap((file) => {
          const name = names.get(file.name) ?? file.name;
          const mark = markOf(marks, name);
          return mark !== null && filesHeld(mark, tableOf(file), file.inputs) > 0
            ? [[name, mark]]
            : [];
        }),
      );
    },
    async connect(_config, context) {
      const files = context.files ?? [];
      const tables = files.map(tableOf);
      return {
        test: async () => ({ version: "Delimited text" }),
        tables: async () => tables,
        async pull(table, request) {
          const group = files.find((f) => f.name === table.name);
          if (!group) throw new NoviError("internal", "The table has no files to read.");
          const inputs = group.inputs;
          const held = filesHeld(request.mark, table, inputs);
          const rows = inputs.slice(0, held).reduce((sum, { reading }) => sum + reading.rows, 0);
          // A copy with other rows than its files gave is damaged: the table is made again.
          const replaces: Replaces = request.resumes ?? {
            kind: held > 0 && request.rows === rows ? "nothing" : "table",
          };
          const first = replaces.kind === "nothing" ? held : 0;
          async function* batches() {
            for (let i = Number(request.resume ?? first); i < inputs.length; i++) {
              const file = inputs[i];
              if (file) yield { rows: [], file, resume: i + 1 };
            }
            return { mark: madeOf(table, inputs) };
          }
          return { replaces, batches: batches() };
        },
        async close() {},
      };
    },
  };
}
