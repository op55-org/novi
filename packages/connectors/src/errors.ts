import { type Json, NoviError } from "@novi/core";

/**
 * Error helpers every driver shares, so that a person sees the same kind of
 * message whatever the engine, and no secret leaves a driver in a message.
 */

/**
 * `text` with every occurrence of each secret replaced by `[hidden]`.
 * Secrets shorter than four characters are left alone: replacing them would
 * hide ordinary words and add nothing (a three-character password is not
 * protected by redaction).
 */
export function redact(text: string, secrets: readonly (string | null | undefined)[]): string {
  let result = text;
  for (const secret of secrets) {
    if (typeof secret !== "string" || secret.length < 4) continue;
    result = result.split(secret).join("[hidden]");
  }
  // Connection strings carry passwords between `:` and `@`.
  return result.replace(/(\b[a-z][a-z0-9+.-]*:\/\/[^:/@\s]+:)[^@\s]+@/gi, "$1[hidden]@");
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
  options: {
    code?: string | number | undefined;
    secrets?: readonly (string | undefined)[];
    position?: DatabasePosition | undefined;
  } = {},
): NoviError {
  const details: Record<string, Json> = {
    databaseMessage: redact(databaseMessage, options.secrets ?? []),
  };
  if (options.code !== undefined) details.databaseCode = String(options.code);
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
  options: { code?: string | number | undefined; secrets?: readonly (string | undefined)[] } = {},
): NoviError {
  const details: Record<string, Json> = { exhausted: true };
  if (databaseMessage !== undefined) {
    details.databaseMessage = redact(databaseMessage, options.secrets ?? []);
  }
  if (options.code !== undefined) details.databaseCode = String(options.code);
  return new NoviError("query-failed", message, { details });
}

/** Whether a driver declared `error` a statement past what the source gives one (`resourcesExhausted`). */
export function isExhausted(error: unknown): boolean {
  return (
    error instanceof NoviError && error.code === "query-failed" && error.details?.exhausted === true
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
export function unavailable(message: string): NoviError {
  return new NoviError("datasource-unavailable", message);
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
