import type { NativeSyntax } from "@novi/core";

/**
 * A small SQL lexer that reads a language's strings, quoted names, and
 * comments as the language declares them (`NativeSyntax`: each engine's
 * dialect declares it for each of its languages, the server gives it to
 * the driver as `ConnectContext.syntax`, and the template reader of
 * `@novi/query` reads the same declaration), so that statements can be
 * split and their keywords read without being fooled by a semicolon in a
 * string or a keyword in a comment. It does not parse SQL: drivers use it
 * to refuse text the engine would otherwise accept, and the engine stays
 * the final judge.
 */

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
  /** Original SQL between statement separators, including its comments. */
  text: string;
  tokens: Token[];
}

/** What the lexer found that a driver may want to refuse. */
export interface Lexed {
  statements: Statement[];
  /** A string, quoted name, or comment that never ends. */
  unterminated: boolean;
  /** A comment whose text the server runs (`NativeSyntax.executableComments`). */
  executableComment: boolean;
}

const isWordStart = (char: string): boolean => /[A-Za-z_\u0080-￿]/.test(char);
const isWordPart = (char: string): boolean => /[A-Za-z0-9_$\u0080-￿]/.test(char);

/** Splits `text` into statements of tokens as `syntax` reads it. Empty statements (`;;`) are dropped. */
export function lex(text: string, syntax: NativeSyntax): Lexed {
  const statements: Statement[] = [];
  let tokens: Token[] = [];
  let start = 0;
  let depth = 0;
  let unterminated = false;
  let executableComment = false;
  let i = 0;
  const n = text.length;
  const push = (kind: TokenKind, value: string) => tokens.push({ kind, text: value, depth });
  const stringOf = (quote: string) => syntax.strings.find((each) => each.quote === quote);
  const names = new Set<string>(syntax.identifiers);
  const backslashInNames = syntax.identifierBackslash === true;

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

  /** Reads a string opened by three of `quote`, which three more end; returns the index after it. */
  const tripled = (start: number, quote: string, backslash: boolean): number => {
    let j = start + 3;
    while (j < n) {
      if (backslash && text[j] === "\\") j += 2;
      else if (text.startsWith(quote.repeat(3), j)) return j + 3;
      else j++;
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
        (!syntax.dashCommentNeedsSpace || /\s|^$/.test(text[i + 2] ?? ""))) ||
      (syntax.hashComments && char === "#")
    ) {
      const end = text.indexOf("\n", i);
      i = end < 0 ? n : end + 1;
      continue;
    }
    // Block comments, and comments whose text the server runs.
    if (char === "/" && next === "*") {
      if (
        syntax.executableComments &&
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
        } else if (syntax.nestedBlockComments && text[j] === "/" && text[j + 1] === "*") {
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
      if (tokens.length > 0) statements.push({ tokens, text: text.slice(start, i) });
      start = i + 1;
      tokens = [];
      depth = 0;
      i++;
      continue;
    }
    // `E'...'` strings, where a backslash escapes.
    if ((char === "E" || char === "e") && next === "'" && syntax.escapeStrings) {
      const end = quoted(i + 1, "'", true);
      push("string", text.slice(i, end));
      i = end;
      continue;
    }
    // `r'...'` strings, where nothing escapes: the first quote ends one.
    if (
      (char === "R" || char === "r") &&
      syntax.rawStrings === true &&
      stringOf(next) !== undefined
    ) {
      const close = text.indexOf(next, i + 2);
      if (close < 0) unterminated = true;
      const end = close < 0 ? n : close + 1;
      push("string", text.slice(i, end));
      i = end;
      continue;
    }
    // Strings; a prefix such as N'...' or X'...' is a word before one.
    const string = stringOf(char);
    if (string !== undefined) {
      const read = string.triple === true && text.startsWith(char.repeat(3), i) ? tripled : quoted;
      const end = read(i, char, string.backslash);
      push("string", text.slice(i, end));
      i = end;
      continue;
    }
    // Quoted names.
    if ((char === '"' || char === "`") && names.has(char)) {
      const end = quoted(i, char, backslashInNames);
      push("name", text.slice(i, end));
      i = end;
      continue;
    }
    if (char === "[" && names.has("[")) {
      let end = text.indexOf("]", i + 1);
      while (syntax.identifierBracketDoubled === true && end >= 0 && text[end + 1] === "]")
        end = text.indexOf("]", end + 2);
      if (end < 0) unterminated = true;
      const stop = end < 0 ? n : end + 1;
      push("name", text.slice(i, stop));
      i = stop;
      continue;
    }
    if (char === "$") {
      const tag = /^\$([A-Za-z_\u0080-\uffff][A-Za-z0-9_\u0080-\uffff]*)?\$/.exec(text.slice(i));
      if (syntax.dollarQuotes && tag && !isWordPart(text[i - 1] ?? "")) {
        const end = text.indexOf(tag[0], i + tag[0].length);
        if (end < 0) unterminated = true;
        const stop = end < 0 ? n : end + tag[0].length;
        push("string", text.slice(i, stop));
        i = stop;
        continue;
      }
      const positional = /^\$\d+/.exec(text.slice(i));
      if (positional && (syntax.placeholders.dollarNumber || syntax.dollarQuotes)) {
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
  if (tokens.length > 0) statements.push({ tokens, text: text.slice(start, i) });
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
