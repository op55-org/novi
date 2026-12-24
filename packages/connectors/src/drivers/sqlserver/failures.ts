import { NoviError } from "@novi/core/engine";
import {
  databaseDetails,
  errorField,
  messageOf,
  multipleStatements,
  networkMessage,
  queryFailed,
  resourcesExhausted,
  tlsMessage,
  unavailable,
} from "../../errors.ts";
import type { ServerSettings } from "../server-settings.ts";
import { ConnectFailure, errorsOf, type ServerMessage } from "./session.ts";

/** What SQL Server's errors, and its client's, mean to the person using Novi. */

const NESTED =
  "This question's formulas are nested too deeply for SQL Server. Compute part of them in a custom column of a step before.";
const TOO_LARGE =
  "This question is too large for SQL Server to plan. Use fewer values in its lists, or fewer custom columns.";
const OUT_OF_ROOM =
  "The query needed more memory or temporary space than the database server gives it. Narrow it with filters, or ask an administrator to raise the server's limits.";
/** The message for a number or a time past what the server holds, as the dialect words it. */
const OVERFLOW =
  "A number this question computes is past the largest the database holds. Leave out the largest values, or compute with smaller ones.";

/** What a statement's error says to do, by its number. The server's own words go beside it. */
const STATEMENT_ERRORS: ReadonlyMap<
  number,
  { code: "forbidden" | "query-failed" | "query-timeout"; message: string }
> = new Map(
  (
    [
      [
        [229],
        "forbidden",
        "The database user Novi signs in with may not read this. Ask the database's administrator to grant it.",
      ],
      [
        [230],
        "forbidden",
        "The database user Novi signs in with may not read a column of this. Ask the database's administrator to grant it.",
      ],
      [[125, 191], "query-failed", NESTED],
      [[8623, 8631, 8632], "query-failed", TOO_LARGE],
      [[220, 232, 248, 517, 8115], "query-failed", OVERFLOW],
      [
        [8134],
        "query-failed",
        "This question divides by zero. Leave out the rows where the divisor is zero, or divide by NULLIF(divisor, 0).",
      ],
      [
        [1205],
        "query-failed",
        "The database stopped this query to let another one go on that waited for the same rows. Run it again.",
      ],
      // The resource governor's limit (`REQUEST_MAX_CPU_TIME_SEC`).
      [
        [10961],
        "query-timeout",
        "The database server stopped this query when it had used the processor time an administrator allows one. Narrow it with filters, or ask an administrator to raise the limit.",
      ],
      [
        [1222],
        "query-timeout",
        "The query waited for rows another program is changing until its time ran out. Run it again later. Where this happens often, an administrator can turn on READ_COMMITTED_SNAPSHOT, so reading does not wait for writing.",
      ],
    ] as const
  ).flatMap(([numbers, code, message]) =>
    numbers.map((number) => [number, { code, message }] as const),
  ),
);

/** Memory, `tempdb`, or a log that ran out (Azure SQL Database's own numbers from 40000 on). */
const EXHAUSTED = new Set([
  701, 802, 1101, 1105, 3959, 8645, 8651, 8657, 9002, 10928, 10929, 40551, 40552, 40553,
]);

/** A server that is busy, moving, or starting: the same request may pass in a moment. */
const PASSING = new Set([
  615, 4221, 17187, 17809, 40143, 40166, 40197, 40501, 40540, 40549, 40550, 40613, 49918, 49919,
  49920,
]);

/** A sign-in the server refused for good: the name, the password, or the account's state. */
const SIGN_IN = new Set([18451, 18452, 18456, 18461, 18470, 18486, 18487, 18488, 40532]);

/** Whether an error only says that a statement could not be prepared or described, beside one that says why. */
const follows = (number: number): boolean =>
  number === 8180 || (number >= 11501 && number <= 11530);

const NOT_ENCRYPTED =
  "The server does not accept encrypted connections, and Novi signs in to SQL Server over no other. Check the host and port, and that TLS 1.2 is not turned off on the server.";

/** What `tedious` calls a connection that ended, or that it ended itself. */
const LOST = new Set(["ESOCKET", "ETIMEOUT", "ECLOSE", "EINVALIDSTATE"]);

/** A statement that sent more than the one result it was described to give. */
const MORE_RESULTS = 11535;

const numberOf = (error: unknown): number | null => {
  const number = errorField(error, "number");
  return typeof number === "number" ? number : null;
};

