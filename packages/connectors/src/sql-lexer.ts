/**
 * A small SQL lexer that knows each engine's strings, quoted names, and
 * comments, so that statements can be split and their keywords read without
 * being fooled by a semicolon in a string or a keyword in a comment. It does
 * not parse SQL: drivers use it to refuse text the engine would otherwise
 * accept, and the engine stays the final judge.
 */

/** How an engine writes strings, names, and comments. */
export interface LexerDialect {
  /** Backslash escapes in strings: never (SQLite, DuckDB), only in `E'...'` (PostgreSQL), or always (MySQL). */
  backslashEscapes: "never" | "e-strings" | "always";
  /** `$tag$ ... $tag$` strings (PostgreSQL). */
  dollarQuotes: boolean;
  /** Block comments nest (PostgreSQL). */
  nestedComments: boolean;
  /** `#` starts a comment, and `--` needs a space after it (MySQL). */
  mysqlComments: boolean;
  /** `[name]` quotes a name (SQLite). */
  bracketNames: boolean;
  /** `` `name` `` quotes a name (SQLite, MySQL). */
  backtickNames: boolean;
  /** A backslash escapes the next character in quoted names too (ClickHouse). */
  backslashInNames?: boolean | undefined;
  /** `#` starts a comment, and `--` needs no space after it (ClickHouse). */
  hashComments?: boolean | undefined;
}

export const SQLITE_LEXER: LexerDialect = {
  backslashEscapes: "never",
  dollarQuotes: false,
  nestedComments: false,
  mysqlComments: false,
  bracketNames: true,
  backtickNames: true,
};

export const POSTGRES_LEXER: LexerDialect = {
  backslashEscapes: "e-strings",
  dollarQuotes: true,
  nestedComments: true,
  mysqlComments: false,
  bracketNames: false,
  backtickNames: false,
};

export const MYSQL_LEXER: LexerDialect = {
  backslashEscapes: "always",
  dollarQuotes: false,
  nestedComments: false,
  mysqlComments: true,
  bracketNames: false,
  backtickNames: true,
};

export type TokenKind =
  /** A bare word: a keyword or an unquoted name. `text` is upper-cased. */
  | "word"
  /** A quoted name. */
  | "name"
  | "string"
  | "number"
  /** A placeholder: `?`, `$1`, `:name`, `@name`. */
  | "parameter"
  | "punctuation"
  | "semicolon";

export interface Token {
  kind: TokenKind;
  /** The token's text; upper-cased for words. */
  text: string;
  /** How many parentheses enclose it. */
  depth: number;
}

/** A statement of a text: its tokens, without comments and whitespace. */
export interface Statement {
  tokens: Token[];
}

/** What the lexer found that a driver may want to refuse. */
export interface Lexed {
  statements: Statement[];
  /** A string, quoted name, or comment that never ends. */
  unterminated: boolean;
  /** A comment whose text the server runs: MySQL's `/*! ... *\/` and MariaDB's `/*M! ... *\/`. */
  executableComment: boolean;
}

const isWordStart = (char: string): boolean => /[A-Za-z_\u0080-￿]/.test(char);
const isWordPart = (char: string): boolean => /[A-Za-z0-9_$\u0080-￿]/.test(char);

