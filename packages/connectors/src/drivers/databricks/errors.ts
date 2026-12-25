import { NoviError } from "@novi/core";
import {
  type DatabasePosition,
  databaseDetails,
  numberOverflow,
  queryFailed,
  resourcesExhausted,
  unavailable,
} from "../../errors.ts";

/**
 * What a person is told of a failure at Databricks. A failure comes as the
 * refusal of a request (an HTTP status, and `error_code` and `message` in
 * its body) or as the end of a statement (`status.state` `FAILED`, answered
 * with HTTP 200). Databricks says its message texts change between releases
 * and its error conditions and SQLSTATEs do not ("Error handling in
 * Databricks"), so what a failure is is read from those; its own text goes
 * in the error's details, with every credential Novi sent removed, from what
 * it calls a code as well (`databaseDetails`). A name or a code is kept only
 * where it is written as one: anything else in its place is text nobody has
 * read.
 */

/** A code as the service writes its own (`BAD_REQUEST`); empty for anything else in its place. */
const codeOf = (code: string): string => (/^[A-Z][A-Z0-9_]{0,63}$/.test(code) ? code : "");

/** The service's codes for a workspace that answers later. */
const AWAY_CODES = new Set([
  "TEMPORARILY_UNAVAILABLE",
  "SERVICE_UNDER_MAINTENANCE",
  "WORKSPACE_TEMPORARILY_UNAVAILABLE",
]);

/**
 * The codes of a request that was refused, each with the one HTTP status it
 * has ("Errors", in the API's reference; the last two in the reference of
 * Databricks' own clients). What the reference says may have been done all
 * the same is not among them: `INTERNAL_ERROR`, `DEADLINE_EXCEEDED`,
 * `ABORTED`, and `TEMPORARILY_UNAVAILABLE`, after which what is not safe to
 * repeat "can apply twice".
 */
const REFUSALS: ReadonlyMap<string, number> = new Map([
  ["INVALID_PARAMETER_VALUE", 400],
  ["BAD_REQUEST", 400],
  ["PERMISSION_DENIED", 403],
  ["NOT_FOUND", 404],
  ["ENDPOINT_NOT_FOUND", 404],
  ["RESOURCE_EXHAUSTED", 429],
  ["RESOURCE_DOES_NOT_EXIST", 404],
  ["REQUEST_LIMIT_EXCEEDED", 429],
]);

/** The codes a sign-in refuses with ("The OAuth 2.0 Authorization Framework", section 5.2). */
const SIGN_IN_CODES = new Set([
  "invalid_request",
  "invalid_client",
  "invalid_grant",
  "unauthorized_client",
  "unsupported_grant_type",
  "invalid_scope",
]);

/** A request the workspace refused: its status, and the error it wrote. */
export class RefusedRequest extends Error {
  readonly status: number;
  /** The service's name for it (`RESOURCE_DOES_NOT_EXIST`); empty where it gave none. */
  readonly code: string;
  /**
   * Whether it was the sign-in that was refused. It was sent the secret
   * itself, so its answer says only what kind of refusal it is, by its
   * status and by a code a sign-in is refused with: none of its text goes on
   * to anybody.
   */
  readonly signingIn: boolean;
  /** How long it asks to wait before another request, in milliseconds; null where it does not say. */
  readonly waitMs: number | null;
  /** Whether it was to read a statement started before, not to start one. */
  readonly reading: boolean;
  /**
   * Whether it says that what was asked was not done. Only the API's own
   * error does, where its `error_code` is one the reference has for a
   * refusal, under the status it has there; and a 401 from anybody, by what
   * it means: a request with no credentials that count "has not been
   * applied" (RFC 9110). A server in between may write anything else after
   * the API took the request in and its answer was lost, or was not let
   * through, and a code nobody knows says nothing either.
   */
  readonly declined: boolean;
  /** The bytes of the whole body, where the message is only its head. */
  readonly bytes: number | undefined;
  constructor(refusal: {
    status: number;
    reading?: boolean;
    signingIn?: boolean;
    /** Whether `code` is the API's own `error_code`. */
    own?: boolean;
    code?: string | undefined;
    message: string;
    waitMs?: number | null;
    bytes?: number | undefined;
  }) {
    super(refusal.message);
    this.name = "RefusedRequest";
    this.status = refusal.status;
    this.signingIn = refusal.signingIn ?? false;
    const { code = "" } = refusal;
    if (this.signingIn) this.code = SIGN_IN_CODES.has(code) ? code : "";
    else this.code = codeOf(code);
    this.declined =
      this.status === 401 || (refusal.own === true && REFUSALS.get(this.code) === this.status);
    this.reading = refusal.reading ?? false;
    this.waitMs = refusal.waitMs ?? null;
    this.bytes = refusal.bytes;
  }
}

/** Every state a statement has ("Statement Execution API", `status.state`). */
export const STATES = ["PENDING", "RUNNING", "SUCCEEDED", "FAILED", "CANCELED", "CLOSED"] as const;
export type State = (typeof STATES)[number];

