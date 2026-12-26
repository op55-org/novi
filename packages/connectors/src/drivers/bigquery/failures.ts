import { NoviError } from "@novi/core";
import {
  type DatabasePosition,
  databaseDetails,
  EngineInterrupted,
  queryFailed,
  redact,
  resourcesExhausted,
  unavailable,
} from "../../errors.ts";
import { stoppedError } from "../../run-control.ts";
import { listOf, objectOf, textOf } from "./json.ts";

/**
 * What BigQuery refuses, in words for the person who asked: by the reason it
 * names (docs/error-messages, "Error table"), never by its words alone where
 * a reason decides. Its own words go apart, in the error's details, with
 * every secret removed.
 */

/** The reasons the reference lists (docs/error-messages, "Error table"), under the status each comes with. */
const REASONS: ReadonlySet<string> = new Set([
  // 400
  "badRequest",
  "billingTierLimitExceeded",
  "bytesBilledLimitExceeded",
  "invalid",
  "invalidQuery",
  "invalidUser",
  "jobBackendError",
  "jobInternalError",
  "jobRateLimitExceeded",
  "preconditionFailed",
  "required",
  "resourceInUse",
  "resourcesExceeded",
  "storageUnusable",
  "streamingDataUnavailable",
  "tableUnavailable",
  "timeout",
  "userOwnedResourceError",
  "vortexDataUnavailable",
  // 401 and 403
  "accessDenied",
  "apiLimitExceeded",
  "billingNotEnabled",
  "blocked",
  "policyViolation",
  "quotaExceeded",
  "rateLimitExceeded",
  "responseTooLarge",
  "termsOfServiceNotAccepted",
  "unauthenticated",
  // 404, 409, and 499
  "abortd",
  "duplicate",
  "notFound",
  "stopped",
  // 500 to 503
  "backendError",
  "internalError",
  "notImplemented",
]);

/**
 * The reasons a request is refused for before anything runs, under the
 * status the reference gives each: what is asked for is missing or not
 * allowed, or the statement is not one BigQuery runs. `invalidQuery` is
 * given for what fails while it runs too, but those causes are of statements
 * that write (conflicts between them), and a job that was started tells its
 * failure in its own resource (`status.errorResult`) and not in the answer
 * to `jobs.insert`.
 */
const BEFORE_START: Readonly<Record<number, ReadonlySet<string>>> = {
  400: new Set(["bytesBilledLimitExceeded", "invalid", "invalidQuery", "required"]),
  401: new Set(["unauthenticated"]),
  403: new Set([
    "accessDenied",
    "apiLimitExceeded",
    "billingNotEnabled",
    "blocked",
    "policyViolation",
    "quotaExceeded",
    "rateLimitExceeded",
    "termsOfServiceNotAccepted",
  ]),
  404: new Set(["notFound"]),
};

/**
 * A request BigQuery refused, or a job it says failed. Its message is the
 * service's own text, for `details.databaseMessage` and nowhere else; its
 * reason is one the reference lists, so it may be shown and logged.
 */
export class ServiceError extends Error {
  /** The HTTP status it was refused with. */
  readonly status: number;
  /** The reason BigQuery names (`accessDenied`); empty for none, and for one the reference does not list. */
  readonly reason: string;
  /** Whether it says that the request started nothing (`BEFORE_START`). */
  readonly beforeStart: boolean;
  /** Bytes of the whole answer, where the message is only its head. */
  readonly bytes: number | undefined;
  /** How long BigQuery asks to be left alone, in milliseconds, where it says. */
  readonly retryAfterMs: number | undefined;
  constructor(
    status: number,
    reason: string,
    message: string,
    more: { beforeStart: boolean; bytes?: number | undefined; retryAfterMs?: number | undefined },
  ) {
    super(message);
    this.status = status;
    this.beforeStart = more.beforeStart;
    this.reason = REASONS.has(reason) ? reason : "";
    this.bytes = more.bytes;
    this.retryAfterMs = more.retryAfterMs;
  }
}

/** Text with the characters a token is made of written plainly, where JSON wrote them by their number. */
const plainly = (text: string): string =>
  text
    .replace(/\\u([0-9a-f]{4})/gi, (written, code: string) => {
      const char = String.fromCharCode(Number.parseInt(code, 16));
      return /[\w.~+/=-]/.test(char) ? char : written;
    })
    .replaceAll("\\/", "/");

/**
 * A refusal's body: `{"error": {"code", "message", "errors": [{"reason"}]}}`.
 * Of one cut short, the message as far as it goes; of one that is not JSON,
 * its text. Only a whole one, of the status it came with and of reasons that
 * are each of `BEFORE_START`, says that nothing was started.
 */
