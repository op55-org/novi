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
