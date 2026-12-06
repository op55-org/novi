import type pg from "pg";
import type { RunRead } from "../../types.ts";

/**
 * What a statement read, from Redshift's record of it. Redshift writes a
 * statement's totals to its monitoring views as it ends, not while it
 * runs: `SYS_QUERY_HISTORY` has one row per statement, with the run's
 * label as `query_label` (the session's `query_group`) and its `status`;
 * `SYS_QUERY_DETAIL` has its steps, and the rows its scans of permanent
 * tables took in (`input_rows` of `scan` steps with a `table_id`) are what
 * it read. Redshift does not count the bytes a scan read, so bytes are not
 * said. A user sees its own statements in both views.
 */

/** The statuses of a statement that has ended. */
const ENDED = new Set(["success", "failed", "canceled"]);

/** The statement labelled `$1`: its status, and the rows its table scans read. */
export const RECORDED_READ = `
SELECT TRIM(h.status) AS status,
       SUM(CASE WHEN TRIM(d.step_name) = 'scan' AND COALESCE(d.table_id, 0) > 0
                THEN d.input_rows ELSE 0 END) AS rows_read
FROM sys_query_history h
LEFT JOIN sys_query_detail d ON d.query_id = h.query_id
WHERE h.query_label = $1 AND h.query_type = 'SELECT'
GROUP BY h.query_id, h.status`;

/**
 * What the record's rows (`RECORDED_READ`) say was read: the totals once
 * every statement under the label has ended, null while one has not or
 * none is recorded yet.
 */
export function recordedRead(rows: readonly unknown[][]): RunRead | null {
  if (rows.length === 0) return null;
  let read = 0;
  for (const [status, count] of rows) {
    if (!ENDED.has(String(status))) return null;
    const value = Number(count ?? 0);
    if (!Number.isFinite(value)) return null;
    read += value;
  }
  return { rows: read, bytes: null, billedBytes: null, final: true };
}

/** Asks Redshift's record what the statement labelled `label` read (`WireEngine.recordedRead`). */
export async function readRecorded(client: pg.PoolClient, label: string): Promise<RunRead | null> {
  const result = await client.query({ text: RECORDED_READ, values: [label], rowMode: "array" });
  return recordedRead(result.rows as unknown[][]);
}
