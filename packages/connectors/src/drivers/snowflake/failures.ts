import type http from "node:http";
import { NoviError } from "@novi/core";
import {
  type DatabasePosition,
  databaseDetails,
  errorField,
  messageOf,
  multipleStatements,
  networkMessage,
  queryFailed,
  unavailable,
} from "../../errors.ts";
import { MESSAGE_BYTES, readMessage } from "../../message.ts";
import { stoppedError } from "../../run-control.ts";

/**
 * What Snowflake refuses, in words for the person who can put it right. The
 * SQL API answers with an HTTP status and, in its body, an error code of
 * Snowflake's own ("Response codes",
 * docs.snowflake.com/en/developer-guide/sql-api/reference; the sign-in's
 * codes are in user-guide/key-pair-auth-troubleshooting).
 */

/**
 * A small answer of the API: how a statement stands, or an error. Its text
 * is the service's, or a proxy's: the token was taken out of the message
 * as it was read (`readStatus`), and a code is one only where it reads as
 * one.
 */
export interface Status {
  /** The HTTP status. */
  status: number;
  /** Snowflake's code: digits. Null where the answer has none, as a page that is not the API's. */
  code: string | null;
  sqlState: string | null;
  message: string;
  statementHandle: string | null;
  /**
   * Whether it is an error or a status as the API writes one, read to its
   * end: a JSON object with a code and a message. Only then does it say what
   * became of a statement; what is made of any other is shown, not relied on.
   */
  whole: boolean;
  /** The bytes of the whole body, where only its head was kept. */
  bytes?: number;
}

/** An answer other than the one asked for. */
export class ServerError extends Error {
  readonly answer: Status;
  /**
   * Whether the request was sent before with another end: the API may have
   * taken it then, whatever it says of it now.
   */
  sentBefore = false;
  constructor(answer: Status) {
    super(answer.message);
    this.answer = answer;
  }
}

/** A field of the API's: text, each of those read here. */
const text = (value: unknown, key: string): string | null => {
  const found = errorField(value, key);
  return typeof found === "string" ? found : null;
};

/** Text only where it has the form it is read for: a code or a state may repeat anything else. */
const formed = (found: string | null, form: RegExp): string | null =>
  found !== null && form.test(found) ? found : null;
const CODE = /^\d{1,10}$/;
const SQL_STATE = /^[0-9A-Z]{5}$/;

/** A field of JSON whose end was not kept. */
const cutField = (body: string, key: string): string | null =>
  new RegExp(`"${key}"\\s*:\\s*"([^"\\\\]{1,100})"`).exec(body)?.[1] ?? null;

/**
 * The message of an answer whose end was not kept, without JSON's escapes:
 * a secret written with them is not found by who looks for it.
 */
function cutMessage(body: string): string {
  const held = /"message"\s*:\s*"((?:[^"\\]|\\(?:u[0-9a-f]{4}|[^u]))*)/i.exec(body)?.[1];
  try {
    return held === undefined ? "" : String(JSON.parse(`"${held}"`));
  } catch {
    return "";
  }
}

/**
 * Reads a small answer to its end, at most `MESSAGE_BYTES` of it kept, what
 * `strip` knows as secret taken out before anything is made of it.
 */
