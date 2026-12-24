import { createHash, randomBytes, timingSafeEqual } from "node:crypto";

/**
 * Bearer tokens: session cookies and one-time links. Only a token's hash is
 * stored, so a copy of the database does not let anyone sign in.
 */

/** A new token: 32 random bytes as base64url text (43 characters). */
export function newToken(): string {
  return randomBytes(32).toString("base64url");
}

/** The stored form of a token: its SHA-256 as hex. */
export function hashToken(token: string): string {
  return createHash("sha256").update(token, "utf8").digest("hex");
}

/** Compares two strings in time that does not depend on where they differ. */
export function constantTimeEqual(a: string, b: string): boolean {
  const left = Buffer.from(a, "utf8");
  const right = Buffer.from(b, "utf8");
  if (left.length !== right.length) return false;
  return timingSafeEqual(left, right);
}
