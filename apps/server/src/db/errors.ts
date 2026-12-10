import { NoviError } from "@novi/core";

/**
 * Recognizing database errors by their SQLSTATE, whichever driver raised
 * them (Drizzle wraps the driver's error in `cause`), and the one place a
 * failure of a passing moment of the application database becomes the
 * answer a person gets, for errors the application database raised.
 */
function sqlState(error: unknown): string | undefined {
  for (let current = error, depth = 0; current && depth < 4; depth++) {
    if (typeof current === "object" && "code" in current && typeof current.code === "string") {
      if (/^[0-9A-Z]{5}$/.test(current.code)) return current.code;
    }
    current = typeof current === "object" && "cause" in current ? current.cause : undefined;
  }
  return undefined;
}

/** Errors the application database's own pool or connections raised (`database.ts` marks them). */
const ofApplicationDatabase = new WeakSet<object>();

/**
 * Marks `error` as raised by the application database's own pool or one of
 * its connections; returns it. Only `database.ts` marks: what an error
 * looks like (a SQLSTATE, a reset socket) does not say where it came from,
 * since a data source's driver may raise the same.
 */
export function applicationDatabaseError<T>(error: T): T {
  if (typeof error === "object" && error !== null) ofApplicationDatabase.add(error);
  return error;
}

/** Whether the application database raised `error`, or an error it wraps (`applicationDatabaseError`). */
export function isApplicationDatabaseError(error: unknown): boolean {
  for (let current = error, depth = 0; current && depth < 5; depth++) {
    if (typeof current !== "object") return false;
    if (ofApplicationDatabase.has(current)) return true;
    current = "cause" in current ? current.cause : undefined;
  }
  return false;
}

/** A unique constraint refused the write (`23505`). */
export const isUniqueViolation = (error: unknown): boolean => sqlState(error) === "23505";

/** A foreign key refused the write (`23503`). */
export const isForeignKeyViolation = (error: unknown): boolean => sqlState(error) === "23503";

/**
 * The database gave up one of two transactions that waited on each other
 * (`40P01`, a deadlock) or could not order them (`40001`): the work is
 * sound, and running it again may succeed.
 */
export const isTransientConflict = (error: unknown): boolean => {
  const state = sqlState(error);
  return state === "40P01" || state === "40001";
};

/**
 * A wait for a lock that `lock_timeout` ended (`55P03`), or a statement the
 * statement limit or a cancel ended (`57014`): the statement was rolled
 * back, and the same request may succeed in a moment.
 */
export const isWaitEnded = (error: unknown): boolean => {
  const state = sqlState(error);
  return state === "55P03" || state === "57014";
};

/**
 * node-postgres's own words for a client whose connection is gone; it
 * gives them no code.
 */
const LOST_CONNECTION =
  /^(Connection terminated( unexpectedly)?|Client has encountered a connection error and is not queryable|Client was closed and is not queryable)$/;

/** Node's codes for a socket the network or the other end ended. */
const SOCKET_CODES = new Set(["ECONNRESET", "EPIPE", "ECONNREFUSED", "ETIMEDOUT", "ENOTCONN"]);

/**
 * The connection the work ran on was lost: the database ended it (an
 * administrator, a restart, a failover: `57P01`–`57P03`), the connection
 * failed (class `08`), the network or a proxy cut it, or node-postgres
 * says its client is no longer usable. A transaction on it was rolled
 * back by the database, unless its commit had been sent (`CommitUnknown`).
 */
export function isConnectionLost(error: unknown): boolean {
  const state = sqlState(error);
  if (state !== undefined && (/^57P0[123]$/.test(state) || state.startsWith("08"))) return true;
  for (let current = error, depth = 0; current && depth < 4; depth++) {
    if (typeof current !== "object") break;
    if ("code" in current && SOCKET_CODES.has(String(current.code))) return true;
    if (current instanceof Error && LOST_CONNECTION.test(current.message)) return true;
    current = "cause" in current ? current.cause : undefined;
  }
  return false;
}

/**
 * node-postgres's own words when no connection could be had in time: the
 * pool's wait for one of its connections (every one held) ran out, or a
 * new connection did not open within its timeout. It gives them no code.
 */
const NO_CONNECTION =
  /^(timeout exceeded when trying to connect|Connection terminated due to connection timeout)$/;

/**
 * No connection to the application database could be had in time: every
 * one of the pool's was held for longer than it waits, or the database did
 * not answer a new one. Nothing was sent, so nothing was changed.
 */
export function isNoConnection(error: unknown): boolean {
  for (let current = error, depth = 0; current && depth < 4; depth++) {
    if (typeof current !== "object") break;
    if (current instanceof Error && NO_CONNECTION.test(current.message)) return true;
    current = "cause" in current ? current.cause : undefined;
  }
  return false;
}

/**
 * The application database could not be reached for the work: no
 * connection could be had (`isNoConnection`), or the one it ran on was lost
 * (`isConnectionLost`). Any other error means the database answered.
 */
export const isUnreachable = (error: unknown): boolean =>
  isNoConnection(error) || isConnectionLost(error);

/**
 * A transaction whose work was done and whose connection was lost as it
 * committed: the database may have committed it or not.
 */
export class CommitUnknown extends Error {
  constructor(cause: unknown) {
    super("The connection to the application database was lost while a transaction committed.", {
      cause,
    });
    this.name = "CommitUnknown";
  }
}

/** What a person is told when another change held what theirs needed. */
export const BUSY_MESSAGE =
  "Someone else was changing the same things at the same moment. Try again.";

/**
 * The answer to a request the application database could not finish for
 * a passing reason (`unavailable`, which a person's page offers to try
 * again): two transactions that met (after `transaction`'s own tries), a
 * lock wait or statement that ran out of time, no connection to be had, or
 * a lost connection. Null for any other failure, and for any error the
 * application database did not raise (`isApplicationDatabaseError`): one
 * out of a data source's driver is the data source's, however it looks.
 */
export function momentaryFailure(error: unknown): NoviError | null {
  if (!isApplicationDatabaseError(error)) return null;
  if (isTransientConflict(error) || isWaitEnded(error)) {
    return new NoviError("unavailable", BUSY_MESSAGE, { cause: error });
  }
  if (isNoConnection(error)) {
    return new NoviError(
      "unavailable",
      "The server could not reach its database in time: its connections were all busy, or the database did not answer. Nothing was changed. Try again in a moment.",
      { cause: error },
    );
  }
  if (error instanceof CommitUnknown) {
    return new NoviError(
      "unavailable",
      "The server lost its connection to its database while saving, so it cannot tell whether your change was saved. Reload to see, and make it again if it was not.",
      { cause: error },
    );
  }
  if (isConnectionLost(error)) {
    return new NoviError(
      "unavailable",
      "The server lost its connection to its database for a moment, and nothing was changed. Try again.",
      { cause: error },
    );
  }
  return null;
}