export async function readStatus(
  response: http.IncomingMessage,
  strip: (text: string) => string,
): Promise<Status> {
  const status = response.statusCode ?? 0;
  const head = await readMessage(response as AsyncIterable<Buffer>);
  const body = strip(head.text());
  let value: unknown;
  try {
    value = JSON.parse(body);
  } catch {
    // Cut, or no JSON (a proxy's page): its codes are found where they can be, to say what went
    // wrong. Which statement it is of is not, since that would tell how the statement stands.
    return {
      status,
      code: formed(cutField(body, "code"), CODE),
      sqlState: formed(cutField(body, "sqlState"), SQL_STATE),
      message: /^\s*\{/.test(body) ? strip(cutMessage(body)) : body.trim(),
      statementHandle: null,
      whole: false,
      ...(head.bytes > MESSAGE_BYTES ? { bytes: head.bytes } : {}),
    };
  }
  return {
    status,
    code: formed(text(value, "code"), CODE),
    sqlState: formed(text(value, "sqlState"), SQL_STATE),
    message: strip(text(value, "message") ?? ""),
    statementHandle: text(value, "statementHandle"),
    whole: formed(text(value, "code"), CODE) !== null && text(value, "message") !== null,
  };
}

/** What an error names of the data source's settings. */
export interface Named {
  host: string;
  /** Host and port, as requests go to them. */
  where: string;
  user: string;
  role: string | undefined;
  warehouse: string | undefined;
  /** Texts no message may hold, beside the token. */
  secrets: readonly (string | undefined)[];
}

/** As the dialects say it (`numberOverflow` in `@novi/sql`). */
const NUMBER_OVERFLOW =
  "A number this question computes is past the largest the database holds. Leave out the largest values, or compute with smaller ones.";

/** Why Snowflake refused the sign-in, by its code. */
function signInRefused(code: string | null, about: Named): string | undefined {
  switch (code) {
    case "394300":
      return `Snowflake knows no user named ${about.user}. Check the user's login name (LOGIN_NAME in DESCRIBE USER), and the account.`;
    case "394301":
    case "394302":
    case "394303":
      return "Snowflake refused the time of the sign-in. Set the clock of Novi's server right.";
    case "394304":
    case "394306":
      return `The private key does not match a public key ${about.user} has in Snowflake. Give the user the public key made from this one, or paste the private key that belongs to it.`;
    case "394307":
      return "The account identifier is not the one of the account at this host. Check it.";
    case "390422":
      return "A network policy in Snowflake does not let Novi's server in. Ask a Snowflake administrator to allow the server's address.";
    default:
      return undefined;
  }
}

/**
 * The place an error of the SQL compiler names (`error line 2 at position
 * 7`): lines count from 1, and characters of a line from 0.
 */
function placeOf(message: string, statement: string): DatabasePosition | undefined {
  const match = /\bline (\d{1,9}) at position (\d{1,9})\b/.exec(message);
  if (match === null) return undefined;
  const before = statement.split("\n").slice(0, Number(match[1]) - 1);
  const start = before.reduce((sum, line) => sum + [...line].length + 1, 0);
  return { at: start + Number(match[2]) + 1, unit: "character" };
}

/** What went wrong with a statement, told by Snowflake's code or, where that is not documented, its words. */
type Trouble =
  | "overflow"
  | "cancelled"
  | "timeout"
  | "no-warehouse"
  | "no-credits"
  | "suspended"
  | "missing"
  | "not-allowed"
  | "several";
const TROUBLES: readonly { trouble: Trouble; codes: readonly string[]; words: RegExp }[] = [
  {
    trouble: "overflow",
    codes: ["100039"],
    words: /^Numeric value .* is out of range|\bnumeric overflow\b/i,
  },
  { trouble: "cancelled", codes: ["000604"], words: /^SQL execution cancell?ed\b/i },
  { trouble: "timeout", codes: ["000630"], words: /reached its (statement|warehouse) timeout/i },
  { trouble: "no-warehouse", codes: ["000606"], words: /\bNo active warehouse selected\b/i },
  { trouble: "no-credits", codes: ["090073"], words: /\bresource monitor\b/i },
  // Its code is not documented.
  { trouble: "suspended", codes: [], words: /^Warehouse\b.*\bsuspended\b/i },
  { trouble: "missing", codes: ["002003", "002043"], words: /does not exist or not authorized/i },
  { trouble: "not-allowed", codes: ["003001"], words: /\bInsufficient privileges\b/i },
  { trouble: "several", codes: ["000008"], words: /^Actual statement count \d+ did not match/i },
];

/** A code decides before any words do: words may be quoted from the statement. */
const troubleOf = (answer: Pick<Status, "code" | "message">): Trouble | undefined =>
  (
    TROUBLES.find((each) => answer.code !== null && each.codes.includes(answer.code)) ??
    TROUBLES.find((each) => each.words.test(answer.message.slice(0, 300)))
  )?.trouble;

/** Whether a statement of Novi's own failed because the role may not see what it names. */
export function notPermitted(error: unknown): boolean {
  if (!(error instanceof NoviError) || error.code !== "query-failed") return false;
  const { databaseCode: code, databaseMessage: message } = error.details ?? {};
  const trouble = troubleOf({
    code: typeof code === "string" ? code : null,
    message: typeof message === "string" ? message : "",
  });
  return trouble === "not-allowed" || trouble === "missing";
}

/** Whether a code is one Novi has words for. */
export const isTrouble = (code: string): boolean =>
  TROUBLES.some((each) => each.codes.includes(code));

/** The API's code for a statement that succeeded ("ResultSet"). */
export const SUCCEEDED = "090001";
/** Its code for an answer that does not hold the whole result (status 200, "POST /api/v2/statements"). */
export const TOO_LARGE = "391908";

/** Whether the code of an answer that holds a result says how its statement ended. */
export const saysHowItEnded = (code: string): boolean =>
  code === SUCCEEDED || code === TOO_LARGE || isTrouble(code);

/** The code for a handle Snowflake does not find, or whose statement it cannot stop. */
const NOT_FOUND = "000709";
/** The codes of the API's own layer, which signs in, limits, and reads requests before a statement is made of them. */
const API_CODE = /^39\d{4}$/;

/**
 * Whether a code is one a statement ends with that did not succeed: one of
 * Snowflake's six digits, but for those that say it is still running
 * (`333333`, `333334`) or is not found.
 */
const endsStatement = (code: string | null): boolean =>
  code !== null &&
  /^\d{6}$/.test(code) &&
  !/^3333/.test(code) &&
  code !== NOT_FOUND &&
  code !== SUCCEEDED &&
  code !== TOO_LARGE;

/**
 * Whether an answer is Snowflake's word that nothing runs of the statement
 * it was sent: the API's own layer refused the request, or the statement
 * has ended. A gateway may answer with a status and a code of its own, for
 * a request it passed on or not. This says nothing of whether the request
 * may be sent again (`Api.send`).
 */
export const saysUnrun = (answer: Status): boolean =>
  saysOver(answer, answer.statementHandle) ||
  (answer.whole &&
    answer.code !== null &&
    API_CODE.test(answer.code) &&
    (answer.status === 503 ||
      (answer.status >= 400 && answer.status < 500 && answer.status !== 408)));

/**
 * Whether an answer is Snowflake's word that the statement `handle` is
 * over: of that statement, by its handle, and that it failed, was
 * cancelled, or ran out of time. That it is not found says nothing of
 * whether it runs, and neither does a page that is not the API's.
 */
export const saysOver = (answer: Status, handle: string | null): boolean =>
  (answer.status === 422 || answer.status === 408) &&
  answer.whole &&
  handle !== null &&
  answer.statementHandle === handle &&
  endsStatement(answer.code);

/** Codes of an answer that says a statement was cancelled ("CancelStatus" and its example). */
const CANCELLED = new Set(["000604", "0"]);

/** Whether the answer to a cancellation is Snowflake's word that it stopped the statement `handle`. */
export const saysCancelled = (answer: Status, handle: string | null): boolean =>
  answer.status === 200 &&
  answer.whole &&
  handle !== null &&
  answer.statementHandle === handle &&
  answer.code !== null &&
  CANCELLED.has(answer.code);

/** A refusal as a `NoviError`; `statement` is what was run, for the place an error names in it. */
export function serverFailure(answer: Status, about: Named, statement = ""): NoviError {
  const { status } = answer;
  const { secrets } = about;
  const code = answer.code ?? undefined;
  const details = databaseDetails(answer.message, { secrets, code, bytes: answer.bytes });
  const failed = (message: string) => new NoviError("query-failed", message, { details });
  const down = (message: string) => new NoviError("datasource-unavailable", message, { details });
  const signIn = signInRefused(answer.code, about);
  if (signIn !== undefined) return down(signIn);
  const role = about.role === undefined ? "the user's default role" : `the role ${about.role}`;
  // Its SQLSTATE says a number is past its type's range, whatever the code.
  switch (answer.sqlState === "22003" ? "overflow" : troubleOf(answer)) {
    case "overflow":
      return failed(NUMBER_OVERFLOW);
    case "cancelled":
      return new NoviError(
        "query-cancelled",
        "This query was cancelled in Snowflake. Run the question again.",
      );
    case "timeout":
      return stoppedError("timeout");
    case "no-warehouse":
      return down(
        about.warehouse === undefined
          ? "Snowflake has no warehouse to run this query with. Name one in the data source's settings."
          : `Snowflake could not use the warehouse ${about.warehouse}. Check its name, that ${role} has USAGE on it, and that it is running or resumes by itself.`,
      );
    case "no-credits":
      return down(
        "The warehouse has used the credits its resource monitor allows. Ask a Snowflake administrator to raise the limit, or wait until its next period.",
      );
    case "suspended":
      return down(
        `The warehouse${about.warehouse === undefined ? "" : ` ${about.warehouse}`} is suspended and did not start for this query. Ask a Snowflake administrator to resume it, or to set its AUTO_RESUME to TRUE so that it starts when it is needed.`,
      );
    case "missing":
      return failed(
        `A table, schema, or database in this query does not exist, or ${role} may not use it. Check its name; a name made in quotes has to be written in quotes.`,
      );
    case "not-allowed":
      return failed(
        `${capital(role)} may not do this in Snowflake. Ask a Snowflake administrator to let it read what the query names.`,
      );
    case "several":
      return multipleStatements();
    default:
      break;
  }
  switch (status) {
    case 401:
      return down(
        "Snowflake refused the sign-in. Check the account, the user, and the private key, and that the user has the public key made from it.",
      );
    case 403:
      return down(
        "Snowflake refused the request. Check that the account lets this user use the SQL API.",
      );
    case 404:
    case 405:
    case 415:
      return down(
        `${about.host} does not answer as Snowflake's SQL API. Check the account identifier.`,
      );
    case 429:
    case 503:
    case 504:
      return down("Snowflake is too busy to take this query. Try again in a moment.");
    case 500:
    case 502:
      return down("Snowflake could not answer. Try again in a moment.");
    case 422:
      return queryFailed(answer.message, {
        secrets,
        code,
        bytes: answer.bytes,
        position: placeOf(answer.message, statement),
      });
    case 408:
      return stoppedError("timeout");
    case 400:
      return failed(
        "Snowflake could not read this query's request. Use fewer values in its filters, or ask an administrator to look at the error.",
      );
    default:
      // A redirect among them, which is never followed.
      return down(
        `${about.host} answered in a way Snowflake's SQL API does not (HTTP ${status}). Check the account identifier, and whether a proxy is in between.`,
      );
  }
}

const capital = (words: string): string => words.charAt(0).toUpperCase() + words.slice(1);

/** Why the certificate of `host` was refused; undefined for any other failure. */
function certificateRefused(error: unknown, host: string): string | undefined {
  const code = errorField(error, "code");
  switch (code) {
    case "DEPTH_ZERO_SELF_SIGNED_CERT":
    case "SELF_SIGNED_CERT_IN_CHAIN":
    case "UNABLE_TO_VERIFY_LEAF_SIGNATURE":
    case "UNABLE_TO_GET_ISSUER_CERT":
    case "UNABLE_TO_GET_ISSUER_CERT_LOCALLY":
      return `The certificate of ${host} is not signed by an authority Novi trusts, as happens behind a proxy that opens encrypted connections. Paste the certificate of the proxy's authority (CA certificate, under advanced options).`;
    case "ERR_TLS_CERT_ALTNAME_INVALID":
      return `The certificate at ${host} is for another host. Check the account identifier.`;
    case "CERT_HAS_EXPIRED":
      return `The certificate of ${host} has expired. Check the clock of Novi's server, and any proxy in between.`;
    default:
      return typeof code === "string" && /^(ERR_SSL_|EPROTO)/.test(code)
        ? `${host} did not answer over an encrypted connection. Check any proxy in between.`
        : undefined;
  }
}

/** Whether a request failed on the way, so that sending it again may pass. */
export function lostOnTheWay(error: unknown): boolean {
  const code = errorField(error, "code");
  return (
    code === "ECONNRESET" ||
    code === "EPIPE" ||
    code === "ETIMEDOUT" ||
    /socket hang up/i.test(messageOf(error))
  );
}

/** A failure to reach Snowflake, or to read its answer, as a `NoviError`. */
export function requestFailure(
  error: unknown,
  about: Named,
  strip: (text: string) => string,
): NoviError {
  const certificate = certificateRefused(error, about.host);
  if (certificate !== undefined) return unavailable(certificate);
  const network = networkMessage(error, about.where);
  if (network !== undefined) return unavailable(network);
  return unavailable(`Novi could not use Snowflake: ${strip(messageOf(error))}`, about.secrets);
}
