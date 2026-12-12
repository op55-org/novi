/**
 * Writes an open table whose rows bring many columns, in a process of its
 * own, and prints what it cost, for the tests that hold the store's memory
 * (`synced-bounds.test.ts`):
 *
 *   node test/support/wide-batch.ts <columns> <columns a batch> [rows a batch] [rows first]
 *
 * One table keyed by `id`, read in full: `[rows first]` rows of the key
 * alone (none by default), then each batch brings the next
 * `<columns a batch>` columns, in `[rows a batch]` rows (1 by default) that
 * hold every one of them, until `<columns>` columns are given; then the
 * read ends and the copy is finished. It prints one line of JSON: whether
 * it finished, the error's code and words if not, the columns the stage
 * held when it stopped, how long it took, and the most memory the process
 * held (its maximum resident set, in megabytes).
 */

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DuckDBInstance } from "@duckdb/node-api";
import { isNoviError } from "@novi/core";
import type { SyncedColumn, SyncedRow } from "../../src/index.ts";
// This process is the writer under measurement. Include the binding in its RSS.
import { WorkingCopy } from "../../src/synced/store.ts";

const [columnsText, perBatchText, rowsText, firstText] = process.argv.slice(2);
const total = Number(columnsText);
const perBatch = Number(perBatchText);
const rowsPerBatch = Number(rowsText ?? 1);
const rowsFirst = Number(firstText ?? 0);

const folder = mkdtempSync(join(tmpdir(), "novi-wide-"));
const file = join(folder, "work-1.duckdb");
const started = performance.now();
let outcome: Record<string, unknown> = { finished: true };
const copy = await WorkingCopy.open({ file, base: null, tempDirectory: folder });
try {
  const table = {
    name: "items",
    key: ["id"],
    columns: [{ name: "id", type: "text" as const }],
    openColumns: true,
  };
  await copy.declare([table]);
  await copy.start(table);
  await copy.begin("items", { kind: "table" });
  let id = 0;
  for (let at = 0; at < rowsFirst; at += 10_000) {
    const rows = Array.from({ length: Math.min(10_000, rowsFirst - at) }, () => ({
      id: `item-${id++}`,
    }));
    await copy.write("items", { rows, resume: -1 - at });
  }
  for (let from = 0; from < total; from += perBatch) {
    const columns: SyncedColumn[] = [];
    for (let at = from; at < Math.min(total, from + perBatch); at++) {
      columns.push({ name: `a${at}`, type: "text" });
    }
    const rows: SyncedRow[] = [];
    for (let row = 0; row < rowsPerBatch; row++) {
      const values: Record<string, string> = { id: `item-${id++}` };
      for (const column of columns) values[column.name] = "x";
      rows.push(values);
    }
    await copy.write("items", { rows, columns, resume: from });
  }
  await copy.end("items", { mark: null });
  await copy.finish();
} catch (error) {
  outcome = {
    finished: false,
    code: isNoviError(error) ? error.code : "thrown",
    message: error instanceof Error ? error.message : String(error),
  };
} finally {
  copy.close();
}
const ms = Math.round(performance.now() - started);
// The columns the read left in the file, where it stopped: in its stage, or in the table.
const instance = await DuckDBInstance.create(file, { access_mode: "READ_ONLY" });
const connection = await instance.connect();
const [held] = (
  await connection.runAndReadAll(
    "SELECT coalesce(max(n), 0) FROM (SELECT count(*) AS n FROM duckdb_columns() WHERE schema_name = 'main' AND NOT internal GROUP BY table_name)",
  )
).getRowsJson();
connection.closeSync();
instance.closeSync();
rmSync(folder, { recursive: true, force: true });
console.log(
  JSON.stringify({
    ...outcome,
    columnsHeld: Number(held?.[0] ?? 0),
    ms,
    maxRssMb: Math.round(process.resourceUsage().maxRSS / 1024),
  }),
);
