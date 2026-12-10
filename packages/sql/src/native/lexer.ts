/**
 * A lexer for native queries: it knows a dialect's string literals, quoted
 * identifiers, and comments, so `{{name}}` inside a string or a comment is
 * text, not a template tag. It finds tags, optional clauses (`[[ … ]]`), and
 * placeholders the engine itself would read, which native text may not
 * contain (their values could not be bound safely).
 */

/** How a dialect writes the parts of SQL that can hide `{{`. */
export interface LexerSyntax {
  /** String quotes; `backslash` when a backslash escapes the next character. */
  strings: readonly { quote: "'" | '"'; backslash: boolean }[];
  /** `E'…'` strings, where a backslash escapes (PostgreSQL, DuckDB). */
  escapeStrings: boolean;
  /** `$tag$ … $tag$` strings (PostgreSQL, DuckDB). */
  dollarQuotes: boolean;
  /** Identifier quotes: `"…"`, `` `…` ``, `[…]`. */
  identifiers: readonly ('"' | "`" | "[")[];
  /** A backslash escapes the next character inside `"…"` and `` `…` `` names (ClickHouse). */
  identifierBackslash?: boolean | undefined;
  /** `--` starts a comment only before a space (MySQL). */
  dashCommentNeedsSpace: boolean;
  /** `#` starts a comment (MySQL). */
  hashComments: boolean;
  /** `/* … *\/` comments nest (PostgreSQL). */
  nestedBlockComments: boolean;
  /**
   * `/…/` is a regular expression, with a backslash escaping the next
   * character, where a list of names or a pattern may begin: after
   * `SELECT`, `FROM`, `BY`, `,`, `=~`, and `!~` (InfluxQL). Anywhere else
   * `/` divides.
   */
  regexes?: boolean | undefined;
  /** What the engine reads as a placeholder. */
  placeholders: {
    question: boolean;
    /** `$1` */
    dollarNumber: boolean;
    /** `:name`, `@name`, `$name` */
    named: readonly (":" | "@" | "$")[];
    /** `{name:Type}` (ClickHouse) */
    braces?: boolean | undefined;
  };
}

export type Token =
  /**
   * SQL text, strings, identifiers, and comments, kept as written; `blank`
   * when it is only space and comments.
   */
  | { kind: "text"; text: string; start: number; blank: boolean }
  /** `;` outside strings and comments: the end of a statement. */
  | { kind: "separator"; start: number }
  | { kind: "tag"; name: string; start: number; end: number }
  /** `[[` */
  | { kind: "open"; start: number }
  /** `]]` */
  | { kind: "close"; start: number }
  | { kind: "placeholder"; text: string; start: number };

export interface LexProblem {
  start: number;
  message: string;
}

const IDENT_CHAR = /[A-Za-z0-9_$]/;
const TAG = /\{\{\s*([A-Za-z_][A-Za-z0-9_]*)\s*\}\}/y;
const DOLLAR_TAG = /\$([A-Za-z_][A-Za-z0-9_]*)?\$/y;
const DOLLAR_NUMBER = /\$\d+/y;
const NAMED = /[:@$][A-Za-z_][A-Za-z0-9_]*/y;
const QUESTION = /\?\d*/y;
const BRACES = /\{\s*[A-Za-z_][A-Za-z0-9_]*\s*:[^}]*\}?/y;
/** What a regular expression may follow (`LexerSyntax.regexes`), as the last word or run of signs before it. */
const BEFORE_REGEX = /(^|^SELECT|^FROM|^BY|,|=~|!~)$/i;
/** The last word or run of signs before a regular expression, when it is not one of these. */
const OPERAND = "\u0000";

