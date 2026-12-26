import type { Json } from "@novi/core";
import { NoviError } from "@novi/core/engine";
import {
  databaseDetails,
  messageOf,
  networkMessage,
  queryFailed,
  resourcesExhausted,
  tlsMessage,
  unavailable,
} from "../../errors.ts";
import { UnreadableAnswer } from "../../json-rows.ts";
import { positionIn } from "../trino-family/position.ts";
import { TrinoFailure, TrinoRefusal } from "./answer.ts";

/** What the words of a failure need of the data source it happened on. */
export interface TrinoPlace {
  host: string;
  port: number;
  catalog: string;
  /** What no message may hold: the password or token. */
  secrets: readonly (string | undefined)[];
}

/** The refusal of what Trino keeps from the account, on which nothing but a grant helps. */
const forbidden = (message: string, details: Record<string, Json>): NoviError =>
  new NoviError("forbidden", message, { details });

/**
 * Maps a failure to a `NoviError` a person can act on, with secrets removed.
 * `statement` is the text a failure's place counts in, where Trino was sent
 * that text itself and not a string holding it.
 */
export function trinoError(error: unknown, place: TrinoPlace, statement?: string): unknown {
  if (error instanceof NoviError) return error;
  if (error instanceof TrinoFailure) return failed(error, place, statement);
  if (error instanceof TrinoRefusal) return refused(error, place);
  if (error instanceof UnreadableAnswer) {
    return unavailable(
      "The server did not answer as Trino does. Check the host and port: they are the coordinator's, or those of a load balancer that passes everything on to it.",
    );
  }
  const message = messageOf(error);
  // An answer cut short, which has the code of a connection that was never answered.
  if (/^aborted$|premature close/i.test(message)) {
    return new NoviError(
      "query-failed",
      "Trino's connection closed before the end of this result. Try again; if it keeps happening, check what stands between Novi's server and Trino.",
    );
  }
  const where = `${place.host}:${place.port}`;
  const known = networkMessage(error, where) ?? tlsMessage(error);
  if (known !== undefined) return unavailable(known);
  if (/wrong version number|EPROTO|packet length too long/i.test(message)) {
    return unavailable(
      "The server did not answer over TLS. Check the port and the encryption setting: Trino serves plain HTTP on a port of its own (8080 unless it says otherwise).",
    );
  }
  return unavailable(`Novi could not use Trino: ${message}`, place.secrets);
}

/** A request answered with a status that is no answer of the protocol. */
function refused(error: TrinoRefusal, place: TrinoPlace): NoviError {
  const { status, message } = error;
  if (status >= 300 && status < 400) {
    return unavailable(
      "The server sent Novi on to another address, which Novi does not follow with a password or token. Enter the address Trino itself answers at.",
    );
  }
  switch (status) {
    case 401:
      return unavailable(
        "Trino refused to sign in. Check how Novi signs in, the user name, and the password or token.",
      );
    case 403:
      return unavailable(
        /over HTTP|not secure|insecure/i.test(message)
          ? "Trino takes this sign-in over TLS only. Choose an encrypted connection and the port Trino serves it on."
          : "Trino signed the account in and then refused it. Ask its administrator to let it run queries.",
      );
    case 404:
    case 405:
      return unavailable(
        "This server does not answer Trino's client protocol. Check the host and port: they are the coordinator's.",
      );
    case 410:
      return new NoviError(
        "query-failed",
        "Trino no longer has the rest of this result. Run the question again.",
      );
    case 429:
      return unavailable(
        error.wait === null
          ? "Trino is taking no more queries at the moment. Try again in a while."
          : `Trino is taking no more queries at the moment, and asks to wait ${Math.ceil(error.wait)} seconds. Try again then.`,
      );
    case 502:
    case 503:
    case 504:
      return unavailable(
        "Trino did not answer: the load balancer or proxy in front of it says it is not there. Check that the coordinator is running.",
      );
    default:
      return unavailable(
        `Trino refused the request (status ${status})${message === "" ? "." : `: ${message}`}`,
        place.secrets,
        error.bytes,
      );
  }
}

