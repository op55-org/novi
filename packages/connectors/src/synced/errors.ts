import { isNoviError, NoviError } from "@novi/core";

/**
 * The longest a service may make a sync wait, in seconds: a day. A wait
 * past it is taken as a day, so no service can put a source's next sync
 * out of reach.
 */
export const MAX_WAIT_SECONDS = 24 * 60 * 60;

/** The wait taken when a service asks for one without a number Novi can use, in seconds. */
export const DEFAULT_WAIT_SECONDS = 60;

/**
 * A wait a service asked for, in whole seconds Novi keeps: from 1 to
 * `MAX_WAIT_SECONDS`, and `DEFAULT_WAIT_SECONDS` for anything that is not
 * a sane number (not finite, not a number, negative).
 */
export function waitSeconds(asked: unknown): number {
  if (typeof asked !== "number" || !Number.isFinite(asked) || asked < 0) {
    return DEFAULT_WAIT_SECONDS;
  }
  return Math.min(MAX_WAIT_SECONDS, Math.max(1, Math.ceil(asked)));
}

/**
 * The service asked Novi to wait longer than a sync waits in place: the sync
 * stops where it is, keeps what it has written, and goes on once
 * `retryAfterSeconds` have passed (see `waitSeconds`). `message` says who
 * asked and why, in Novi's words.
 */
export function throttled(retryAfterSeconds: number, message: string): NoviError {
  return new NoviError("rate-limited", message, {
    details: { retryAfterSeconds: waitSeconds(retryAfterSeconds) },
  });
}

/**
 * How long a `throttled` error asks to wait, in milliseconds (see
 * `waitSeconds`); null for any other error.
 */
export function throttledFor(error: unknown): number | null {
  if (!isNoviError(error) || error.code !== "rate-limited") return null;
  return waitSeconds(error.details?.retryAfterSeconds) * 1000;
}

/** The most of a service's words Novi keeps or shows, in characters. */
export const MAX_SERVICE_TEXT = 1000;

/**
 * Words a service had a part in (an error's message, which may quote the
 * service or name its projects), as Novi keeps or shows them: with every
 * secret of the form taken out (`secrets`, the values of its `secret`
 * controls) and at most `MAX_SERVICE_TEXT` characters. Used wherever a
 * sync's or a test's words are stored or answered, whatever the kind.
 */
export function withoutSecrets(
  text: string,
  secrets: readonly (string | null | undefined)[],
): string {
  let out = text;
  // Longest first, so a secret that holds another is taken out whole.
  const known = secrets
    .filter((secret): secret is string => typeof secret === "string" && secret.length >= 4)
    .sort((a, b) => b.length - a.length);
  for (const secret of known) {
    out = out.split(secret).join("[hidden]");
    // As a service may echo it: encoded for a URL, or in Basic authentication's base64.
    for (const form of [
      encodeURIComponent(secret),
      Buffer.from(`:${secret}`, "utf8").toString("base64"),
    ]) {
      if (form !== secret && form.length >= 4) out = out.split(form).join("[hidden]");
    }
  }
  const chars = Array.from(out);
  return chars.length <= MAX_SERVICE_TEXT
    ? out
    : `${chars.slice(0, MAX_SERVICE_TEXT - 1).join("")}…`;
}
