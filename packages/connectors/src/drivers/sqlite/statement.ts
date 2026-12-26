import type { NativeSyntax } from "@novi/core";
import { leadingKeyword, type Statement } from "../../sql-lexer.ts";
import { checkStatement, checkWholeText } from "../../statement-gate.ts";

/**
 * Pragmas that only read, in the forms that only read. A pragma that takes a
 * value (`PRAGMA user_version = 5`, or `PRAGMA user_version(5)`, which means
 * the same) is not here; these take a table or index name, or nothing.
 */
const READING_PRAGMAS = new Set([
  "TABLE_INFO",
  "TABLE_XINFO",
  "TABLE_LIST",
  "INDEX_LIST",
  "INDEX_INFO",
  "INDEX_XINFO",
  "FOREIGN_KEY_LIST",
  "COLLATION_LIST",
  "FUNCTION_LIST",
  "MODULE_LIST",
  "PRAGMA_LIST",
  "COMPILE_OPTIONS",
]);

const READS = new Set(["SELECT", "VALUES"]);

/**
 * Refuses SQLite text that is not exactly one statement that reads: a
 * `SELECT`, `VALUES`, or `WITH ... SELECT`; `EXPLAIN` of one of those; or a
 * pragma that only reads. The connection is also opened read-only with
 * `query_only` on, so this is the first of two locks: it keeps out what a
 * read-only connection still allows, such as `ATTACH`, `VACUUM INTO`,
 * temporary tables, and settings. `syntax` is SQLite's SQL as its dialect
 * declares it (`ConnectContext.syntax`).
 */
export function checkSqliteStatement(text: string, syntax: NativeSyntax): string | null {
  checkWholeText(text);
  const statement = checkStatement(text, { syntax, reads: READS, other: readsOtherwise });
  return READS.has(leadingKeyword(statement) ?? "") ? statement.text : null;
}

function readsOtherwise(statement: Statement): boolean {
  const first = statement.tokens[0];
  if (first?.kind !== "word") return false;
  if (first.text === "EXPLAIN") {
    const plan = statement.tokens[1]?.text === "QUERY" && statement.tokens[2]?.text === "PLAN";
    const inner = { ...statement, tokens: statement.tokens.slice(plan ? 3 : 1) };
    const keyword = leadingKeyword(inner);
    return (keyword !== null && READS.has(keyword)) || readsOtherwise(inner);
  }
  if (first.text === "PRAGMA") return pragmaReads(statement.tokens.slice(1));
  return false;
}

/** Whether `PRAGMA [schema.]name [(argument)]` is one that only reads. */
function pragmaReads(tokens: Statement["tokens"]): boolean {
  const nameIndex = tokens[1]?.text === "." ? 2 : 0;
  const name = tokens[nameIndex];
  if (name?.kind !== "word" || !READING_PRAGMAS.has(name.text)) return false;
  const after = tokens.slice(nameIndex + 1);
  return (
    after.length === 0 ||
    (after.length === 3 &&
      after[0]?.text === "(" &&
      after[1]?.kind !== "punctuation" &&
      after[2]?.text === ")")
  );
}

/**
 * node:sqlite reads TEXT up to its first NUL. Let SQLite quote the text
 * as a JSON string before it crosses that boundary. The offset keeps the
 * flattener from evaluating a computed value twice for typeof and output.
 * Positional names keep repeated or blank labels distinct. Only the
 * checked statement goes inside, with its parameters still bound.
 */
export function wholeText(select: string, width: number): string {
  let name = "__novi_rows";
  const lower = select.toLowerCase();
  while (lower.includes(name)) name += "_";
  const columns = Array.from({ length: width }, (_, i) => `"c${i}"`);
  const outputs = columns.map(
    (c) => `CASE typeof(${c}) WHEN 'text' THEN json_quote(${c}) ELSE ${c} END`,
  );
  return `WITH "${name}"(${columns.join(",")}) AS (SELECT * FROM (
${select}
) LIMIT -1 OFFSET 0)
    SELECT ${outputs.join(",")} FROM "${name}"`;
}
