import {
  type FormSpec,
  type FormValue,
  isNoviError,
  type Json,
  NoviError,
  quotable,
  secretKeys,
} from "@novi/core";
import type { SyncedContext } from "./types.ts";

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
 * The shortest secret Novi finds in a service's words and takes out, in
 * characters. A shorter one could be any word or number in them, so for a
 * source with one Novi keeps none of the service's words: its errors say,
 * in Novi's words, what Novi did and what it got (`errorWithoutSecrets`).
 * At this length every form `withoutSecrets` looks for is at least ten
 * characters but the secret itself.
 */
export const MIN_REMOVED_SECRET = 8;

/**
 * The texts `secret` is used as: as saved, and without the blanks and line
 * ends around it, which a driver, a library, or the service may take off
 * before it sends or echoes it. None for an empty one.
 */
function textsOf(secret: string): string[] {
  return [...new Set([secret, secret.trim()])].filter((text) => text !== "");
}

/**
 * Whether a service's words can be kept with `secrets` taken out: not with
 * one too short to find, as saved or without the blanks around it.
 */
export function keepsServiceWords(secrets: readonly (string | null | undefined)[]): boolean {
  return secrets.every(
    (secret) =>
      typeof secret !== "string" ||
      textsOf(secret).every((text) => text.length >= MIN_REMOVED_SECRET),
  );
}

/** What is kept in place of a service's words when a secret is too short to take out of them. */
const NOT_KEPT = `Novi keeps none of the service's own words for this source: one of its secrets is shorter than ${MIN_REMOVED_SECRET} characters, too short to find and take out of them.`;

/**
 * The forms of `secret` a service's honest echo takes as it is, each long
 * enough to find without mangling ordinary words: as sent; and in base64
 * (standard and for URLs), whole, and at each of the three places it can
 * begin inside a longer text, as in Basic authentication's `user:secret`:
 * the characters that hold only the secret's bits. Forms a writer escapes
 * character by character are found by `escapedEchoes`. Forms shorter than
 * `shortest` are left out.
 */
function echoesOf(secret: string, shortest = MIN_REMOVED_SECRET): string[] {
  const forms = new Set<string>([secret]);
  const bytes = Buffer.from(secret, "utf8");
  // Alone, whole with its padding; inside a longer text, the characters only its bits make.
  forms.add(bytes.toString("base64"));
  forms.add(bytes.toString("base64url"));
  for (const before of [0, 1, 2]) {
    const encoded = Buffer.concat([Buffer.alloc(before), bytes]).toString("base64");
    // The first characters hold bits of what comes before; past `end`, of what comes after.
    const start = [0, 2, 3][before] ?? 0;
    const end = Math.floor(((before + bytes.length) * 8) / 6);
    const core = encoded.slice(start, end);
    forms.add(core);
    forms.add(core.replaceAll("+", "-").replaceAll("/", "_"));
  }
  return [...forms].filter((form) => form.length >= shortest);
}

/** JSON's short escapes, by the character each stands for. */
const SHORT_ESCAPES: Readonly<Record<string, string>> = {
  '"': '\\"',
  "\\": "\\\\",
  "/": "\\/",
  "\b": "\\b",
  "\f": "\\f",
  "\n": "\\n",
  "\r": "\\r",
  "\t": "\\t",
};

/** `text` matched as it is by a regular expression. */
const literally = (text: string) => text.replace(/[\\^$.*+?()[\]{}|/-]/g, "\\$&");

/**
 * `secret` escaped for JSON, as any writer escapes it: each character as it
 * is, as `\uXXXX` (in either case), or by its short escape (`\/`, `\"`),
 * whichever each writer chose for it (one escapes `+`, another `/`, another
 * all but letters and digits). Each step offers a few alternatives that
 * begin differently, so its work is at most the text's length times the
 * secret's, on a text cut to what is kept.
 */
function jsonEchoOf(secret: string): RegExp {
  let pattern = "";
  for (let at = 0; at < secret.length; at++) {
    const unit = secret.charAt(at);
    const hex = secret
      .charCodeAt(at)
      .toString(16)
      .padStart(4, "0")
      .replace(/[a-f]/g, (digit) => `[${digit}${digit.toUpperCase()}]`);
    const short = SHORT_ESCAPES[unit];
    pattern += `(?:${literally(unit)}|\\\\u${hex}${short === undefined ? "" : `|${literally(short)}`})`;
  }
  return new RegExp(pattern, "g");
}

/**
 * `secret` encoded for a URL or a form, once or twice, as any writer
 * encodes it: each character as it is, or as its bytes in `%XX` (in either
 * case), and a blank also as a form's `+`. Which characters are encoded is
 * each writer's own: a form's writer (`URLSearchParams`) encodes `'()!~`,
 * which `encodeURIComponent` leaves, a stricter one `*` too.
 */