export function readRefusal(
  status: number,
  text: string,
): { reason: string; message: string; beforeStart: boolean } {
  try {
    const error = objectOf(objectOf(JSON.parse(text)).error);
    const reasons = listOf(error.errors).map((each) => textOf(objectOf(each).reason) ?? "");
    const message = textOf(error.message);
    const beforeStart =
      error.code === status &&
      reasons.length > 0 &&
      reasons.every((reason) => BEFORE_START[status]?.has(reason) === true);
    if (message !== undefined) return { reason: reasons[0] ?? "", message, beforeStart };
  } catch {
    // Not JSON, or not all of it.
  }
  const reason = /"reason":\s*"(\w+)"/.exec(text)?.[1] ?? "";
  const begun = /"message":\s*("(?:[^"\\]|\\.)*)/.exec(text)?.[1];
  try {
    if (begun !== undefined)
      return { reason, message: String(JSON.parse(`${begun}"`)), beforeStart: false };
  } catch {
    // Cut within a character written by its number.
  }
  return { reason, message: plainly(text), beforeStart: false };
}

/** Whether BigQuery was asked for too much at once, or was not ready, so that the same request may go better later. */
export const isBusy = (error: unknown): boolean =>
  error instanceof ServiceError &&
  (error.status === 429 || error.status === 503 || error.reason === "rateLimitExceeded");

/** What the words of a refusal name. */
export interface FailureContext {
  /** The project statements run in and are billed to. */
  project: string;
  /** The most a statement may be billed for, in bytes. */
  mostBilled: number;
  /** The statement, for the place in it an error names. */
  text?: string | undefined;
  secrets: readonly string[];
}

const GIGABYTE = 2 ** 30;

/** Bytes as a person reads them, rounded up: `10 MB`, `1.5 GB`, `420 GB`, `12 TB`. */
export function readableBytes(bytes: number): string {
  const [size, unit] =
    bytes >= 1024 * GIGABYTE
      ? [bytes / (1024 * GIGABYTE), "TB"]
      : bytes >= GIGABYTE
        ? [bytes / GIGABYTE, "GB"]
        : [bytes / 2 ** 20, "MB"];
  const shown = size >= 10 ? Math.ceil(size).toString() : (Math.ceil(size * 10) / 10).toString();
  return `${shown} ${unit}`;
}

const NUMBER_OVERFLOW =
  "A number this question computes is past the largest the database holds. Leave out the largest values, or compute with smaller ones.";

/**
 * The place an error names, `[line:column]` counted from 1, as a place in
 * the statement: the column counts characters, a tab as far as the next
 * multiple of eight.
 */
export function placeIn(text: string, message: string): DatabasePosition | undefined {
  const named = /\bat \[(\d+):(\d+)\]/.exec(message);
  if (named === null) return undefined;
  const [line, column] = [Number(named[1]), Number(named[2])];
  const lines = text.split("\n");
  const target = lines[line - 1];
  if (target === undefined) return undefined;
  let at = 1;
  for (const before of lines.slice(0, line - 1)) at += [...before].length + 1;
  let shown = 1;
  for (const char of target) {
    if (shown >= column) break;
    shown = char === "\t" ? (Math.floor((shown - 1) / 8) + 1) * 8 + 1 : shown + 1;
    at += 1;
  }
  return { at, unit: "character" };
}

/** A column's name in a message, as BigQuery lets one be named: nothing longer, and no other sign. */
const COLUMN = /^[\p{L}_][\p{L}\p{M}\p{N}_ -]{0,299}$/u;

/**
 * A table that is read only with a filter on what it is kept in parts by.
 * The names are the service's words, so they are shown only where they can
 * be: the table's where the statement itself holds it, and a column's where
 * it is one. A secret is in neither.
 */
function partitionFilter(message: string, context: FailureContext): string | undefined {
  const named =
    /Cannot query over table '([^']+)' without a filter(?: over column\(s\) (.+?))? that can be used for partition elimination/.exec(
      message,
    );
  if (named === null) return undefined;
  const shown = (name: string) => redact(name, context.secrets) === name;
  // Its own name, without the project and the dataset before it (`shop.sales.orders`).
  const name = named[1]?.split(/[.:]/).at(-1) ?? "";
  const table =
    name !== "" && shown(name) && context.text?.includes(name)
      ? `The table “${name}”`
      : "A table this question reads";
  const columns = [...(named[2] ?? "").matchAll(/'([^']+)'/g)].map((match) => match[1] ?? "");
  const which =
    columns.length > 0 && columns.every((column) => COLUMN.test(column) && shown(column))
      ? columns.map((column) => `“${column}”`).join(" or ")
      : "the column it is kept in parts by, which its description names";
  return `${table} is read only with a filter on ${which}, so that BigQuery does not read all of it. Add one, such as the last 30 days.`;
}

/** What every error made of a refusal says of it apart: its text without secrets, and its reason. */
const optionsOf = (error: ServiceError, context: FailureContext) => ({
  secrets: context.secrets,
  code: error.reason || error.status || undefined,
  bytes: error.bytes,
});

/** A statement BigQuery refused or failed. */
export const statementFailure = (error: ServiceError, context: FailureContext): NoviError =>
  knownFailure(error, context) ??
  queryFailed(error.message, {
    ...optionsOf(error, context),
    position: context.text === undefined ? undefined : placeIn(context.text, error.message),
  });

