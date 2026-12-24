import { type NativeSyntax, NoviError } from "@novi/core/engine";
import { multipleStatements, notReadOnly } from "../../errors.ts";
import { lex, type Token } from "../../sql-lexer.ts";
import { checkStatement } from "../../statement-gate.ts";

/**
 * What the driver lets through to SQL Server, which has no transaction or
 * session that only reads: this check, the account's own rights, and the
 * transaction each run is rolled back in are what keep a run from writing.
 *
 * T-SQL needs no semicolon between statements (`SELECT 1 DROP TABLE t` is
 * two), so a statement that starts with `SELECT` may hold another anywhere.
 * What can start one that writes, or changes the session or the server, is
 * a reserved word, which no unquoted name can be: each is refused wherever
 * it stands outside quotes.
 */

/** The first word of a statement that reads; of one that starts with `WITH`, the first after its parts. */
const READS = new Set(["SELECT"]);

/** Reserved words that start a statement which writes, or changes the server or the session. */
const WRITES = [
  "ADD",
  "ALTER",
  "BACKUP",
  "BEGIN",
  "BULK",
  "CHECKPOINT",
  "CLOSE",
  "COMMIT",
  "CREATE",
  "DBCC",
  "DEALLOCATE",
  "DECLARE",
  "DELETE",
  "DENY",
  "DROP",
  "EXEC",
  "EXECUTE",
  "GOTO",
  "GRANT",
  "IF",
  "INSERT",
  "KILL",
  "MERGE",
  "OPEN",
  "PRINT",
  "RAISERROR",
  "READTEXT",
  "RECONFIGURE",
  "RESTORE",
  "RETURN",
  "REVERT",
  "REVOKE",
  "ROLLBACK",
  "SAVE",
  "SET",
  "SETUSER",
  "SHUTDOWN",
  "TRIGGER",
  "TRUNCATE",
  "UPDATE",
  "UPDATETEXT",
  "USE",
  "WAITFOR",
  "WHILE",
  "WRITETEXT",
];

const OUTSIDE =
  "reads files or other servers, past what this data source's connection says. Query a table or a view of this database instead.";
const LOCKS =
  "keeps everyone else from the rows until the query ends. Remove the table hint: Novi only reads.";

const REFUSED: ReadonlyMap<string, () => NoviError> = new Map([
  ...WRITES.map(
    (word) => [word, () => notReadOnly(`This statement holds ${word}, which`)] as const,
  ),
  [
    "INTO",
    () =>
      new NoviError(
        "invalid-query",
        "Novi does not run SELECT ... INTO: it creates a table. Remove the INTO clause.",
      ),
  ] as const,
  ...["OPENROWSET", "OPENQUERY", "OPENDATASOURCE"].map(
    (word) => [word, () => new NoviError("invalid-query", `${word} ${OUTSIDE}`)] as const,
  ),
  ...["TABLOCKX", "XLOCK", "UPDLOCK"].map(
    (word) => [word, () => new NoviError("invalid-query", `${word} ${LOCKS}`)] as const,
  ),
]);

/** Where a refused word is a hint of a query's, by the word after it. */
const HINTS: Readonly<Record<string, ReadonlySet<string>>> = {
  // `INNER MERGE JOIN`, `OPTION (MERGE JOIN)`, `OPTION (MERGE UNION)`.
  MERGE: new Set(["JOIN", "UNION"]),
  // `OPTION (USE HINT ('…'))`, `OPTION (USE PLAN N'…')`.
  USE: new Set(["HINT", "PLAN"]),
};

/**
 * Characters SQL Server may end a line at, or read as a blank, where the
 * lexer reads a comment or a name on: what follows one is checked as if a
 * new line began.
 */
const OTHER_BREAKS = /\r(?!\n)|[\u0085\u2028\u2029]/g;

/** What is no letter, digit, or sign of a name: an invisible character may part two words. */
const PARTS = /[^\p{L}\p{N}_$#@]+/u;

/**
 * The words a token may be to SQL Server: the token as the lexer read it,
 * its parts where a character that is not a letter stands inside, and,
 * right after a number, the word without the `e` or `x` the number may take
 * (`1eDROP` is a number and a word).
 */
function readings(token: Token, before: Token | undefined): string[] {
  const words = token.text.split(PARTS).filter((word) => word !== "");
  const [first] = words;
  if (before?.kind === "number" && first !== undefined && /^[EX]./.test(first)) {
    words.push(first.slice(1));
  }
  return words;
}

/** Refuses what a statement's tokens say it does besides reading. */
function checkTokens(tokens: readonly Token[]): void {
  tokens.forEach((token, index) => {
    const next = tokens[index + 1];
    if (token.kind === "punctuation" && token.text === "{") {
      // `{call sp_who}` and `{? = call …}`, the calls of ODBC's own syntax.
      if (next?.text === "CALL" || next?.text === "?") throw notReadOnly("This call");
      return;
    }
    if (token.kind !== "word") return;
    if (token.text === "NEXT" && next?.text === "VALUE" && tokens[index + 2]?.text === "FOR") {
      throw notReadOnly("NEXT VALUE FOR takes a number from a sequence, which");
    }
    for (const word of readings(token, tokens[index - 1])) {
      const refusal = REFUSED.get(word);
      if (refusal === undefined) continue;
      if (next?.kind === "word" && HINTS[word]?.has(next.text)) continue;
      throw refusal();
    }
  });
}

/** Refuses text that is not one statement that reads, as far as its tokens tell. */
export function checkSqlServerStatement(text: string, syntax: NativeSyntax): void {
  if (text.includes("\0")) {
    throw new NoviError(
      "invalid-query",
      "This query holds a character that ends text. Remove it and run the query again.",
    );
  }
  checkTokens(checkStatement(text, { syntax, reads: READS }).tokens);
  const broken = text.replace(OTHER_BREAKS, "\n");
  if (broken === text) return;
  const lexed = lex(broken, syntax);
  if (lexed.statements.length > 1) throw multipleStatements();
  for (const statement of lexed.statements) checkTokens(statement.tokens);
}
