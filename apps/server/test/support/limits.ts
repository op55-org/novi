import { DATABASE_LIMITS } from "../../src/db/limits.ts";

/**
 * Puts one of the limits on the application database at `ms`, for every
 * wait that begins after, and gives back what puts it back. Shorter where a
 * test waits for the limit to pass; longer where it holds something for as
 * long as its own steps take, which on a busy machine is long.
 */
export function databaseLimit(name: keyof typeof DATABASE_LIMITS, ms: number): () => void {
  const limits = DATABASE_LIMITS as Record<keyof typeof DATABASE_LIMITS, number>;
  const before = limits[name];
  limits[name] = ms;
  return () => {
    limits[name] = before;
  };
}
