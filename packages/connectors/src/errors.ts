import {
  type BaseType,
  type ExecutionFailure,
  executionFailureSchema,
  type Json,
  NoviError,
} from "@novi/core/engine";

import { engineText } from "./message.ts";

export { redact } from "./message.ts";

/** The engine stopped the work without a verdict on the statement or the data source. */
export abstract class EngineFailure extends NoviError {
  constructor(message: string) {
    super("query-failed", message);
  }
}

/** An interruption from outside the statement. */
export class EngineInterrupted extends EngineFailure {
  constructor() {
    super("This query was stopped. Run the question again.");
  }
}

/** An engine process ended, including while another statement was running beside this one. */
export class EngineRestarted extends EngineFailure {
  /** `message` where what was lost is no question's: it says what to do again. */
  constructor(
    message = "This data source’s engine was restarted. Run the question again. If it keeps happening, narrow the question or ask an administrator to check the memory of the engine and of the server.",
  ) {
    super(message);
  }
}

/** What another process needs to distinguish an engine failure from a rejected statement. */
export function executionFailure(error: NoviError): ExecutionFailure {
  const body = error.toBody();
  if (error instanceof EngineRestarted) return { ...body, engine: "restarted" };
  if (error instanceof EngineInterrupted) return { ...body, engine: "interrupted" };
  return body;
}

/** Restore the error type before any caller tries to diagnose the statement. */
export function readExecutionFailure(value: unknown): NoviError {
  const { engine, error } = executionFailureSchema.parse(value);
  if (engine === "restarted") return new EngineRestarted(error.message);
  if (engine === "interrupted") return new EngineInterrupted();
  return new NoviError(error.code, error.message, { details: error.details });
}

interface MessageOptions {
  code?: string | number | undefined;
  secrets?: readonly (string | undefined)[];
  bytes?: number | undefined;
}

/** The engine's part of any refusal, including ones with driver-specific advice. */
export function databaseDetails(
  message: string,
  options: MessageOptions = {},
): Record<string, Json> {
  const details: Record<string, Json> = {
    databaseMessage: engineText(message, options.secrets, options.bytes),
  };
  // The engine's own text too, whatever it calls a code.
  if (options.code !== undefined) {
    details.databaseCode = engineText(String(options.code), options.secrets);
  }
  return details;
}

/** The message of anything thrown, as text. */
export function messageOf(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (typeof error === "string") return error;
  return "Unknown error";
}

/** A property of an error object, if it is a string or a number. */
export function errorField(error: unknown, key: string): string | number | undefined {
  if (typeof error !== "object" || error === null) return undefined;
  const value = (error as Record<string, unknown>)[key];
  return typeof value === "string" || typeof value === "number" ? value : undefined;
}

/**
 * Where in its statement an engine says it failed: `at` counts from 1, in
 * characters (Unicode code points) or in bytes of the statement's UTF-8, as
 * the engine counts.
 */
export interface DatabasePosition {
  at: number;
  unit: "character" | "byte";
}

/**
 * A statement the data source refused or failed. The message says what to do;
 * the engine's own text goes in `details.databaseMessage`, which the server
 * shows only to people who may write native queries on the source. It may
 * hold values from the query, so it must not be logged. Where the engine
 * names a place in the statement, it goes in `details.databasePosition`
 * and `details.databasePositionUnit`, which the server turns into a place in
 * a SQL question's text for the same people.
 */
export function queryFailed(
  databaseMessage: string,
  options: MessageOptions & { position?: DatabasePosition | undefined } = {},
): NoviError {
  const details = databaseDetails(databaseMessage, options);
  const position = options.position;
  if (position && Number.isSafeInteger(position.at) && position.at >= 1) {
    details.databasePosition = position.at;
    details.databasePositionUnit = position.unit;
  }
  return new NoviError(
    "query-failed",
    "The data source could not run this query. Check the query, or ask someone who can see the database's own error.",
    { details },
  );
}

/**
 * A statement that computed a number past what the data source holds, in the
 * words the dialects have for it.
 */
export function numberOverflow(databaseMessage: string, options: MessageOptions = {}): NoviError {
  return new NoviError(
    "query-failed",
    "A number this question computes is past the largest the database holds. Leave out the largest values, or compute with smaller ones.",
    { details: databaseDetails(databaseMessage, options) },
  );
}

/**
 * A statement the data source could not finish within what it gives one
 * statement (its memory, or the disk its sorts may use): the same statement
 * fails the same way again, and only one that asks less of it can pass.
 * `message` says what to do; the engine's own text goes in
 * `details.databaseMessage`, as `queryFailed`'s does. The driver declares
 * the kind (`details.exhausted`), so the server can tell it from other
 * failures without knowing the engine (`isExhausted`).
 */
export function resourcesExhausted(
  message: string,
  databaseMessage?: string,
  options: MessageOptions = {},
): NoviError {
  const details = {
    exhausted: true,
    ...(databaseMessage === undefined ? {} : databaseDetails(databaseMessage, options)),
  };
  return new NoviError("query-failed", message, { details });
}

