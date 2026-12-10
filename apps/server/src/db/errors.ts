/**
 * Recognizing database errors by their SQLSTATE, whichever driver raised
 * them (Drizzle wraps the driver's error in `cause`).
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
 * No connection to the application database could be had in time, or the
 * one in use was lost or ended by the database: the request may succeed
 * when it is made again.
 */
export function isUnreachable(error: unknown): boolean {
  const state = sqlState(error);
  if (state !== undefined && (state.startsWith("08") || /^57P0[1-3]$/.test(state))) return true;
  for (let current = error, depth = 0; current && depth < 4; depth++) {
    const message = current instanceof Error ? current.message : "";
    if (
      /timeout exceeded when trying to connect|Connection terminated|connection timeout|ECONNREFUSED|ECONNRESET/i.test(
        message,
      )
    ) {
      return true;
    }
    current = typeof current === "object" && "cause" in current ? current.cause : undefined;
  }
  return false;
}
