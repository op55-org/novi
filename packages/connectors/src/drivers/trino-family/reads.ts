import type { NativeSyntax } from "@novi/core";
import { NoviError } from "@novi/core/engine";
import type { Statement } from "../../sql-lexer.ts";
import { checkStatement } from "../../statement-gate.ts";

/** Leading words of the statements of Trino's SQL that only read (a `WITH` is what follows it). */
const READS = new Set(["SELECT", "VALUES", "TABLE", "SHOW", "DESCRIBE", "DESC"]);

/** `EXPLAIN` plans a statement of any kind; `EXPLAIN ANALYZE` runs it. */
const explains = ({ tokens }: Statement): boolean =>
  tokens[0]?.text === "EXPLAIN" && tokens[1]?.text !== "ANALYZE";

/**
 * Whether a statement sets the session it runs in (`WITH SESSION name =
 * value SELECT …`), and so could undo the limits Novi runs it with. A table
 * of its own named `session` is followed by `AS` or its columns.
 */
const setsSession = ({ tokens }: Statement): boolean =>
  tokens[0]?.text === "WITH" &&
  tokens[1]?.kind === "word" &&
  tokens[1].text === "SESSION" &&
  tokens[2]?.text !== "AS" &&
  tokens[2]?.text !== "(";

/**
 * Refuses text that is not one statement that reads, and gives the
 * statement without the semicolon that may end it, which neither service
 * takes.
 */
export function oneRead(text: string, syntax: NativeSyntax): string {
  const statement = checkStatement(text, { syntax, reads: READS, other: explains });
  if (setsSession(statement)) {
    throw new NoviError(
      "invalid-query",
      "Novi sets the session of every query itself. Remove WITH SESSION and what it sets from this query.",
    );
  }
  return statement.text;
}