/** Whether a driver declared `error` a statement past what the source gives one (`resourcesExhausted`). */
export function isExhausted(error: unknown): boolean {
  return (
    error instanceof NoviError && error.code === "query-failed" && error.details?.exhausted === true
  );
}

/** A value of another kind than the type its column is declared with. */
export interface StrayValue {
  /** The column's place in the answer, from 0. */
  column: number;
  /** Its label, as the person's SQL gives it. */
  label: string;
  declared: BaseType;
  found: BaseType;
}

/**
 * The refusal of an answer to a person's own SQL (`RunRequest.byHand`) that
 * holds a stray value. The driver says which column and which kinds. The
 * server reads `details.strayValue`, and says it with the question's name
 * and what to do.
 */
export function strayValue(stray: StrayValue): NoviError {
  return new NoviError(
    "invalid-query",
    `Column ${stray.column + 1} of the answer holds a value that is not of its type.`,
    { details: { strayValue: { ...stray } } },
  );
}

/** The refusal for text that holds more than one statement. */
export function multipleStatements(): NoviError {
  return new NoviError(
    "invalid-query",
    "Run one statement at a time: this text holds more than one. Remove the extra statements, or the semicolon between them.",
  );
}

/** The refusal for a statement that would change data or the session. */
export function notReadOnly(what = "This statement"): NoviError {
  return new NoviError(
    "invalid-query",
    `${what} would change the data source or its settings. Novi only reads: write a SELECT query instead.`,
  );
}

/** The end of a listing of tables that was cancelled. */
export function listingCancelled(): NoviError {
  return new NoviError("query-cancelled", "Reading the tables was cancelled.");
}

/** The refusal for an empty statement. */
export function emptyStatement(): NoviError {
  return new NoviError("invalid-query", "There is no statement to run. Write a query first.");
}

/** A setting of the connection form that is missing or wrong. */
export function invalidSetting(message: string): NoviError {
  return new NoviError("invalid-request", message);
}

/**
 * A data source that cannot be reached or refuses to sign in. The library's
 * error is not attached as a cause: it can hold values from queries, which
 * must not reach logs.
 */
export function unavailable(
  message: string,
  secrets: readonly (string | undefined)[] = [],
  bytes?: number,
): NoviError {
  return new NoviError("datasource-unavailable", engineText(message, secrets, bytes));
}

/**
 * The message for a network failure reaching `where` (`host:port`), from the
 * error's `code`; undefined when the code is not a network one.
 */
export function networkMessage(error: unknown, where: string): string | undefined {
  switch (errorField(error, "code")) {
    case "ECONNREFUSED":
      return `Nothing accepted the connection at ${where}. Check the host and port, and that the database server is running.`;
    case "ETIMEDOUT":
    case "ENETUNREACH":
    case "EHOSTUNREACH":
      return `Novi could not reach ${where}. Check the host and port, and that a firewall lets Novi's server through.`;
    case "ECONNRESET":
    case "EPIPE":
      return `The connection to ${where} was closed by the other side. Check the port, and whether the server requires TLS.`;
    case "ENOTFOUND":
    case "EAI_AGAIN":
      return `Novi could not find the host in ${where}. Check its spelling.`;
    default:
      return undefined;
  }
}

/** The other way on from a certificate that cannot be verified, and what it gives up. */
const UNCHECKED =
  "choose “Encrypted, certificate not checked”: still encrypted, but anyone in the path could pose as the server.";

/** Shown when a server accepts no encrypted connections, which every engine starts by asking for. */
export const TLS_REFUSED =
  "The server does not accept encrypted connections. Turn TLS on at the server, or choose “Off (trusted networks only)”: passwords and data then cross the network in the clear.";

/**
 * The message for a TLS failure, from Node's certificate error codes;
 * undefined when the error is not about TLS.
 */
export function tlsMessage(error: unknown): string | undefined {
  const code = errorField(error, "code");
  switch (code) {
    case "DEPTH_ZERO_SELF_SIGNED_CERT":
    case "SELF_SIGNED_CERT_IN_CHAIN":
    case "UNABLE_TO_VERIFY_LEAF_SIGNATURE":
    case "UNABLE_TO_GET_ISSUER_CERT":
    case "UNABLE_TO_GET_ISSUER_CERT_LOCALLY":
      return `The server's certificate is not signed by an authority Novi trusts. Paste the certificate of the authority that signed it (CA certificate, under advanced options), or ${UNCHECKED}`;
    case "ERR_TLS_CERT_ALTNAME_INVALID":
      return `The server's certificate is for a different host name. Connect with the name on the certificate, or ${UNCHECKED}`;
    case "CERT_HAS_EXPIRED":
      return `The server's certificate has expired. Renew it on the database server, or ${UNCHECKED}`;
    // mysql2's, when the server offers no TLS.
    case "HANDSHAKE_NO_SSL_SUPPORT":
      return TLS_REFUSED;
    default:
      if (typeof code === "string" && code.startsWith("ERR_SSL_")) {
        return "The TLS connection failed. Check that the server accepts TLS, and the TLS setting here.";
      }
      return undefined;
  }
}