/** A statement that ended without a result: what the service says of it. */
export class FailedStatement extends Error {
  /** `FAILED`, `CANCELED`, or `CLOSED`. */
  readonly state: State;
  readonly code: string;
  readonly sqlState: string | undefined;
  constructor(failure: { state: State; code: string; sqlState: string | null; message: string }) {
    super(failure.message);
    this.name = "FailedStatement";
    this.state = failure.state;
    this.code = codeOf(failure.code);
    // Where the answer does not have it apart, the message ends with it.
    this.sqlState = /^[0-9A-Z]{5}$/.test(failure.sqlState ?? "")
      ? (failure.sqlState as string)
      : /\bSQLSTATE: ([0-9A-Z]{5})\b/.exec(failure.message)?.[1];
  }
}

/** How Novi signs in, as its errors name it. */
export type SignIn = "token" | "principal";

const BUSY =
  "Databricks is too busy to take this query: it has as many requests, or queries waiting for the warehouse, as it allows. Try again in a moment.";
const AWAY =
  "This Databricks workspace is not available at the moment. Try again in a few minutes.";

/** A refused request as a person is told of it. */
export function requestError(
  error: RefusedRequest,
  signIn: SignIn,
  secrets: readonly (string | undefined)[],
): NoviError {
  const { status, code, message, bytes, signingIn } = error;
  const details = signingIn
    ? { details: { databaseCode: code || String(status) } }
    : { details: databaseDetails(message, { code: code || status, secrets, bytes }) };
  const refused = (text: string) => new NoviError("datasource-unavailable", text, details);
  if (status >= 300 && status < 400) {
    return refused(
      "This address answered with a redirect, which Novi does not follow. Enter the workspace's own address, such as dbc-a1b2c3d4-e5f6.cloud.databricks.com.",
    );
  }
  if (/\bIP\b.*\b(?:ACL|access list|blocked)\b/i.test(message)) {
    return refused(
      "The workspace's IP access list does not let Novi's server in. Ask the workspace's administrator to add its address.",
    );
  }
  const unsigned = status === 401 || status === 403;
  // An account that started a statement may read it, so what it lacks to read one is the scope.
  if (
    code === "invalid_scope" ||
    (unsigned && /\bscopes?\b/i.test(message)) ||
    (status === 403 && error.reading)
  ) {
    return refused(
      `The ${signIn === "token" ? "access token" : "service principal's secret"} does not have the API scope Novi needs. Make one with the scope “sql” at full access: “Restricted query” may start a query, and may not read its result.`,
    );
  }
  // A sign-in's refusal of what it was sent is 400 or 401 ("The OAuth 2.0 Authorization Framework").
  if (status === 401 || (signingIn && (status === 400 || status === 403))) {
    return refused(
      signIn === "token"
        ? "Databricks refused the access token. It may have expired, been revoked, or be another workspace's: make a new one in this workspace."
        : "Databricks refused the service principal. Check its client ID and secret, that the secret has not expired, and that the service principal was added to this workspace.",
    );
  }
  if (signingIn && status < 500 && status !== 429) {
    return refused(
      "This address did not answer a sign-in as a Databricks workspace does. Check the workspace's address.",
    );
  }
  if (status === 403) {
    return refused(
      "The account Novi signs in with may not use this SQL warehouse. Ask the workspace's administrator to give it the “Can use” permission on the warehouse, and access to Databricks SQL.",
    );
  }
  if (error.reading && status === 404) {
    return refused("Databricks no longer has this query. Run the question again.");
  }
  if (status === 404 || code === "RESOURCE_DOES_NOT_EXIST") {
    return refused(
      "There is no such SQL warehouse in this workspace. Check the workspace's address and the warehouse's ID, which is the last part of its HTTP path.",
    );
  }
  if (status === 429 || code === "RESOURCE_EXHAUSTED") return refused(BUSY);
  if (status === 503 || AWAY_CODES.has(code)) return refused(AWAY);
  if (status === 400 && /\bwarehouse\b|\bendpoint\b/i.test(message)) {
    return refused(
      "Databricks could not use this SQL warehouse. Check the warehouse's ID, which is the last part of its HTTP path, and that the warehouse was not deleted.",
    );
  }
  if (status >= 500) {
    return refused(
      "Databricks failed to answer. Try again; if it keeps failing, ask the workspace's administrator.",
    );
  }
  return queryFailed(message, { code: code || status, secrets, bytes });
}

/** The conditions of a number past what its type holds, whose SQLSTATE is `22003`. */
const OVERFLOWS = new Set([
  "ARITHMETIC_OVERFLOW",
  "BINARY_ARITHMETIC_OVERFLOW",
  "INTERVAL_ARITHMETIC_OVERFLOW",
  "CAST_OVERFLOW",
  "NUMERIC_VALUE_OUT_OF_RANGE",
  "DECIMAL_PRECISION_EXCEEDS_MAX_PRECISION",
]);
/** The same said by a statement of Novi's, where the warehouse would have made the number missing. */
const RAISED_OVERFLOW = /^\s*\[USER_RAISED_EXCEPTION\]\s*ARITHMETIC_OVERFLOW\b/;