/** A request of Novi's own that BigQuery refused: testing the connection, or listing its tables. */
export function sourceFailure(error: ServiceError, context: FailureContext): NoviError {
  const known = knownFailure(error, context);
  if (known === undefined) {
    return unavailable(`BigQuery refused this: ${error.message}`, context.secrets, error.bytes);
  }
  return new NoviError("datasource-unavailable", known.message, { details: known.details });
}

/** A refusal whose reason Novi knows, in words that say what to do. */
function knownFailure(error: ServiceError, context: FailureContext): NoviError | undefined {
  const { message, reason } = error;
  const options = optionsOf(error, context);
  const details = databaseDetails(message, options);
  const failed = (code: "query-failed" | "forbidden", words: string) =>
    new NoviError(code, words, { details });
  // A job's own reason is of one that was made and failed: only another job may go better.
  if (isBusy(error) || reason === "jobRateLimitExceeded") {
    return unavailable(
      "BigQuery is taking no more requests from this service account at the moment. Try again shortly.",
    );
  }
  // The job's own time limit, whichever reason it is given.
  if (/\bJob timed out\b/i.test(message)) return stoppedError("timeout");
  switch (reason) {
    case "accessDenied":
      if (/bigquery\.jobs\.create/.test(message)) {
        return failed(
          "forbidden",
          `The service account may not run queries in the project “${context.project}”. Grant it the role BigQuery Job User on that project.`,
        );
      }
      return failed(
        "forbidden",
        "The service account may not read this. Grant it the role BigQuery Data Viewer on the dataset, and access to any column or row BigQuery protects.",
      );
    case "bytesBilledLimitExceeded": {
      const needed = /(\d{6,}) or higher required/.exec(message)?.[1];
      // Its estimate is the most it may bill: of a clustered table it may read less
      // (docs/best-practices-costs, "Restrict the number of bytes billed per query").
      const most = needed === undefined ? "more" : `up to ${readableBytes(Number(needed))}`;
      return resourcesExhausted(
        `BigQuery estimates that this question reads ${most}, and one statement may read ${readableBytes(context.mostBilled)} here. It did not run it, and bills nothing for it. Filter it on a column its tables are kept in parts by, read fewer columns, or ask an administrator to raise the limit.`,
        message,
        options,
      );
    }
    case "resourcesExceeded":
    case "billingTierLimitExceeded":
      return resourcesExhausted(
        "BigQuery ran out of the memory or work it gives one statement. Narrow the question with filters, or group it into fewer rows. Medians and percentiles hold every value of a group at once.",
        message,
        options,
      );
    case "responseTooLarge":
      return resourcesExhausted(
        "This question's result, a step on the way to it, or one of its rows is larger than BigQuery allows. Leave out its largest columns, or narrow it with filters.",
        message,
        options,
      );
    case "quotaExceeded":
    case "apiLimitExceeded":
      return failed(
        "query-failed",
        `The project “${context.project}” has used up a quota of BigQuery's, perhaps the data it may read in a day. Try again later, or ask an administrator to look at the project's quotas.`,
      );
    case "billingNotEnabled":
      return unavailable(
        `Billing is not set up on the project “${context.project}”, which BigQuery needs to run this. Turn it on in Google Cloud, or choose another project to bill.`,
      );
    case "termsOfServiceNotAccepted":
      return unavailable(
        `Nobody has accepted Google Cloud's terms for the project “${context.project}”. Open the project in Google Cloud once, and accept them.`,
      );
    case "policyViolation":
      return failed(
        "forbidden",
        "A rule of the organization that owns this data keeps it from being read from here. Ask its administrator to allow this server or the service account.",
      );
    case "notFound":
      if (
        /Not found: Project|\bproject\b/i.test(message) &&
        !/\b(?:Dataset|Table)\b/.test(message)
      ) {
        return unavailable(
          `BigQuery finds no project “${context.project}”, or the service account may not see it. Check the project's id.`,
        );
      }
      return failed(
        "query-failed",
        "BigQuery does not find a table or a dataset this question reads. It may have been renamed or removed, or its dataset may be kept in another location than the others this question reads.",
      );
    case "stopped":
      // By someone at BigQuery: a run Novi stops ends with Novi's own words.
      return new EngineInterrupted();
    case "timeout":
      return stoppedError("timeout");
    default:
      break;
  }
  if (error.status === 401) {
    return unavailable(
      "BigQuery no longer takes the service account's sign-in. Check that the account and its key are still there, or make a new key.",
    );
  }
  if (
    error.status >= 500 ||
    reason === "backendError" ||
    reason === "internalError" ||
    reason === "jobBackendError" ||
    reason === "jobInternalError"
  ) {
    return unavailable("BigQuery could not answer just now. Try again in a moment.");
  }
  const filter = partitionFilter(message, context);
  if (filter !== undefined) return failed("query-failed", filter);
  if (/\boverflow\b|\bout of range\b|bad int64 value/i.test(message)) {
    return failed("query-failed", NUMBER_OVERFLOW);
  }
  return undefined;
}