function urlEchoOf(secret: string): RegExp {
  let pattern = "";
  for (const char of secret) {
    const encoded = Array.from(
      Buffer.from(char, "utf8"),
      (byte) =>
        `%(?:25)?${byte
          .toString(16)
          .padStart(2, "0")
          .replace(/[a-f]/g, (digit) => `[${digit}${digit.toUpperCase()}]`)}`,
    ).join("");
    pattern += `(?:${literally(char)}|${encoded}${char === " " ? "|\\+|%2[bB]" : ""})`;
  }
  return new RegExp(pattern, "g");
}

/** The forms of `secret` a writer escapes character by character, whichever characters it chose. */
const escapedEchoes = (secret: string): RegExp[] => [jsonEchoOf(secret), urlEchoOf(secret)];

/**
 * Words a service had a part in (an error's message, which may quote the
 * service or name its projects), as Novi keeps or shows them: with every
 * secret taken out, as saved and without the blanks around it (`textsOf`),
 * in each form an honest echo of it takes (`escapedEchoes`, then
 * `echoesOf`), at most `MAX_SERVICE_TEXT` characters, and none the
 * application database cannot hold (`quotable`). With a secret shorter than
 * `MIN_REMOVED_SECRET`, none of the words are kept. Used wherever a sync's
 * or a test's words are stored, logged, or answered, whatever the kind.
 * `secrets` are the form's (`secretsOf`) and those the kind holds
 * (`SyncedContext.heldSecret`).
 */
export function withoutSecrets(
  text: string,
  secrets: readonly (string | null | undefined)[],
): string {
  if (!keepsServiceWords(secrets)) return NOT_KEPT;
  const known = secrets
    .flatMap((secret) => (typeof secret === "string" ? textsOf(secret) : []))
    // No form is shorter than its secret, so a longer one (an answer posted whole) is not in the text.
    .filter((secret) => secret.length <= text.length)
    .sort((a, b) => b.length - a.length);
  // Longest first, so a form that holds another is taken out whole.
  const forms = [...new Set(known.flatMap((secret) => echoesOf(secret)))].sort(
    (a, b) => b.length - a.length,
  );
  // Only what may be kept is looked at: enough past it that a secret begun inside is found whole,
  // escaped for JSON (six characters for each of its own), encoded twice for a URL (five for each
  // byte), or in any other form.
  const longest = Math.max(
    forms[0]?.length ?? 0,
    ...known.map((secret) => Math.max(6 * secret.length, 5 * Buffer.byteLength(secret, "utf8"))),
  );
  let out = text.slice(0, 2 * (MAX_SERVICE_TEXT + longest));
  for (const secret of known) {
    for (const echo of escapedEchoes(secret)) out = out.replace(echo, "[hidden]");
  }
  for (const form of forms) out = out.split(form).join("[hidden]");
  out = quotable(out);
  const chars = Array.from(out);
  return chars.length <= MAX_SERVICE_TEXT
    ? out
    : `${chars.slice(0, MAX_SERVICE_TEXT - 1).join("")}…`;
}

/**
 * Whether `text` may hold one of `secrets`, however short, in a form an
 * honest echo of it takes. A short one is found in ordinary words too: for
 * a caller that then keeps none of the text.
 */
export function holdsSecret(text: string, secrets: readonly string[]): boolean {
  return secrets.flatMap(textsOf).some(
    (secret) =>
      // No form is shorter than its secret: a longer one is not in the text.
      secret.length <= text.length &&
      (escapedEchoes(secret).some((echo) => echo.test(text)) ||
        echoesOf(secret, 1).some((form) => text.includes(form))),
  );
}

/** Said in place of the version a server or a service names itself by, where that holds a secret. */
export const SECRET_VERSION = "a version whose name holds one of the source's secrets";

/** How many texts and parts of one error are looked at; past it, the error is taken to hold a secret. */
const MAX_ERROR_PARTS = 500;

/**
 * Whether an error holds one of `secrets` (`holdsSecret`) in any text of
 * its own or of what it was caused by: its name, its words, the head of
 * its stack, a code or a statement a library set on it, and the details of
 * a `NoviError`, whose code is Novi's. Anything thrown is told, a bare
 * string too.
 */
