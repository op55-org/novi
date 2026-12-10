import { NoviError } from "@novi/core";
import type { Database, Executor } from "./database.ts";
import { BUSY_MESSAGE, isTransientConflict } from "./errors.ts";

/**
 * Changes run in transactions that take their locks in one order
 * (`docs/architecture.md`, "Domain model"): for content, the collection
 * tree's lock, then a dashboard's row, then its questions' rows, then
 * collections' own rows; for a data source's metadata, the source's row,
 * then its tables, then their fields; for people, the person, then their
 * memberships, then the last administrator's lock. Two changes that still wait on each other (on PostgreSQL, through
 * locks the database takes for foreign keys and the like) are told apart
 * by the database, which gives one of them up; that one is run again from
 * the start, a bounded number of times, and then answered as a busy
 * moment, never as a failure of the server.
 *
 * Every transaction the server writes in is made here (a test holds the
 * few made elsewhere to their reasons), so its work must be safe to run
 * again: it changes nothing but through `tx`, which the database undid
 * with the try it gave up (the release check of `database.ts`'s fence,
 * and the audit event and snapshot of the change, among it).
 */

/** How many times a transaction runs before its change is answered "try again". */
export const TRANSACTION_TRIES = 4;

/**
 * Runs `work` in a transaction, again from the start when the database
 * gave it up for another (`isTransientConflict`). `work` must hold nothing
 * between tries: everything it decides, it reads through `tx`.
 */
export async function transaction<T>(
  db: Database,
  work: (tx: Executor) => Promise<T>,
  options: { tries?: number; pause?: (attempt: number) => Promise<void> } = {},
): Promise<T> {
  const tries = options.tries ?? TRANSACTION_TRIES;
  const pause = options.pause ?? backOff;
  for (let attempt = 1; ; attempt++) {
    try {
      return await db.transaction(work);
    } catch (error) {
      if (!isTransientConflict(error)) throw error;
      if (attempt >= tries) {
        throw new NoviError("unavailable", BUSY_MESSAGE, { cause: error });
      }
      await pause(attempt);
    }
  }
}

/** A short, growing, jittered wait, so two transactions given up together do not meet again. */
function backOff(attempt: number): Promise<void> {
  const ms = 10 * 2 ** attempt * (0.5 + Math.random());
  return new Promise((resolve) => setTimeout(resolve, ms));
}