/** A statement Trino failed, by its error's name. */
function failed(error: TrinoFailure, place: TrinoPlace, statement: string | undefined): NoviError {
  const { errorName: name, message } = error;
  const options = { secrets: place.secrets, code: name === "" ? undefined : name };
  const details = databaseDetails(message, options);
  switch (name) {
    case "PERMISSION_DENIED":
      return /session property/i.test(message)
        ? forbidden(
            "The account Novi signs in with may not set query_max_run_time or query_max_scan_physical_bytes, with which Novi bounds every query. Ask Trino's administrator to let it set both.",
            details,
          )
        : forbidden(
            "The account Novi signs in with may not read this. Ask Trino's administrator to grant it.",
            details,
          );
    case "CATALOG_NOT_FOUND":
      return unavailable(
        `There is no catalog named "${place.catalog}" on this Trino server, or this account may not see it. Check the catalog.`,
      );
    case "CATALOG_NOT_AVAILABLE":
    case "CATALOG_UNAVAILABLE":
      return unavailable(
        `Trino cannot reach what the catalog "${place.catalog}" reads at the moment. Try again; if it lasts, ask Trino's administrator to check the catalog.`,
      );
    case "EXCEEDED_SCAN_LIMIT":
      return new NoviError(
        "query-failed",
        "This query reads more data than this data source allows. Narrow it with filters, or ask an administrator to raise the limit.",
        { details },
      );
    case "EXCEEDED_TIME_LIMIT":
    case "EXCEEDED_CPU_LIMIT":
      return new NoviError(
        "query-timeout",
        "Trino stopped this query at a time limit of its own. Narrow it with filters, or ask Trino's administrator to raise the limit.",
        { details },
      );
    case "EXCEEDED_GLOBAL_MEMORY_LIMIT":
    case "EXCEEDED_LOCAL_MEMORY_LIMIT":
    case "EXCEEDED_SPILL_LIMIT":
    case "EXCEEDED_FUNCTION_MEMORY_LIMIT":
    case "EXCEEDED_OUTPUT_LIMIT":
    case "GENERIC_INSUFFICIENT_RESOURCES":
    case "OUT_OF_SPILL_SPACE":
    case "QUERY_HAS_TOO_MANY_STAGES":
    case "QUERY_PLAN_TOO_LARGE":
    case "QUERY_EXCEEDED_COMPILER_LIMIT":
      return resourcesExhausted(
        "Trino ran out of the resources it gives one query. Narrow the question with filters, or group it into fewer rows.",
        message,
        options,
      );
    case "CLUSTER_OUT_OF_MEMORY":
    case "ADMINISTRATIVELY_PREEMPTED":
    case "QUERY_QUEUE_FULL":
      return unavailable("Trino has no room for this query at the moment. Try again in a while.");
    case "SERVER_STARTING_UP":
    case "NO_NODES_AVAILABLE":
      return unavailable("Trino is starting up. Try again in a moment.");
    case "SERVER_SHUTTING_DOWN":
      return unavailable("Trino is shutting down. Try again once it is back.");
    case "QUERY_TEXT_TOO_LARGE":
      return new NoviError(
        "query-failed",
        "This query is longer than Trino takes. Use fewer values in its filters, or ask Trino's administrator to raise query.max-length.",
        { details },
      );
    case "USER_CANCELED":
    case "ADMINISTRATIVELY_KILLED":
      return new NoviError(
        "query-failed",
        "This query was stopped in Trino, by its administrator or a rule there. Ask them why before running it again.",
        { details },
      );
    case "ABANDONED_QUERY":
      return new NoviError(
        "query-failed",
        "Trino ended this query because its result was not read for some minutes. Run it again, or narrow it with filters.",
        { details },
      );
    case "QUERY_REJECTED":
      // A Hive or Delta table that asks for one (`query-partition-filter-required`).
      if (/partition/i.test(message)) {
        return new NoviError(
          "query-failed",
          "This table is read only with a filter on a column it is partitioned by. Add a filter on one of them, usually its date.",
          { details },
        );
      }
      break;
  }
  if (error.errorType === "INSUFFICIENT_RESOURCES") {
    return resourcesExhausted(
      "Trino ran out of the resources it gives one query. Narrow the question with filters, or group it into fewer rows.",
      message,
      options,
    );
  }
  const position =
    statement !== undefined && error.line !== undefined && error.column !== undefined
      ? positionIn(statement, error.line, error.column)
      : undefined;
  return queryFailed(message, { ...options, position });
}
