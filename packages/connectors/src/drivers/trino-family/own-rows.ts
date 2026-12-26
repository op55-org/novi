import { NoviError } from "@novi/core/engine";
import { unavailable } from "../../errors.ts";
import { UnreadableAnswer } from "../../json-rows.ts";
import type { PagedStatement } from "./runs.ts";

/** The most a statement of Novi's own (the catalog) may give, all of its rows together: they are held until its last. */
const OWN_BYTES = 64 * 1024 * 1024;

/** The error of a listing whose reader stopped it. */
export const readingCancelled = (): NoviError =>
  new NoviError("query-cancelled", "Reading the tables was cancelled.");

/**
 * Every row of a statement of Novi's own (the catalog, the connection
 * test), which `start` sends and gives the columns of, its values as
 * `valuesOf` reads them: as many as there are columns, or none of the rows
 * is given. It is stopped at `limitMs`, and then fails with `late`, and by
 * `signal`.
 */
export async function ownRows(
  statement: PagedStatement,
  start: () => Promise<readonly unknown[]>,
  valuesOf: (row: string) => (string | null)[],
  how: { signal: AbortSignal | undefined; limitMs: number; late: () => NoviError },
): Promise<(string | null)[][]> {
  const { signal, limitMs, late } = how;
  if (signal?.aborted) throw readingCancelled();
  const stop = () => {
    void statement.stop();
  };
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    stop();
  }, limitMs);
  timer.unref();
  signal?.addEventListener("abort", stop, { once: true });
  try {
    const { length: width } = await start();
    const rows: (string | null)[][] = [];
    for (let left = OWN_BYTES; ; ) {
      const row = await statement.row(left);
      if (row === null) return rows;
      if (typeof row !== "string") {
        throw unavailable(
          "The data source's catalog says more at once than Novi reads. Choose fewer schemas to sync, or ask its administrator to look at what it lists.",
        );
      }
      left -= Buffer.byteLength(row);
      const values = valuesOf(row);
      if (values.length !== width) {
        throw new UnreadableAnswer("A row has not as many values as there are columns.");
      }
      rows.push(values);
    }
  } catch (error) {
    if (signal?.aborted) throw readingCancelled();
    if (timedOut) throw late();
    throw error;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", stop);
    if (!statement.ended) stop();
  }
}
