import {
  type FormSpec,
  type FormValue,
  isNoviError,
  type Json,
  NoviError,
  secretKeys,
} from "@novi/core";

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

/** The values of a form's secrets in `config`: what `withoutSecrets` takes out. */
export function secretsOf(form: FormSpec, config: FormValue): string[] {
  return secretKeys(form).flatMap((key) => {
    const value = config[key];
    return typeof value === "string" ? [value] : [];
  });
}

/** `value` with `withoutSecrets` applied to every string in it. */
function jsonWithoutSecrets(value: Json, secrets: readonly string[]): Json {
  if (typeof value === "string") return withoutSecrets(value, secrets);
  if (Array.isArray(value)) return value.map((item) => jsonWithoutSecrets(item, secrets));
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [key, jsonWithoutSecrets(item, secrets)]),
    );
  }
  return value;
}

/**
 * An error a kind threw, as the server may show or log it: a `NoviError`
 * keeps its code, with the form's secrets taken out of its message and
 * details (`withoutSecrets`); anything else becomes an `Error` whose
 * message has them taken out, and nothing more of it (no cause, whose
 * text could hold one). Used on every error of a connection test and a
 * sync, whatever the kind.
 */
export function errorWithoutSecrets(error: unknown, secrets: readonly string[]): Error {
  if (isNoviError(error)) {
    return new NoviError(error.code, withoutSecrets(error.message, secrets), {
      ...(error.details === undefined
        ? {}
        : {
            details: jsonWithoutSecrets(error.details, secrets) as Record<string, Json>,
          }),
    });
  }
  const message = error instanceof Error ? error.message : String(error);
  const cleaned = new Error(withoutSecrets(message, secrets));
  cleaned.name = error instanceof Error ? error.name : "Error";
  return cleaned;
}