/** Splits native text into SQL text, statement separators, tags, optional-clause markers, and placeholders. */
export function lex(
  text: string,
  syntax: LexerSyntax,
): { tokens: Token[]; problems: LexProblem[] } {
  const tokens: Token[] = [];
  const problems: LexProblem[] = [];
  let buffer = "";
  let bufferStart = 0;
  let bufferBlank = true;
  const flush = () => {
    if (buffer !== "")
      tokens.push({ kind: "text", text: buffer, start: bufferStart, blank: bufferBlank });
    buffer = "";
    bufferBlank = true;
  };
  /** Keeps text as written; `blank` when it is space or a comment. */
  const keep = (from: number, to: number, blank = false) => {
    if (buffer === "") bufferStart = from;
    buffer += text.slice(from, to);
    if (!blank) bufferBlank = false;
  };
  const matchAt = (pattern: RegExp, at: number): RegExpExecArray | null => {
    pattern.lastIndex = at;
    return pattern.exec(text);
  };
  // The last word, or run of signs, outside space and comments, for
  // `regexes`: a string, a name, a tag, or a number is an operand, after
  // which `/` divides.
  let before = "";
  let beforeEnd = -1;
  const operand = (end: number) => {
    before = OPERAND;
    beforeEnd = end;
  };
  const sign = (at: number) => {
    const char = text[at] as string;
    const word = IDENT_CHAR.test(char);
    const last = before[before.length - 1];
    const joins =
      beforeEnd === at &&
      last !== undefined &&
      before !== OPERAND &&
      IDENT_CHAR.test(last) === word;
    before = joins ? before + char : char;
    beforeEnd = at + 1;
  };

  let i = 0;
  while (i < text.length) {
    const char = text[i] as string;
    const next = text[i + 1];
    const previous = i > 0 ? text[i - 1] : undefined;

    // Comments.
    if (char === "-" && next === "-") {
      const after = text[i + 2];
      if (!syntax.dashCommentNeedsSpace || after === undefined || /\s/.test(after)) {
        const end = lineEnd(text, i);
        keep(i, end, true);
        i = end;
        continue;
      }
    }
    if (char === "#" && syntax.hashComments) {
      const end = lineEnd(text, i);
      keep(i, end, true);
      i = end;
      continue;
    }
    if (char === "/" && next === "*") {
      const end = blockCommentEnd(text, i, syntax.nestedBlockComments);
      keep(i, end, true);
      i = end;
      continue;
    }

    // Regular expressions (InfluxQL).
    if (char === "/" && syntax.regexes === true && BEFORE_REGEX.test(before)) {
      const end = regexEnd(text, i);
      keep(i, end);
      operand(end);
      i = end;
      continue;
    }

    // Strings.
    const stringSyntax = syntax.strings.find((candidate) => candidate.quote === char);
    if (stringSyntax) {
      const escaped =
        stringSyntax.backslash ||
        (syntax.escapeStrings &&
          char === "'" &&
          (previous === "E" || previous === "e") &&
          !(i > 1 && IDENT_CHAR.test(text[i - 2] as string)));
      const end = quotedEnd(text, i, char, escaped);
      keep(i, end);
      operand(end);
      i = end;
      continue;
    }
    if (char === "$" && syntax.dollarQuotes && !(previous && IDENT_CHAR.test(previous))) {
      const open = matchAt(DOLLAR_TAG, i);
      if (open) {
        const close = text.indexOf(open[0], i + open[0].length);
        const end = close === -1 ? text.length : close + open[0].length;
        keep(i, end);
        operand(end);
        i = end;
        continue;
      }
    }

    // Optional clauses and tags (before bracketed identifiers: `[[` is never one).
    if (char === "[" && next === "[") {
      flush();
      tokens.push({ kind: "open", start: i });
      i += 2;
      continue;
    }
    if (char === "]" && next === "]") {
      flush();
      tokens.push({ kind: "close", start: i });
      i += 2;
      continue;
    }
    if (char === "{" && next === "{") {
      const tag = matchAt(TAG, i);
      flush();
      if (tag) {
        tokens.push({ kind: "tag", name: tag[1] as string, start: i, end: i + tag[0].length });
        i += tag[0].length;
        operand(i);
      } else {
        problems.push({ start: i, message: "`{{` must start a tag such as {{name}}." });
        keep(i, i + 2);
        i += 2;
      }
      continue;
    }

    // Quoted identifiers.
    if ((char === '"' || char === "`") && syntax.identifiers.includes(char)) {
      const end = quotedEnd(text, i, char, syntax.identifierBackslash === true);
      keep(i, end);
      operand(end);
      i = end;
      continue;
    }
    if (char === "[" && syntax.identifiers.includes("[")) {
      const close = text.indexOf("]", i + 1);
      const end = close === -1 ? text.length : close + 1;
      keep(i, end);
      operand(end);
      i = end;
      continue;
    }

    // Placeholders the engine would read.
    const placeholder =
      (char === "?" && syntax.placeholders.question ? matchAt(QUESTION, i) : null) ??
      (char === "$" && syntax.placeholders.dollarNumber ? matchAt(DOLLAR_NUMBER, i) : null) ??
      (char === "{" && syntax.placeholders.braces === true ? matchAt(BRACES, i) : null) ??
      ((char === ":" || char === "@" || char === "$") &&
      syntax.placeholders.named.includes(char) &&
      !(char === ":" && (next === ":" || previous === ":")) &&
      !(previous && IDENT_CHAR.test(previous))
        ? matchAt(NAMED, i)
        : null);
    if (placeholder) {
      flush();
      tokens.push({ kind: "placeholder", text: placeholder[0], start: i });
      i += placeholder[0].length;
      operand(i);
      continue;
    }

    if (char === ";") {
      flush();
      tokens.push({ kind: "separator", start: i });
      i += 1;
      before = "";
      continue;
    }

    const space = /\s/.test(char);
    keep(i, i + 1, space);
    if (!space) sign(i);
    i += 1;
  }
  flush();
  return { tokens, problems };
}

function lineEnd(text: string, from: number): number {
  const end = text.indexOf("\n", from);
  return end === -1 ? text.length : end;
}

function blockCommentEnd(text: string, from: number, nested: boolean): number {
  let depth = 0;
  let i = from;
  while (i < text.length) {
    if (text[i] === "/" && text[i + 1] === "*" && (nested || depth === 0)) {
      depth += 1;
      i += 2;
    } else if (text[i] === "*" && text[i + 1] === "/") {
      depth -= 1;
      i += 2;
      if (depth === 0) return i;
    } else i += 1;
  }
  return text.length;
}

/** The index after a regular expression `/…/` starting at `from`, where a backslash escapes the next character. */
function regexEnd(text: string, from: number): number {
  let i = from + 1;
  while (i < text.length) {
    if (text[i] === "\\") i += 2;
    else if (text[i] === "/") return i + 1;
    else i += 1;
  }
  return text.length;
}

/** The index after a quoted run starting at `from`; a doubled quote stands for one. */
function quotedEnd(text: string, from: number, quote: string, backslash: boolean): number {
  let i = from + 1;
  while (i < text.length) {
    const char = text[i];
    if (backslash && char === "\\") {
      i += 2;
      continue;
    }
    if (char === quote) {
      if (text[i + 1] === quote) {
        i += 2;
        continue;
      }
      return i + 1;
    }
    i += 1;
  }
  return text.length;
}
