import { isNoviError } from "@novi/core";
import { throttledFor } from "./errors.ts";
import { copyNames } from "./names.ts";
import type { PullBatch, PullEnd, SyncedConnection } from "./types.ts";
import type { WorkingCopy } from "./writer.ts";

/**
 * One pass of a synced source's sync: reads every table the service has
 * into a working copy, table after table, batch after batch, until every
 * table is read or the pass has to stop. What it has written stays in the
 * working copy, so the next pass goes on from the last batch written.
 *
 * A pass stops, keeping what it wrote:
 *
 * | Why | When |
 * | --- | --- |
 * | `time-limit` | Its time is up: checked between batches, so a pass ends within one batch of `until`. |
 * | `stopped` | Its signal aborted: an administrator stopped it, or its server is stopping. |
 * | `throttled` | The service asked Novi to wait longer than a sync waits in place (`retryAfterMs`). |
 *
 * Any other error ends the pass and is thrown; so does what `check` throws
 * between batches (the working copy grew past its largest size, the disk
 * is nearly full).
 */

/** Where a pass has got, for the record while it runs. */
export interface PassProgress {
  /**
   * The table it is reading, by its name in the copy (`copyNames`), or null
   * between tables. The service's own may hold text no one could keep.
   */
  table: string | null;
  /** Tables read by this working copy. */
  tablesRead: number;
  /** Rows written by this working copy. */
  rows: number;
}

/** What a pass itself did: batches written and pulls ended, whatever they held. */
export interface PassWork {
  batches: number;
  pullsEnded: number;
}

export type PassEnd =
  | ({ finished: true; tablesRead: number; rows: number } & PassWork)
  | ({
      finished: false;
      stoppedBy: "time-limit" | "stopped" | "throttled";
      /** For `throttled`: how long the service asked to wait, in milliseconds. */
      retryAfterMs: number | null;
      /** The table it was reading, by its name in the copy. */
      table: string | null;
      tablesRead: number;
      rows: number;
    } & PassWork);

export interface PassOptions {
  connection: SyncedConnection;
  copy: WorkingCopy;
  /** Aborts to stop the pass. */
  signal: AbortSignal;
  /** Epoch milliseconds after which no further batch is read. */
  until: number;
  /** Told after each batch and table. */
  progress?: ((progress: PassProgress) => void) | undefined;
  /** Run before each table and after each batch; what it throws ends the pass. */
  check?: (() => Promise<void>) | undefined;
  /** The clock, for tests. */
  now?: (() => number) | undefined;
}

/** Reads what the service has into `copy`; see the module comment. */
export async function runPass(options: PassOptions): Promise<PassEnd> {
  const { connection, copy, signal } = options;
  const now = options.now ?? Date.now;
  let table: string | null = null;
  const work: PassWork = { batches: 0, pullsEnded: 0 };
  const check = options.check ?? (async () => undefined);
  const stop = (
    stoppedBy: "time-limit" | "stopped" | "throttled",
    retryAfterMs: number | null = null,
  ): PassEnd => ({
    finished: false,
    stoppedBy,
    retryAfterMs,
    table,
    tablesRead: copy.tablesDone,
    rows: copy.rows,
    ...work,
  });
  const report = () => options.progress?.({ table, tablesRead: copy.tablesDone, rows: copy.rows });

  try {
    const tables = await connection.tables(signal);
    await copy.declare(tables);
    const names = copyNames(tables.map((each) => each.name));
    for (const declared of tables) {
      table = names.get(declared.name) ?? null;
      if (signal.aborted) return stop("stopped");
      if (now() >= options.until) return stop("time-limit");
      await check();
      const start = await copy.start(declared);
      if (start.done) continue;
      report();
      const pull = await connection.pull(declared, {
        mark: start.mark,
        resume: start.resume,
        resumes: start.resumes,
        rows: start.rows,
        signal,
      });
      await copy.begin(declared.name, pull.replaces);
      let ended: PullEnd | null = null;
      try {
        for (;;) {
          const next: IteratorResult<PullBatch, PullEnd> = await pull.batches.next();
          if (next.done) {
            ended = next.value;
            break;
          }
          await copy.write(declared.name, next.value);
          work.batches++;
          report();
          await check();
          if (signal.aborted) return stop("stopped");
          if (now() >= options.until) return stop("time-limit");
        }
      } finally {
        // A pull left before its end lets go of what it holds.
        if (ended === null && pull.batches.return) {
          await pull.batches.return().catch(() => undefined);
        }
      }
      await copy.end(declared.name, ended);
      work.pullsEnded++;
      report();
    }
    table = null;
    return { finished: true, tablesRead: copy.tablesDone, rows: copy.rows, ...work };
  } catch (error) {
    const wait = throttledFor(error);
    if (wait !== null) return stop("throttled", wait);
    if (signal.aborted && (!isNoviError(error) || error.code === "query-cancelled")) {
      return stop("stopped");
    }
    throw error;
  }
}