export function errorHoldsSecret(error: unknown, secrets: readonly string[]): boolean {
  if (secrets.every((secret) => secret === "")) return false;
  const seen = new Set<unknown>();
  const holds = (value: unknown): boolean => {
    if (typeof value === "string") return holdsSecret(value, secrets);
    if (typeof value !== "object" || value === null || seen.has(value)) return false;
    seen.add(value);
    if (seen.size > MAX_ERROR_PARTS) return true;
    if (!(value instanceof Error)) {
      return Object.entries(value).some(([name, part]) => holds(name) || holds(part));
    }
    const novis = isNoviError(value);
    const texts = Object.getOwnPropertyNames(value).some((name) => {
      if (novis && (name === "code" || name === "name")) return false;
      const text = (value as unknown as Record<string, unknown>)[name];
      if (typeof text !== "string") return false;
      // The stack's head is the words it was made with; its frames name files and functions.
      return holds(name === "stack" ? text.split("\n    at ", 1)[0] : text);
    });
    return (
      texts ||
      (!novis && holds(value.name)) ||
      holds(value.cause) ||
      (value instanceof AggregateError && holds(value.errors)) ||
      (novis && holds(value.details))
    );
  };
  return holds(error);
}

/**
 * What a connection did on the network, for words that hold nothing of the
 * service's: how many answers it got, and the last one's host and status.
 */
export interface ServiceTrace {
  answered: number;
  last: { host: string; status: number } | null;
}

/**
 * A sync's or a connection test's view of its service: `context` as the
 * kind is given it, recording each answer in `trace` and each value the
 * kind tells of with `heldSecret` in `held`, so its errors can be cleaned
 * of those values and, where none of the service's words are kept, told in
 * Novi's words.
 */
export function watchService(context: SyncedContext): {
  context: SyncedContext;
  trace: ServiceTrace;
  held: string[];
} {
  const trace: ServiceTrace = { answered: 0, last: null };
  const held: string[] = [];
  return {
    trace,
    held,
    context: {
      ...context,
      async fetch(url, request) {
        const response = await context.fetch(url, request);
        trace.answered++;
        trace.last = { host: new URL(url).host, status: response.status };
        return response;
      },
      heldSecret(value) {
        // Each value once: a kind may name the same credentials before every request.
        if (typeof value === "string" && value !== "" && !held.includes(value)) held.push(value);
        context.heldSecret?.(value);
      },
    },
  };
}

/** What a failure was, in Novi's words only: what was being done, and the last answer it got. */
function inNovisWords(doing: string, trace: ServiceTrace | null): string {
  const got =
    trace === null || trace.last === null
      ? "Novi had no answer from the service."
      : `Novi's last request went to ${trace.last.host}, which answered ${trace.last.status}.`;
  return `${doing} ${got} ${NOT_KEPT}`;
}

/** The values of a form's secrets in `config`: what `withoutSecrets` takes out. */
export function secretsOf(form: FormSpec, config: FormValue): string[] {
  return secretKeys(form).flatMap((key) => {
    const value = config[key];
    return typeof value === "string" ? [value] : [];
  });
}

/** `value` with `withoutSecrets` applied to every string in it, the names of its entries too. */
function jsonWithoutSecrets(value: Json, secrets: readonly string[]): Json {
  if (typeof value === "string") return withoutSecrets(value, secrets);
  if (Array.isArray(value)) return value.map((item) => jsonWithoutSecrets(item, secrets));
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [
        withoutSecrets(key, secrets),
        jsonWithoutSecrets(item, secrets),
      ]),
    );
  }
  return value;
}

/**
 * An error a kind threw, as the server may show or log it: a `NoviError`
 * keeps its code, with `secrets` taken out of its message and details
 * (`withoutSecrets`); anything else becomes an `Error` whose message has
 * them taken out, and nothing more of it (no cause, whose text could hold
 * one). Where a secret is too short to take out (`keepsServiceWords`), the
 * message is Novi's words only: `doing` (what failed, as a sentence) and
 * the last answer `trace` saw, and only numbers of the details are kept.
 * Used on every error of a connection test and a sync, whatever the kind.
 */
export function errorWithoutSecrets(
  error: unknown,
  secrets: readonly string[],
  told: { doing: string; trace: ServiceTrace | null } = { doing: "It failed.", trace: null },
): Error {
  if (!keepsServiceWords(secrets)) {
    const numbers =
      isNoviError(error) && error.details !== undefined
        ? Object.fromEntries(
            Object.entries(error.details).filter(
              ([key, value]) => typeof value === "number" && !holdsSecret(key, secrets),
            ),
          )
        : {};
    return new NoviError(
      isNoviError(error) ? error.code : "datasource-unavailable",
      inNovisWords(told.doing, told.trace),
      Object.keys(numbers).length > 0 ? { details: numbers } : {},
    );
  }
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
  cleaned.name = error instanceof Error ? withoutSecrets(error.name, secrets) : "Error";
  return cleaned;
}
