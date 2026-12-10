import { describe, expect, it } from "vitest";
import { CommitUnknown, momentaryFailure } from "../src/db/errors.ts";

/**
 * Which failures of the application database a person meets as "try
 * again" (`unavailable`), and in which words: the one place they are
 * decided. The tests on real sessions (`real-sessions.test.ts`,
 * `connection-loss.test.ts`) show the database raising each.
 */

const BUSY = "Someone else was changing the same things at the same moment. Try again.";
const LOST =
  "The server lost its connection to its database for a moment, and nothing was changed. Try again.";
const UNKNOWN =
  "The server lost its connection to its database while saving, so it cannot tell whether your change was saved. Reload to see, and make it again if it was not.";

/** As node-postgres raises it, and as Drizzle wraps it with the statement and its values. */
const raised = (message: string, code?: string) => {
  const driver = Object.assign(new Error(message), code === undefined ? {} : { code });
  return Object.assign(new Error("Failed query: select $1\nparams: secret"), {
    query: "select $1",
    params: ["secret"],
    cause: driver,
  });
};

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
      "a connection lost committing",
      new CommitUnknown(raised("Connection terminated unexpectedly")),
      UNKNOWN,
    ],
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
