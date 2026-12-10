import { isNoviError, NoviError } from "@novi/core";

/**
 * The service asked Novi to wait longer than a sync waits in place: the sync
 * stops where it is, keeps what it has written, and goes on once
 * `retryAfterSeconds` have passed. `message` says who asked and why, in
 * Novi's words.
 */
export function throttled(retryAfterSeconds: number, message: string): NoviError {
  return new NoviError("rate-limited", message, {
    details: { retryAfterSeconds: Math.max(1, Math.ceil(retryAfterSeconds)) },
  });
}

/** How long a `throttled` error asks to wait, in milliseconds; null for any other error. */
export function throttledFor(error: unknown): number | null {
  if (!isNoviError(error) || error.code !== "rate-limited") return null;
  const seconds = error.details?.retryAfterSeconds;
  return typeof seconds === "number" && Number.isFinite(seconds) ? seconds * 1000 : null;
}
