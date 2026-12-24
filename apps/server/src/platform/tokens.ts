import { createHash, randomBytes } from "node:crypto";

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
