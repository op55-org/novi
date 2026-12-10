import { safeReturnPath } from "@novi/core";

/**
 * Where to go after signing in: the page the person was sent away from. Only
 * a path on this site is accepted, and never a sign-in page, so a crafted
 * link cannot send someone elsewhere. The server holds a sign-in through a
 * provider to the same rule.
 */
export function safeNext(next: unknown): string | undefined {
  return safeReturnPath(next);
}

/** The token in a one-time link's fragment (`#token=...`), which never reaches the server's logs. */
export function linkToken(hash: string): string | null {
  const token = new URLSearchParams(hash.replace(/^#/, "")).get("token");
  return token && /^[A-Za-z0-9_-]{16,128}$/.test(token) ? token : null;
}