/** What a refused sign-in means, from the errors the server sent with it; null where they do not say. */
function signInMessage(
  said: readonly ServerMessage[],
  settings: ServerSettings,
): { message: string; from: ServerMessage } | null {
  const of = (numbers: (number: number) => boolean) => said.find(({ number }) => numbers(number));
  const database = of((number) => number === 4060 || number === 916);
  if (database !== undefined) {
    return {
      from: database,
      message: `The user could not open the database "${settings.database}". Check its name, and that the user was created in it.`,
    };
  }
  const firewall = of((number) => number === 40615 || number === 40914);
  if (firewall !== undefined) {
    return {
      from: firewall,
      message:
        "Azure's firewall for this server does not let Novi's server in. Add its address to the server's firewall rules.",
    };
  }
  const passing = of((number) => PASSING.has(number) || EXHAUSTED.has(number));
  if (passing !== undefined) {
    return {
      from: passing,
      message:
        "The database is busy or restarting and accepted no connection. Try again in a minute; an Azure SQL database that had paused takes about that long to start.",
    };
  }
  const refused = of((number) => SIGN_IN.has(number));
  if (refused !== undefined) {
    return {
      from: refused,
      message:
        "The database refused the user name or password. Check them, that the server accepts SQL Server sign-ins and not only Windows or Microsoft Entra ones, and that the password has not expired.",
    };
  }
  return null;
}

/** The errors under one the client wrapped, the outermost first. */
function* causes(error: unknown): Generator<unknown> {
  const seen = new Set<unknown>();
  let next = error;
  while (next !== undefined && next !== null && !seen.has(next)) {
    seen.add(next);
    yield next;
    next = next instanceof Error ? next.cause : undefined;
  }
}

/** Why the server could not be reached, as the network, TLS, or the client tells it. */
function connectionMessage(error: unknown, where: string): string | null {
  for (const each of causes(error)) {
    const code = errorField(each, "code");
    // Every SQL Server Novi reads can encrypt: one that says it cannot is something else, or set not to.
    if (code === "EENCRYPT") return NOT_ENCRYPTED;
    const known = tlsMessage(each) ?? networkMessage(each, where);
    if (known !== undefined) return known;
  }
  return null;
}

/**
 * The error a person reads for one `tedious` or SQL Server gave, without
 * the original: it can hold values from the query, which must not reach
 * logs.
 */
export function failureOf(error: unknown, settings: ServerSettings): unknown {
  if (error instanceof NoviError) return error;
  const secrets = [settings.password];
  if (error instanceof ConnectFailure) {
    const signIn = signInMessage(error.said, settings);
    if (signIn !== null) return unavailable(signIn.message);
    const reached = connectionMessage(error, `${settings.host}:${settings.port}`);
    if (reached !== null) return unavailable(reached);
    const words = error.said[0]?.message ?? error.message;
    return unavailable(`Novi could not connect to the database: ${words}`, secrets);
  }
  const all = errorsOf(error);
  // The first that says why, among several the server sent for one statement.
  const said = all.filter((each) => numberOf(each) !== null);
  const main = said.find((each) => !follows(numberOf(each) as number)) ?? said[0];
  if (main === undefined) {
    const lost = all[0];
    if (errorField(lost, "code") === "ECANCEL")
      return new NoviError("query-cancelled", "The query was cancelled.");
    if (errorField(lost, "code") === "EPARAM") {
      return new NoviError(
        "invalid-query",
        "SQL Server does not take one of this query's values. Check the numbers and dates it is given.",
      );
    }
    if (!LOST.has(String(errorField(lost, "code"))) && connectionMessage(lost, "") === null) {
      return unavailable(`Novi could not use the database: ${messageOf(lost)}`, secrets);
    }
    return unavailable(
      "The connection to the database closed unexpectedly. Try again; if it keeps happening, check the server's logs.",
    );
  }
  const number = numberOf(main) as number;
  const message = messageOf(main);
  if (number === MORE_RESULTS) return multipleStatements();
  const known = STATEMENT_ERRORS.get(number);
  if (known !== undefined) {
    return new NoviError(known.code, known.message, {
      details: databaseDetails(message, { secrets, code: number }),
    });
  }
  if (EXHAUSTED.has(number)) {
    return resourcesExhausted(OUT_OF_ROOM, message, { code: number, secrets });
  }
  if (PASSING.has(number)) {
    return unavailable(
      "The database is busy or restarting and stopped this query. Run it again in a minute.",
    );
  }
  return queryFailed(message, { secrets, code: number });
}