/** A failed statement as a person is told of it; `position` finds the place its message names. */
export function statementError(
  error: FailedStatement,
  secrets: readonly (string | undefined)[],
  position?: (message: string) => DatabasePosition | undefined,
): NoviError {
  const { state, code, sqlState, message } = error;
  const named = { code: sqlState ?? (code || state), secrets };
  const details = { details: databaseDetails(message, named) };
  /** The error's condition, which begins the message: `TABLE_OR_VIEW_NOT_FOUND`. */
  const condition = /^\s*\[([A-Z0-9_]+)/.exec(message)?.[1] ?? "";
  if (state === "CANCELED") {
    return new NoviError(
      "query-cancelled",
      "Databricks stopped the query before it finished: someone cancelled it there, or the warehouse was stopped. Try again; if it keeps happening, ask the workspace's administrator.",
      details,
    );
  }
  if (state === "CLOSED") {
    return new NoviError(
      "query-failed",
      "Databricks no longer has this query's result. Run the question again.",
      details,
    );
  }
  if (code === "DEADLINE_EXCEEDED" || /\bSTATEMENT_TIMEOUT\b/i.test(message)) {
    return new NoviError(
      "query-cancelled",
      "Databricks stopped the query: it ran past the warehouse's own time limit. Narrow it with filters, or ask the workspace's administrator to raise the limit.",
      details,
    );
  }
  if (sqlState === "22003" || OVERFLOWS.has(condition) || RAISED_OVERFLOW.test(message)) {
    return numberOverflow(message, named);
  }
  if (condition === "OP_NOT_SUPPORTED_READ_ONLY" || sqlState === "42KD1") {
    return new NoviError(
      "forbidden",
      "This query does something the credentials Novi signs in with may not: their API scope only reads tables. It may be writing, or using a function defined in Unity Catalog.",
      details,
    );
  }
  if (
    sqlState === "42501" ||
    condition === "INSUFFICIENT_PERMISSIONS" ||
    condition === "PERMISSION_DENIED"
  ) {
    return new NoviError(
      "forbidden",
      "The account Novi signs in with may not read this. Ask the workspace's administrator to grant it SELECT on the table or view, and USE CATALOG and USE SCHEMA on where it is.",
      details,
    );
  }
  if (condition.startsWith("NO_SUCH_CATALOG") || condition === "CATALOG_NOT_FOUND") {
    return new NoviError(
      "query-failed",
      "This query reads a catalog that is not in this workspace, or that the account Novi signs in with may not see. Check its name, and ask the workspace's administrator to grant USE CATALOG on it.",
      details,
    );
  }
  if (/inline byte limit|\binline\b.*\bexceed/i.test(message)) {
    return resourcesExhausted(
      "This result is larger than Databricks hands over through the workspace. Narrow the question with filters or group it into fewer rows, or let results come from cloud storage in the data source's settings.",
      message,
      named,
    );
  }
  if (/out ?of ?memory|maxResultSize/i.test(message)) {
    return resourcesExhausted(
      "The warehouse ran out of memory for this query. Narrow the question with filters, or group it into fewer rows.",
      message,
      named,
    );
  }
  if (code === "RESOURCE_EXHAUSTED") return new NoviError("datasource-unavailable", BUSY, details);
  if (AWAY_CODES.has(code)) return new NoviError("datasource-unavailable", AWAY, details);
  if (code === "UNAUTHENTICATED") {
    return unavailable(
      "Databricks no longer accepts Novi's sign-in. Test the data source's connection.",
    );
  }
  return queryFailed(message, { ...named, position: position?.(message) });
}

/** The error that ends rows the service stopped sending before their end. */
export const endedEarly = (): NoviError =>
  new NoviError(
    "query-failed",
    "Databricks stopped sending this result before its end. Run the question again.",
  );

/**
 * The error for an answer about another statement than the one asked about,
 * or for a part of a result that is not the one asked for: its rows would
 * pass for the question's.
 */
export const mismatched = (): NoviError =>
  new NoviError(
    "query-failed",
    "Databricks answered with rows that are not this query's, so Novi did not use them. Run the question again.",
  );

/** The error for a `TIMESTAMP` written without its offset, by which nobody can tell which instant it is. */
export const zoneless = (): NoviError =>
  new NoviError(
    "unsupported",
    "Databricks wrote a time in this result without its offset from UTC, so Novi cannot tell which instant it is. Select it as text that says its offset, such as date_format(…, \"yyyy-MM-dd'T'HH:mm:ssXXX\"), or build the question without SQL.",
  );

/** The error for an answer that is not what the API documents. */
export const unreadable = (): NoviError =>
  new NoviError(
    "query-failed",
    "Databricks sent an answer Novi cannot read. Check the workspace's address; if questions worked before, the service may have changed.",
  );