/** Splits `text` into statements of tokens. Empty statements (`;;`) are dropped. */
export function lex(text: string, dialect: LexerDialect): Lexed {
  const statements: Statement[] = [];
  let tokens: Token[] = [];
  let depth = 0;
  let unterminated = false;
  let executableComment = false;
  let i = 0;
  const n = text.length;
  const push = (kind: TokenKind, value: string) => tokens.push({ kind, text: value, depth });

  /** Reads a quoted run ending in `quote`, doubling to escape; returns the index after it. */
  const quoted = (start: number, quote: string, backslash: boolean): number => {
    let j = start + 1;
    while (j < n) {
      const char = text[j];
      if (backslash && char === "\\") {
        j += 2;
        continue;
      }
      if (char === quote) {
        if (text[j + 1] === quote) {
          j += 2;
          continue;
        }
        return j + 1;
      }
      j++;
    }
    unterminated = true;
    return n;
  };

  while (i < n) {
    const char = text[i] ?? "";
    const next = text[i + 1] ?? "";
    // Whitespace.
    if (/\s/.test(char)) {
      i++;
      continue;
    }
    // Line comments.
    if (
      (char === "-" &&
        next === "-" &&
        (!dialect.mysqlComments || /\s|^$/.test(text[i + 2] ?? ""))) ||
      ((dialect.mysqlComments || dialect.hashComments === true) && char === "#")
    ) {
      const end = text.indexOf("\n", i);
      i = end < 0 ? n : end + 1;
      continue;
    }
    // Block comments.
    if (char === "/" && next === "*") {
      if (
        dialect.mysqlComments &&
        (text[i + 2] === "!" || (text[i + 2] === "M" && text[i + 3] === "!"))
      ) {
        executableComment = true;
      }
      let level = 1;
      let j = i + 2;
      while (j < n && level > 0) {
        if (text[j] === "*" && text[j + 1] === "/") {
          level--;
          j += 2;
        } else if (dialect.nestedComments && text[j] === "/" && text[j + 1] === "*") {
          level++;
          j += 2;
        } else {
          j++;
        }
      }
      if (level > 0) unterminated = true;
      i = j;
      continue;
    }
    if (char === ";") {
      if (tokens.length > 0) statements.push({ tokens });
      tokens = [];
      depth = 0;
      i++;
      continue;
    }
    // Strings, including PostgreSQL's E'...' and prefixes such as N'...' and X'...'.
    if (char === "'") {
      const end = quoted(i, "'", dialect.backslashEscapes === "always");
      push("string", text.slice(i, end));
      i = end;
      continue;
    }
    if ((char === "E" || char === "e") && next === "'" && dialect.backslashEscapes !== "never") {
      const end = quoted(i + 1, "'", true);
      push("string", text.slice(i, end));
      i = end;
      continue;
    }
    if (char === '"') {
      const end = quoted(
        i,
        '"',
        dialect.backslashEscapes === "always" || dialect.backslashInNames === true,
      );
      // MySQL reads "..." as a string unless ANSI_QUOTES is on; either way it is not a keyword.
      push(dialect.mysqlComments ? "string" : "name", text.slice(i, end));
      i = end;
      continue;
    }
    if (char === "`" && dialect.backtickNames) {
      const end = quoted(i, "`", dialect.backslashInNames === true);
      push("name", text.slice(i, end));
      i = end;
      continue;
    }
    if (char === "[" && dialect.bracketNames) {
      const end = text.indexOf("]", i + 1);
      if (end < 0) unterminated = true;
      const stop = end < 0 ? n : end + 1;
      push("name", text.slice(i, stop));
      i = stop;
      continue;
    }
    if (char === "$" && dialect.dollarQuotes) {
      const tag = /^\$([A-Za-z_\u0080-￿][A-Za-z0-9_\u0080-￿]*)?\$/.exec(text.slice(i));
      const before = text[i - 1] ?? "";
      if (tag && !isWordPart(before)) {
        const end = text.indexOf(tag[0], i + tag[0].length);
        if (end < 0) unterminated = true;
        const stop = end < 0 ? n : end + tag[0].length;
        push("string", text.slice(i, stop));
        i = stop;
        continue;
      }
      const positional = /^\$\d+/.exec(text.slice(i));
      if (positional) {
        push("parameter", positional[0]);
        i += positional[0].length;
        continue;
      }
    }
    if (/\d/.test(char) || (char === "." && /\d/.test(next))) {
      const number = /^(0x[0-9a-f]+|\d*\.?\d+(e[+-]?\d+)?|\d+\.)/i.exec(text.slice(i));
      const value = number?.[0] ?? char;
      push("number", value);
      i += value.length;
      continue;
    }
    if (isWordStart(char)) {
      let j = i + 1;
      while (j < n && isWordPart(text[j] ?? "")) j++;
      push("word", text.slice(i, j).toUpperCase());
      i = j;
      continue;
    }
    if (char === "?") {
      push("parameter", "?");
      i++;
      continue;
    }
    if ((char === ":" || char === "@") && isWordStart(next) && text[i - 1] !== ":") {
      let j = i + 1;
      while (j < n && isWordPart(text[j] ?? "")) j++;
      push("parameter", text.slice(i, j));
      i = j;
      continue;
    }
    if (char === "(") {
      push("punctuation", "(");
      depth++;
      i++;
      continue;
    }
    if (char === ")") {
      depth = Math.max(0, depth - 1);
      push("punctuation", ")");
      i++;
      continue;
    }
    // Operators: keep runs such as `:=`, `<=`, `::` together.
    const operator = /^(:=|::|<=|>=|<>|!=|\|\||->>|->)/.exec(text.slice(i));
    const value = operator?.[0] ?? char;
    push("punctuation", value);
    i += value.length;
  }
  if (tokens.length > 0) statements.push({ tokens });
  return { statements, unterminated, executableComment };
}

/**
 * The keyword that decides what a statement does: its first word, or for a
 * `WITH` statement, the first word after its common table expressions (the
 * first of `SELECT`, `VALUES`, `TABLE`, `INSERT`, `UPDATE`, `DELETE`,
 * `REPLACE`, `MERGE` outside parentheses). Null when there is none.
 */
export function leadingKeyword(statement: Statement): string | null {
  const tokens = statement.tokens;
  let start = 0;
  // Leading parentheses: `(SELECT ...) UNION ...`.
  while (tokens[start]?.kind === "punctuation" && tokens[start]?.text === "(") start++;
  const first = tokens[start];
  if (first === undefined || first.kind !== "word") return null;
  if (first.text !== "WITH") return first.text;
  for (let i = start + 1; i < tokens.length; i++) {
    const token = tokens[i];
    if (token === undefined || token.kind !== "word" || token.depth !== first.depth) continue;
    if (MAIN_KEYWORDS.has(token.text)) return token.text;
  }
  return null;
}

const MAIN_KEYWORDS = new Set([
  "SELECT",
  "VALUES",
  "TABLE",
  "INSERT",
  "UPDATE",
  "DELETE",
  "REPLACE",
  "MERGE",
]);

/** Whether any word token at any depth is one of `words`. */
export function hasWord(statement: Statement, words: ReadonlySet<string>): boolean {
  return statement.tokens.some((token) => token.kind === "word" && words.has(token.text));
}
