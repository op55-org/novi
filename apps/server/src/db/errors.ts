import { NoviError } from "@novi/core";

/**
 * Recognizing database errors by their SQLSTATE, whichever driver raised
 * them (Drizzle wraps the driver's error in `cause`), and the one place a
 * failure of a passing moment becomes the answer a person gets.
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
 * lock wait or statement that ran out of time, or a lost connection. Null
 * for any other failure.
 */
export function momentaryFailure(error: unknown): NoviError | null {
  if (isTransientConflict(error) || isWaitEnded(error)) {
    return new NoviError("unavailable", BUSY_MESSAGE, { cause: error });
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
