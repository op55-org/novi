import { z } from "zod";
import { listedIssues } from "./issues.ts";
import { type Json, jsonSchema } from "./types.ts";

/**
 * Why a request failed. Every error the API returns has one of these codes,
 * so clients branch on the code and show the message.
 */
export const ERROR_CODES = [
  /** No session, or it has expired. */
  "unauthenticated",
  /** Signed in, but not allowed. */
  "forbidden",
  "not-found",
  /** The request is malformed: `details.issues` lists what is wrong where. */
  "invalid-request",
  /** The entity changed since the client read it, or a unique name is taken. */
  "conflict",
  /** Too many attempts; `details.retryAfterSeconds` says when to try again. */
  "rate-limited",
  /** A query is not valid for its data source: an unknown column, a type mismatch. */
  "invalid-query",
  /** The data source refused or failed the statement. */
  "query-failed",
  /**
   * A question over several data sources is larger than the server allows:
   * its inputs hand more values to the step that combines them (`details`
   * is `combinedTooLargeSchema`), an input or the combining step needs more
   * than Novi gives one, or a download's answer more than one result may
   * hold. Refused, never cut.
   */
  "query-too-large",
  /** The statement ran longer than allowed, or was cancelled. */
  "query-timeout",
  "query-cancelled",
  /** The data source could not be reached or refused the credentials. */
  "datasource-unavailable",
  /** The data source or this installation does not support what was asked. */
  "unsupported",
  /** The server is starting, or cannot reach its own database. */
  "unavailable",
  "internal",
] as const;
export const errorCodeSchema = z.enum(ERROR_CODES);
export type ErrorCode = z.infer<typeof errorCodeSchema>;

const STATUS: Record<ErrorCode, number> = {
  unauthenticated: 401,
  forbidden: 403,
  "not-found": 404,
  "invalid-request": 400,
  conflict: 409,
  "rate-limited": 429,
  "invalid-query": 422,
  "query-failed": 422,
  "query-too-large": 422,
  "query-timeout": 504,
  "query-cancelled": 499,
  "datasource-unavailable": 502,
  unsupported: 501,
  unavailable: 503,
  internal: 500,
};

/** The body of every failed response. */
export const errorBodySchema = z.object({
  error: z.object({
    code: errorCodeSchema,
    /** Written for the person using the app: what went wrong and what to do. */
    message: z.string(),
    details: z.record(z.string(), jsonSchema).optional(),
  }),
});
export type ErrorBody = z.infer<typeof errorBodySchema>;

/** Private to engine pipes and sealed claims. The public error body carries no engine tag. */
export const executionFailureSchema = errorBodySchema.extend({
  engine: z.enum(["interrupted", "restarted"]).optional(),
});
/** A statement's failure, with its engine outcome preserved across processes. */
export type ExecutionFailure = z.infer<typeof executionFailureSchema>;

/** An error with a code, thrown anywhere in Novi and written to responses as an `ErrorBody`. */
export class NoviError extends Error {
  readonly code: ErrorCode;
  readonly details: Record<string, Json> | undefined;

  constructor(
    code: ErrorCode,
    message: string,
    options?: { details?: Record<string, Json>; cause?: unknown },
  ) {
    super(message, options?.cause === undefined ? undefined : { cause: options.cause });
    this.name = "NoviError";
    this.code = code;
    this.details = options?.details;
  }

  get status(): number {
    return STATUS[this.code];
  }

  toBody(): ErrorBody {
    return {
      error:
        this.details === undefined
          ? { code: this.code, message: this.message }
          : { code: this.code, message: this.message, details: this.details },
    };
  }
}

/**
 * What is wrong with a request, by path, as the `invalid-request` error
 * clients show beside each field: `details.issues` names each by its path
 * from the part it is in (`body.name`), as `listedIssues` bounds them.
 * `where` is that part (the body, the query, the params), left out when the
 * paths say it themselves. A schema's own error says what is wrong so.
 */
export function invalidRequest(
  error: { issues: readonly { path: readonly PropertyKey[]; message: string }[] },
  where?: string,
): NoviError {
  const issues = listedIssues(error.issues, { within: where });
  const first = issues[0];
  return new NoviError(
    "invalid-request",
    first
      ? `The request is not valid: ${first.message} (${first.path}).`
      : "The request is not valid.",
    { details: { issues } },
  );
}

/**
 * What a person reads when formulas built on each other are past what a
 * database plans, whether Novi counts so before it asks or the database says so.
 */
export const formulasTooDeep = (database: string): string =>
  `This question's formulas build on each other too deeply for ${database} to compute. Use fewer steps in one formula, or compute part of it in a custom column of a step before.`;

export const isNoviError = (value: unknown): value is NoviError => value instanceof NoviError;

export function httpStatus(code: ErrorCode): number {
  return STATUS[code];
}
