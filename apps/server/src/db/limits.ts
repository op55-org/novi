/**
 * The limits on every connection to the application database in PostgreSQL
 * mode, in milliseconds. The statement and idle-transaction limits are the
 * database's own, set on each session as it opens, so they hold whatever
 * the server does: a server frozen inside a transaction (a paused virtual
 * machine, a stopped process) loses its session, and every lock it held,
 * once the transaction has been idle for `idleInTransactionMs`.
 */
export const DATABASE_LIMITS = {
  /** A statement; the database cancels it past this. */
  statementMs: 60_000,
  /** A transaction its server leaves idle; the database ends the session past this. */
  idleInTransactionMs: 5_000,
  /** Opening a connection. */
  connectMs: 10_000,
  /** Silence on a connection before the system begins to probe whether the database is still there. */
  keepAliveMs: 10_000,
  /** A heartbeat, on its connection of its own: past it the statement is given up and its connection replaced. */
  heartbeatMs: 5_000,
  /**
   * A change's wait for the collection tree's lock (`lock_timeout`, for the
   * rest of its transaction), and for its turn among this server's changes
   * that take it (`transactions.ts`, `treeChange`): past it the change is
   * answered "try again".
   */
  treeLockWaitMs: 4_000,
} as const;
