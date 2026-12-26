import { NoviError } from "@novi/core/engine";
import { signingProblem } from "../../aws/errors.ts";
import {
  type DatabasePosition,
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
import { AthenaFailure, AthenaRefusal, AthenaSilence } from "./answer.ts";

/** What the words of a failure need of the data source it happened on. */
export interface AthenaSource {
  host: string;
  port: number;
  region: string;
  catalog: string;
  workgroup: string;
  /** What no message may hold: the access key and the session token. */
  secrets: readonly (string | undefined)[];
}

const GUIDE = "Novi's documentation lists the permissions it needs.";

/** The error for a query past what the data source lets one read. */
export const readsTooMuch = (): NoviError =>
  new NoviError(
    "query-failed",
    "This query reads more data than this data source allows. Narrow it with filters, or ask an administrator to raise the limit.",
  );

/**
 * Maps a failure to a `NoviError` a person can act on, with secrets
 * removed. `statement` is the text of a query a person may have written, in
 * which a failure's place is told.
 */
export function athenaError(error: unknown, source: AthenaSource, statement?: string): unknown {
  if (error instanceof NoviError) return error;
  if (error instanceof AthenaFailure) return failed(error, source, statement);
  if (error instanceof AthenaRefusal) return refused(error, source, statement);
  if (error instanceof UnreadableAnswer) {
    return unavailable(
      `Novi could not read what was answered for Athena: ${error.message} Check the endpoint, if one is set.`,
    );
  }
  const message = messageOf(error);
  if (error instanceof AthenaSilence) {
    return unavailable(
      `${message}. Check that Novi's server can reach ${source.host}, and try again.`,
    );
  }
  // An answer cut short, which has the code of a connection that was never answered.
  if (/^aborted$|premature close/i.test(message)) {
    return new NoviError(
      "query-failed",
      "The connection to Athena closed before the end of this result. Try again; if it keeps happening, check what stands between Novi's server and AWS.",
    );
  }
  const where = `${source.host}:${source.port}`;
  const known = networkMessage(error, where) ?? tlsMessage(error);
  if (known !== undefined) return unavailable(known);
  return unavailable(`Novi could not use Athena: ${message}`, source.secrets);
}

/** Where a message says that a statement went wrong (`line 1:15: …`). */
function placeIn(message: string, statement: string | undefined): DatabasePosition | undefined {
  const [, line, column] = /\bline (\d+):(\d+)/.exec(message) ?? [];
  return statement === undefined || line === undefined || column === undefined
    ? undefined
    : positionIn(statement, Number(line), Number(column));
}

/** Words for a missing permission: what AWS or Athena said names whose, and on what. */
const notAllowed =
  /not authorized|access ?denied|insufficient permissions?|Lake Formation permission/i;

/** Whether a refusal says that the access key may not do or read what it asked for. */
export const isForbidden = ({ type, message }: AthenaRefusal): boolean =>
  type === "AccessDeniedException" ||
  type === "NotAuthorized" ||
  (type === "MetadataException" && notAllowed.test(message));

function refused(
  error: AthenaRefusal,
  source: AthenaSource,
  statement: string | undefined,
): NoviError {
  const { status, type, message, operation, bytes } = error;
  const { secrets, region, catalog, workgroup } = source;
  const options = { secrets, code: type === "" ? undefined : type, bytes };
  const details = databaseDetails(message, options);
  if (status >= 300 && status < 400) {
    return unavailable(
      "The endpoint sent Novi on to another address, which Novi does not follow. Enter the address Athena itself answers at, or leave the endpoint empty.",
    );
  }
  if (type === "InvalidSignatureException" && /expired|not yet current/i.test(message)) {
    return unavailable(
      "AWS refused the time of Novi's request. Check that the clock of Novi's server is right.",
    );
  }
  const signing = signingProblem(type);
  if (signing !== undefined) return unavailable(signing);
  if (isForbidden(error)) {
    return new NoviError(
      "forbidden",
      type === "MetadataException"
        ? `The access key may not read the data catalog "${catalog}". Ask whoever manages the AWS account to allow it in AWS Glue or Lake Formation; ${GUIDE}`
        : `The access key may not do this in Athena (athena:${operation}). Ask whoever manages the AWS account to allow it; ${GUIDE}`,
      { details },
    );
  }
  switch (type) {
    case "OptInRequired":
      return unavailable(
        `The AWS account does not have Athena in ${region}. Turn the region on for the account, or choose another.`,
      );
    case "ThrottlingException":
    case "RequestLimitExceeded":
      return unavailable(
        "AWS is taking no more of the account's requests to Athena at the moment. Try again in a while.",
      );
    case "TooManyRequestsException":
      return unavailable(
        "The AWS account runs as many Athena queries as it may at once. Try again in a while, or ask for a higher quota (Active DML queries).",
      );
    case "UnknownOperationException":
      return unavailable(
        "The endpoint does not answer Athena's API. Check it, or leave it empty for the region's own.",
      );
    case "MetadataException":
      return new NoviError(
        "datasource-unavailable",
        `Athena could not read the data catalog "${catalog}". Check that it is there in ${region}, and what it stands for.`,
        { details },
      );
  }
  if (status >= 500) {
    return unavailable(
      `Athena did not answer (status ${status}). Try again; AWS says how its services are at health.aws.amazon.com.`,
    );
  }
  if (operation === "GetWorkGroup" && type === "InvalidRequestException") {
    return new NoviError(
      "datasource-unavailable",
      `There is no workgroup named "${workgroup}" in ${region} that this access key may use. Check the workgroup and the region.`,
      { details },
    );
  }
  if (/^List(?:Databases|TableMetadata)$/.test(operation) && type === "InvalidRequestException") {
    return new NoviError(
      "datasource-unavailable",
      `There is no data catalog named "${catalog}" in ${region} that this access key may read. Check the catalog and the region.`,
      { details },
    );
  }
  if (operation === "StartQueryExecution" && type === "InvalidRequestException") {
    if (/output (?:location|bucket)/i.test(message)) return noOutput(details);
    if (/work ?group/i.test(message)) {
      return new NoviError(
        "datasource-unavailable",
        `Athena takes no queries in the workgroup "${workgroup}". Check that it is there and turned on.`,
        { details },
      );
    }
    return queryFailed(message, { ...options, position: placeIn(message, statement) });
  }
  return unavailable(
    `Athena refused the request (${type || `status ${status}`})${message === "" ? "." : `: ${message}`}`,
    secrets,
    bytes,
  );
}

/** The error for a result that has nowhere to go. */
export const noOutput = (details?: NoviError["details"]): NoviError =>
  new NoviError(
    "datasource-unavailable",
    "Athena has nowhere to write its results, or may not write there. Set a query result location in the workgroup, or fill in where results are written, as an S3 address the access key may write to.",
    details === undefined ? {} : { details },
  );

/** A query Athena failed or cancelled, by its number in "Athena error catalog". */
function failed(
  error: AthenaFailure,
  { secrets }: AthenaSource,
  statement: string | undefined,
): NoviError {
  const { state, message, errorType: type } = error;
  const options = { secrets, code: type ?? undefined };
  const details = databaseDetails(message, options);
  const failure = (words: string) => new NoviError("query-failed", words, { details });
  if (state === "CANCELLED") {
    return failure(
      "Athena stopped this query: it read more than its workgroup lets one query read, or someone stopped it there. Narrow it with filters, or ask whoever manages the workgroup.",
    );
  }
  // The result could not be written, for want of a place or a permission.
  if (type === 238 || type === 401 || type === 402) return noOutput(details);
  // Glue's, Lake Formation's, and Amazon S3's refusals come as failures of the query that met them.
  if (type === 1500 || type === 1501 || notAllowed.test(message)) {
    return new NoviError(
      "forbidden",
      `The access key may not read this. Ask whoever manages the AWS account to allow it in AWS Glue or Lake Formation, and in Amazon S3 where the table's files are; ${GUIDE}`,
      { details },
    );
  }
  if (type === null) {
    return queryFailed(message, { ...options, position: placeIn(message, statement) });
  }
  if ((type >= 0 && type <= 8) || type === 1602) {
    return resourcesExhausted(
      "Athena ran out of the resources it gives one query. Narrow the question with filters, or group it into fewer rows.",
      message,
      options,
    );
  }
  switch (type) {
    case 206:
    case 210:
      return new NoviError(
        "query-timeout",
        "Athena stopped this query at the account's own time limit (DML query timeout). Narrow it with filters, or ask for a higher quota.",
        { details },
      );
    case 1400:
    case 1401:
    case 1403:
    case 1404:
    case 1405:
    case 1406:
      return failure(
        "AWS slowed this query's reads down until it failed. Try again in a while; a table of many small files or partitions fails so most often.",
      );
  }
  // A table whose partitions are worked out only for the values a filter names (`injected` partition projection).
  if (/partition/i.test(message) && /\b(?:must|required?|static equality)\b/i.test(message)) {
    return failure(
      "This table is read only with a filter that names one value of each column it is partitioned by. Add those filters.",
    );
  }
  return queryFailed(message, { ...options, position: placeIn(message, statement) });
}
