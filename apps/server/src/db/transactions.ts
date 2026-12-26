import { NoviError } from "@novi/core";
import { sql } from "drizzle-orm";
import type { Database, Executor } from "./database.ts";
import { BUSY_MESSAGE, isTransientConflict } from "./errors.ts";
import { DATABASE_LIMITS } from "./limits.ts";

/**
 * Changes run in transactions that take their locks in one order
 * (`docs/architecture.md`, "Domain model"): for content, the collection
 * tree's lock, then the draft if named, then the content grants' revision,
 * then a dashboard's row,
 * then its questions' rows, then collections' own rows; for a data
 * source's metadata, the source's row, then its tables, then their fields;
 * for people, the person, then their memberships, then the last
 * administrator's lock. Two changes that still wait on each other (on PostgreSQL, through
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
  options: {
    tries?: number;
    pause?: (attempt: number) => Promise<void>;
    isolationLevel?: "repeatable read";
  } = {},
): Promise<T> {
  const tries = options.tries ?? TRANSACTION_TRIES;
  const pause = options.pause ?? backOff;
  for (let attempt = 1; ; attempt++) {
    try {
      return await db.transaction(
        work,
        options.isolationLevel ? { isolationLevel: options.isolationLevel } : undefined,
      );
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

/**
 * The advisory lock that serializes changes to the collection tree, across
 * servers; an arbitrary constant. Any other user of advisory locks must
 * avoid it.
 */
export const COLLECTION_TREE_LOCK = 7_366_840_131;

/**
 * How many of one server's changes may hold a connection while they take
 * the collection tree's lock or work under it: fewer than half its pool of
 * ten, so changes waiting for the lock never take every connection, and a
 * read, a session's check among them, always finds one.
 */
export const TREE_CHANGES_AT_ONCE = 4;

/** Turns for a bounded number at once; a wait past its limit is answered "try again". */
class Turns {
  #free: number;
  readonly #waiting: (() => void)[] = [];

  constructor(size: number) {
    this.#free = size;
  }

  async run<T>(work: () => Promise<T>, waitMs: number): Promise<T> {
    if (this.#free > 0) this.#free--;
    else {
      await new Promise<void>((resolve, reject) => {
        const go = () => {
          clearTimeout(timer);
          resolve();
        };
        const timer = setTimeout(() => {
          const at = this.#waiting.indexOf(go);
          if (at >= 0) this.#waiting.splice(at, 1);
          reject(new NoviError("unavailable", BUSY_MESSAGE));
        }, waitMs);
        this.#waiting.push(go);
      });
    }
    try {
      return await work();
    } finally {
      const next = this.#waiting.shift();
      if (next) next();
      else this.#free++;
    }
  }
}

/** Each database's turns at the tree's lock: one per server, since each server has its own pool. */
const treeTurns = new WeakMap<Database, Turns>();

/**
 * How a change to content runs: `change` in its transaction under the
 * collection tree's lock (`treeChange`), with its rows locked; `decide`,
 * for an account of it (a move's preview, a `GET`), as far as its
 * decisions on a plain read of the database: no transaction, no lock of
 * the tree's or of a row, and none of the server's turns at the tree's
 * lock. The same decisions run either way; a change decides again under
 * its locks.
 */
export type ChangeMode = "change" | "decide";

/**
 * Runs `work` as `mode` says: a change under the tree's lock, `tree` as
 * `treeChange` takes it, or a decision on `db` as it is.
 */
export function changeOrDecide<T>(
  db: Database,
  mode: ChangeMode,
  tree: "shared" | "exclusive",
  work: (tx: Executor) => Promise<T>,
): Promise<T> {
  return mode === "decide" ? work(db) : treeChange(db, tree, work);
}

/**
 * Runs `work` in a transaction (`transaction`) that first takes the
 * collection tree's lock: `exclusive` for a change to where a collection
 * is or whether it is in the trash, `shared` for a change that depends on
 * those (anything put in, changed in, or moved between collections, and
 * the content grants). Its wait is bounded twice by
 * `DATABASE_LIMITS.treeLockWaitMs`: for its turn among this server's
 * changes that take the lock (`TREE_CHANGES_AT_ONCE`), without holding a
 * connection, and then for the lock (`lock_timeout`, which also bounds
 * every lock it takes after); either is answered "try again". PGlite
 * serves one process and runs one transaction at a time, so the same code
 * is safe there.
 */
export function treeChange<T>(
  db: Database,
  mode: "shared" | "exclusive",
  work: (tx: Executor) => Promise<T>,
): Promise<T> {
  let turns = treeTurns.get(db);
  if (!turns) {
    turns = new Turns(TREE_CHANGES_AT_ONCE);
    treeTurns.set(db, turns);
  }
  return turns.run(
    () =>
      transaction(db, async (tx) => {
        await takeTree(tx, mode);
        return work(tx);
      }),
    DATABASE_LIMITS.treeLockWaitMs,
  );
}

/**
 * Takes the collection tree's lock in a transaction under way, for one that
 * has long work to do before it (removing a person rewrites their events in
 * Activity) and must not keep every save waiting meanwhile. Everything else
 * begins with it (`treeChange`).
 */
export async function takeTree(tx: Executor, mode: "shared" | "exclusive"): Promise<void> {
  await tx.execute(
    sql`select set_config('lock_timeout', ${`${DATABASE_LIMITS.treeLockWaitMs}ms`}, true)`,
  );
  await tx.execute(
    mode === "exclusive"
      ? sql`select pg_advisory_xact_lock(${COLLECTION_TREE_LOCK})`
      : sql`select pg_advisory_xact_lock_shared(${COLLECTION_TREE_LOCK})`,
  );
}
