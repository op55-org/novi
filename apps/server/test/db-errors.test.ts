import { describe, expect, it } from "vitest";
import {
  applicationDatabaseError,
  CommitUnknown,
  isUnreachable,
  momentaryFailure,
} from "../src/db/errors.ts";

/**
 * Which failures of the application database a person meets as "try
 * again" (`unavailable`), and in which words: the one place they are
 * decided. The tests on real sessions (`real-sessions.test.ts`,
 * `connection-loss.test.ts`) show the database raising each.
 */

const BUSY = "Someone else was changing the same things at the same moment. Try again.";
const LOST =
  "The server lost its connection to its database for a moment, and nothing was changed. Try again.";
const NO_CONNECTION =
  "The server could not reach its database in time: its connections were all busy, or the database did not answer. Nothing was changed. Try again in a moment.";
const UNKNOWN =
  "The server lost its connection to its database while saving, so it cannot tell whether your change was saved. Reload to see, and make it again if it was not.";

/**
 * As node-postgres raises it on the application database's pool, which
 * marks it (`database.ts`), and as Drizzle wraps it with the statement and
 * its values.
 */
const raised = (message: string, code?: string) => {
  const driver = applicationDatabaseError(
    Object.assign(new Error(message), code === undefined ? {} : { code }),
  );
  return Object.assign(new Error("Failed query: select $1\nparams: secret"), {
    query: "select $1",
    params: ["secret"],
    cause: driver,
  });
};

/** The same error as a data source's driver raises it: nothing marks it. */
const fromSource = (message: string, code?: string) =>
  Object.assign(new Error(message), code === undefined ? {} : { code });

describe("a failure of a passing moment", () => {
  const table: [string, Error, string | null][] = [
    ["a deadlock", raised("deadlock detected", "40P01"), BUSY],
    ["a serialization failure", raised("could not serialize access", "40001"), BUSY],
    [
      "a lock wait lock_timeout ended",
      raised("canceling statement due to lock timeout", "55P03"),
      BUSY,
    ],
    [
      "a statement cancelled",
      raised("canceling statement due to statement timeout", "57014"),
      BUSY,
    ],
    [
      "a connection an administrator ended",
      raised("terminating connection due to administrator command", "57P01"),
      LOST,
    ],
    [
      "a server crash",
      raised("terminating connection because of crash of another server process", "57P02"),
      LOST,
    ],
    ["a connection failure", raised("connection failure", "08006"), LOST],
    ["a reset socket", raised("read ECONNRESET", "ECONNRESET"), LOST],
    ["a connection ended under the client", raised("Connection terminated unexpectedly"), LOST],
    [
      "a client no longer usable",
      raised("Client has encountered a connection error and is not queryable"),
      LOST,
    ],
    [
      "no connection free in the pool in time",
      raised("timeout exceeded when trying to connect"),
      NO_CONNECTION,
    ],
    [
      "a new connection that did not open in time",
      raised("Connection terminated due to connection timeout"),
      NO_CONNECTION,
    ],
    [
      "a connection lost committing",
      new CommitUnknown(raised("Connection terminated unexpectedly")),
      UNKNOWN,
    ],
    [
      "a reset socket out of a data source's driver",
      fromSource("read ECONNRESET", "ECONNRESET"),
      null,
    ],
    ["a deadlock in a data source", fromSource("deadlock detected", "40P01"), null],
    ["a data source's connection ended", fromSource("Connection terminated unexpectedly"), null],
    ["a unique violation", raised("duplicate key value", "23505"), null],
    ["a missing relation", raised('relation "x" does not exist', "42P01"), null],
    ["any other error", new Error("Something else"), null],
  ];
  it.each(table)("%s", (_, error, words) => {
    const failure = momentaryFailure(error);
    if (words === null) {
      expect(failure).toBeNull();
      return;
    }
    expect(failure).toMatchObject({ code: "unavailable", message: words });
  });
});

describe("the application database not reached", () => {
  // What a server's probe of its own pool counts as no answer from the database.
  const table: [string, Error, boolean][] = [
    [
      "no connection free in the pool in time",
      raised("timeout exceeded when trying to connect"),
      true,
    ],
    [
      "a new connection that did not open in time",
      raised("Connection terminated due to connection timeout"),
      true,
    ],
    ["a connection ended under the client", raised("Connection terminated unexpectedly"), true],
    ["a connection refused", raised("connect ECONNREFUSED 127.0.0.1:5432", "ECONNREFUSED"), true],
    ["a connection an administrator ended", raised("terminating", "57P01"), true],
    ["a deadlock: the database answered", raised("deadlock detected", "40P01"), false],
    ["a statement cancelled: the database answered", raised("canceling", "57014"), false],
    ["any other error", new Error("Something else"), false],
  ];
  it.each(table)("%s", (_, error, unreachable) => {
    expect(isUnreachable(error)).toBe(unreachable);
  });
});
