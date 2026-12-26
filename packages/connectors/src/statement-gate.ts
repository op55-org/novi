import { type NativeSyntax, NoviError, type ParamKind } from "@novi/core/engine";
import { emptyStatement, multipleStatements, notReadOnly } from "./errors.ts";
import { leadingKeyword, lex, type Statement } from "./sql-lexer.ts";
import type { RunRequest, SqlParam } from "./types.ts";

/** The statement of a run's request and its values, for an engine that runs SQL; refuses any other request. */
export function sqlRequest(
  request: RunRequest,
  engine: string,
): { text: string; params: SqlParam[]; kinds: ParamKind[] } {
  const { kind, text, params, kinds } = request;
  if (kind !== "sql" || typeof text !== "string" || !Array.isArray(params)) {
    throw new NoviError("unsupported", `${engine} runs SQL statements only.`);
  }
  return { text, params, kinds: Array.isArray(kinds) ? kinds : [] };
}

/** What a driver lets through before the engine sees a statement. */
export interface GateRules {
  /** How the language writes strings, quoted names, and comments (`ConnectContext.syntax`). */
  syntax: NativeSyntax;
  /** Leading keywords of statements that only read (`SELECT`, `VALUES`, ...). */
  reads: ReadonlySet<string>;
  /** Words refused anywhere in a statement, each with the refusal's message. */
  refusedWords?: ReadonlyMap<string, string>;
  /**
   * Decides statements whose leading keyword is not in `reads` (SQLite's
   * pragmas, `EXPLAIN`): true lets one through, false refuses it.
   */
  other?: (statement: Statement) => boolean;
}

/**
 * Refuses a statement that holds U+0000, for a driver whose library or
 * protocol ends a statement's text there. The engine would read only what
 * comes before it: SQLite's and DuckDB's libraries run that part, so a
 * statement would answer without the filter written after it, and
 * PostgreSQL's protocol loses its place and drops the connection. An
 * engine that takes a statement by its length answers for it itself.
 */
export function checkWholeText(text: string): void {
  if (text.includes("\0")) {
    throw new NoviError(
      "invalid-query",
      "This query holds a character its data source cannot read: the hidden character U+0000. Remove it, or type the text again.",
    );
  }
}

/**
 * Refuses text that is not exactly one statement that reads, as far as
 * tokens can tell: more than one statement, an unterminated string or
 * comment, a MySQL comment the server would run, or a leading keyword that
 * writes. It is the first lock, and gives a clear message; the engine's
 * read-only transaction or connection is the second.
 */
export function checkStatement(text: string, rules: GateRules): Statement {
  const lexed = lex(text, rules.syntax);
  if (lexed.unterminated) {
    throw new NoviError(
      "invalid-query",
      "A string, quoted name, or comment in this query is not closed. Close it and run the query again.",
    );
  }
  if (lexed.executableComment) {
    throw new NoviError(
      "invalid-query",
      "Comments that start with /*! or /*M! hold SQL the server runs. Remove them, or write the SQL itself.",
    );
  }
  const [statement, ...rest] = lexed.statements;
  if (statement === undefined) throw emptyStatement();
  if (rest.length > 0) throw multipleStatements();
  const keyword = leadingKeyword(statement);
  const reads = (keyword !== null && rules.reads.has(keyword)) || rules.other?.(statement) === true;
  if (!reads) {
    throw notReadOnly(keyword === null ? "This statement" : `This ${keyword} statement`);
  }
  if (rules.refusedWords !== undefined) {
    for (const token of statement.tokens) {
      const refusal = token.kind === "word" ? rules.refusedWords.get(token.text) : undefined;
      if (refusal !== undefined) throw new NoviError("invalid-query", refusal);
    }
  }
  return statement;
}
