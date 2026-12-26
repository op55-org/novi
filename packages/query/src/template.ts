import type { NativeSyntax, TemplateTag } from "@novi/core";
import type { Diagnostic } from "./diagnostics.ts";

/**
 * Reading native queries: text in a data source's own language with
 * template tags. The lexer knows a dialect's strings, quoted names, and
 * comments (`NativeSyntax`, which each engine declares), so `{{name}}`
 * inside a string or a comment is text, not a tag. It finds tags, optional
 * clauses (`[[ … ]]` around a tag), statement separators, and placeholders
 * the engine itself would read, which native text may not hold (their
 * values could not be bound safely). Text with no tag in it is never
 * changed: `[[ … ]]` with no tag between is the language's own (a nested
 * array). The server renders with it and the SQL editor finds tags with
 * it, so both read a template the same way.
 */

export type TemplateToken =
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

/** What is wrong at a place in the text, in words for the person. */
export interface LexProblem {
  start: number;
  message: string;
}

const IDENT_CHAR = /[A-Za-z0-9_$]/;
/** What ends a value or a quoted name, after which a `:` may read a part of it (`placeholders.paths`). */
const ENDS_VALUE = /[\])"'`]/;
const TAG = /\{\{\s*([A-Za-z_][A-Za-z0-9_]*)\s*\}\}/y;
const DOLLAR_TAG = /\$([A-Za-z_][A-Za-z0-9_]*)?\$/y;
const DOLLAR_NUMBER = /\$\d+/y;
const NAMED = /[:@$][A-Za-z_][A-Za-z0-9_]*/y;
const QUESTION = /\?\d*/y;
const BRACES = /\{\s*[A-Za-z_][A-Za-z0-9_]*\s*:[^}]*\}?/y;
/** The last word or run of signs before a regular expression, when it is not one of these. */
const OPERAND = "\u0000";

/** Splits native text into SQL text, statement separators, tags, optional-clause markers, and placeholders. */
export function lex(
  text: string,
  syntax: NativeSyntax,
  /** Protected spans for readers of the SQL around a template's tags. */
  span?: (kind: "comment" | "literal" | "identifier", from: number, to: number) => void,
): { tokens: TemplateToken[]; problems: LexProblem[] } {
  const tokens: TemplateToken[] = [];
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
        span?.("comment", i, end);
        keep(i, end, true);
        i = end;
        continue;
      }
    }
    if (char === "#" && syntax.hashComments) {
      const end = lineEnd(text, i);
      span?.("comment", i, end);
      keep(i, end, true);
      i = end;
      continue;
    }
    if (char === "/" && next === "*") {
      const end = blockCommentEnd(text, i, syntax.nestedBlockComments);
      span?.("comment", i, end);
      keep(i, end, true);
      i = end;
      continue;
    }

    // Regular expressions (InfluxQL).
    if (char === "/" && syntax.regexes !== undefined && regexMayBegin(before, syntax.regexes)) {
      const end = regexEnd(text, i);
      span?.("literal", i, end);
      keep(i, end);
      operand(end);
      i = end;
      continue;
    }

    // Strings.
    const stringSyntax = syntax.strings.find((candidate) => candidate.quote === char);
    if (stringSyntax) {
      // A prefix is a letter of its own before the quote, not a name's last.
      const prefix =
        i > 1 && IDENT_CHAR.test(text[i - 2] as string) ? undefined : previous?.toLowerCase();
      const escaped =
        stringSyntax.backslash || (syntax.escapeStrings && char === "'" && prefix === "e");
      const end =
        syntax.rawStrings === true && prefix === "r"
          ? rawEnd(text, i, char)
          : stringSyntax.triple === true && text.startsWith(char.repeat(3), i)
            ? tripledEnd(text, i, char, escaped)
            : quotedEnd(text, i, char, escaped);
      span?.("literal", i, end);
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
        span?.("literal", i, end);
        keep(i, end);
        operand(end);
        i = end;
        continue;
      }
    }

    // Optional clauses and tags (before bracketed identifiers: `[[` is never one). Whether a
    // pair of brackets is a clause, or the language's own text, is settled once every tag
    // is found (`clauses`).
    if (char === "[" && next === "[" && syntax.optionalClauses) {
      flush();
      tokens.push({ kind: "open", start: i });
      i += 2;
      continue;
    }
    if (char === "]" && next === "]" && syntax.optionalClauses) {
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
      span?.("identifier", i, end);
      keep(i, end);
      operand(end);
      i = end;
      continue;
    }
    if (char === "[" && syntax.identifiers.includes("[")) {
      const end = bracketEnd(text, i, syntax.identifierBracketDoubled === true);
      span?.("identifier", i, end);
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
      !(
        char === ":" &&
        (next === ":" ||
          previous === ":" ||
          (syntax.placeholders.paths === true && previous && ENDS_VALUE.test(previous)))
      ) &&
      !(char === "@" && previous === "@" && syntax.placeholders.serverValues === true) &&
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
  return { tokens: clauses(tokens), problems };
}

/**
 * The optional clauses among the bracket pairs the lexer found: a pair is
 * one when a tag stands between its brackets. A pair with no tag between
 * them is the language's own text (`ARRAY[[1,2],[3,4]]`, `a[[1]]`), and so
 * is a bracket with no partner, unless a tag stands where its partner
 * would be (after a `[[`, before a `]]`): that is a clause left open or
 * closed twice, which `templateTags` reports.
 */
function clauses(tokens: TemplateToken[]): TemplateToken[] {
  const kept = new Set<number>();
  const tagsBefore: number[] = [];
  let tags = 0;
  for (const token of tokens) {
    tagsBefore.push(tags);
    if (token.kind === "tag") tags += 1;
  }
  const between = (from: number, to: number) => (tagsBefore[to] ?? 0) - (tagsBefore[from] ?? 0);
  const open: number[] = [];
  tokens.forEach((token, index) => {
    if (token.kind === "open") open.push(index);
    else if (token.kind === "close") {
      const from = open.pop();
      if (from === undefined) {
        if (between(0, index) > 0) kept.add(index);
      } else if (between(from, index) > 0) {
        kept.add(from);
        kept.add(index);
      }
    }
  });
  for (const from of open) if (tags - (tagsBefore[from] ?? 0) > 0) kept.add(from);

  // Brackets that are not a clause become text, joined to the text beside them.
  const result: TemplateToken[] = [];
  tokens.forEach((token, index) => {
    const bracket = token.kind === "open" ? "[[" : token.kind === "close" ? "]]" : null;
    const piece: TemplateToken =
      bracket !== null && !kept.has(index)
        ? { kind: "text", text: bracket, start: token.start, blank: false }
        : token;
    const last = result[result.length - 1];
    if (
      piece.kind === "text" &&
      last?.kind === "text" &&
      last.start + last.text.length === piece.start
    ) {
      result[result.length - 1] = {
        kind: "text",
        text: last.text + piece.text,
        start: last.start,
        blank: last.blank && piece.blank,
      };
    } else result.push(piece);
  });
  return result;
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

/**
 * Whether a regular expression may begin after `before`, the last word or
 * run of signs (`NativeSyntax.regexes`): at the start, after a word the
 * language names, or after a run of signs that ends with a sign it names.
 */
function regexMayBegin(before: string, regexes: NonNullable<NativeSyntax["regexes"]>): boolean {
  if (before === "") return true;
  if (before === OPERAND) return false;
  if (IDENT_CHAR.test(before[0] as string)) {
    const word = before.toUpperCase();
    return regexes.afterWords.some((after) => after.toUpperCase() === word);
  }
  return regexes.afterSigns.some((after) => before.endsWith(after));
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

/** The end of a string opened by three of `quote`, which three more end. */
function tripledEnd(text: string, from: number, quote: string, backslash: boolean): number {
  let i = from + 3;
  while (i < text.length) {
    if (backslash && text[i] === "\\") i += 2;
    else if (text.startsWith(quote.repeat(3), i)) return i + 3;
    else i += 1;
  }
  return text.length;
}

/** The index after a `[…]` name starting at `from`; `]]` stands for one `]` where `doubled`. */
function bracketEnd(text: string, from: number, doubled: boolean): number {
  let close = text.indexOf("]", from + 1);
  while (doubled && close !== -1 && text[close + 1] === "]") close = text.indexOf("]", close + 2);
  return close === -1 ? text.length : close + 1;
}

/** The index after a raw string starting at `from`: nothing escapes in one, so its first quote ends it. */
function rawEnd(text: string, from: number, quote: string): number {
  const close = text.indexOf(quote, from + 1);
  return close === -1 ? text.length : close + 1;
}

/** A tag's use in the text. */
export interface TagUse {
  name: string;
  /** Inside an optional clause. */
  optional: boolean;
  /** Where `{{` starts. */
  start: number;
  /** Where the tag ends, after `}}`. */
  end: number;
}

/**
 * The tags a native query's text uses, in order, their names once each in
 * the order they first appear, and what is wrong with the text: a `{{`
 * that starts no tag, nested or unclosed optional clauses, the engine's
 * own placeholders, and any tag at all in a language that takes none
 * (`NativeSyntax.tagKinds`). A diagnostic's path is `text[start]`, the
 * place in the text it is about.
 */
export function templateTags(
  text: string,
  syntax: NativeSyntax,
): { uses: TagUse[]; names: string[]; diagnostics: Diagnostic[] } {
  const { tokens, problems } = lex(text, syntax);
  const diagnostics: Diagnostic[] = problems.map((problem) =>
    textProblem(problem.start, problem.message),
  );
  const uses: TagUse[] = [];
  let open: number | undefined;
  for (const token of tokens) {
    if (token.kind === "open") {
      if (open !== undefined)
        diagnostics.push(textProblem(token.start, "Optional clauses `[[ … ]]` cannot be nested."));
      open = token.start;
    } else if (token.kind === "close") {
      if (open === undefined)
        diagnostics.push(textProblem(token.start, "`]]` closes no optional clause."));
      open = undefined;
    } else if (token.kind === "tag") {
      uses.push({
        name: token.name,
        optional: open !== undefined,
        start: token.start,
        end: token.end,
      });
      if (syntax.tagKinds.length === 0) {
        diagnostics.push(
          textProblem(
            token.start,
            "This language takes no variables: its engine takes no values apart from the text, and Novi never writes one into it. Write the value in the query instead.",
          ),
        );
      }
    } else if (token.kind === "placeholder") {
      diagnostics.push(
        textProblem(
          token.start,
          `Write a tag such as {{value}} instead of the placeholder ${token.text}.`,
        ),
      );
    }
  }
  if (open !== undefined)
    diagnostics.push(textProblem(open, "An optional clause `[[` is not closed with `]]`."));
  const names = [...new Set(uses.map((use) => use.name))];
  return { uses, names, diagnostics };
}

/** A diagnostic about the place `start` in a native query's text. */
export function textProblem(start: number, message: string): Diagnostic {
  return { path: `text[${start}]`, code: "invalid-clause", message, severity: "error" };
}

/** The place in the text a diagnostic's path names (`text[12]`); undefined for any other path. */
export function textPlace(path: string): number | undefined {
  const match = /^text\[(\d+)\]$/.exec(path);
  return match ? Number(match[1]) : undefined;
}

/**
 * Whether lexed text holds more than one statement: a separator anywhere
 * but at the end, after which only space and comments may follow. Gives
 * the last separator's place when it does; undefined for one statement,
 * with or without a `;` at its end.
 */
export function extraStatement(tokens: readonly TemplateToken[]): number | undefined {
  const separators = tokens.filter((token) => token.kind === "separator");
  const last = separators[separators.length - 1];
  if (last === undefined) return undefined;
  const after = tokens.filter((token) => token.start > last.start);
  const trailing = after.every((token) => token.kind === "text" && token.blank);
  return separators.length > 1 || !trailing ? last.start : undefined;
}

/**
 * Words some engine reserves, which a name written bare could be read as.
 * A name among them is quoted; quoting one an engine does not reserve is
 * harmless, so the list errs towards more.
 */
const RESERVED = new Set(
  (
    "all alter analyse analyze and any array as asc asymmetric authorization between both by " +
    "case cast check collate column connect constraint create cross current current_catalog " +
    "current_date current_role current_schema current_time current_timestamp current_user " +
    "database default deferrable delete desc distinct div do drop else end except exists " +
    "false fetch following for foreign from full grant group groups having ilike in increment " +
    "index inner insert " +
    "intersect interval into is isnull join key keys lateral leading left like limit " +
    "assert_rows_modified at contains cube define enum escape exclude extract graph_table " +
    "grouping hash if ignore localtime localtimestamp lookup merge minus mod natural new no " +
    "not notnull null nulls of offset on only or order outer over overlaps partition placing " +
    "preceding primary proto qualify range rank recursive references regexp respect " +
    "returning revoke right rlike rollup row rows sample schema select session_user set " +
    "similar some start struct symmetric system table tablesample then to trailing treat " +
    "trigger true try_cast unbounded union unique unnest update user using values variadic " +
    "verbose when whenever where window with within"
  ).split(" "),
);

/** The parts of a name that are quoted each by itself: itself alone, unless the syntax reads names as paths. */
function nameParts(name: string, syntax: NativeSyntax): string[] {
  const paths = syntax.identifierPaths;
  if (paths === undefined) return [name];
  const first =
    paths.first === undefined ? undefined : new RegExp(`^(?:${paths.first})`).exec(name)?.[0];
  const parts = first ? [first, ...name.slice(first.length + 1).split(".")] : name.split(".");
  // An empty part is no name, so the dots are the name's own: quoted whole, it matches nothing.
  return parts.includes("") ? [name] : parts;
}

/**
 * A name in the syntax's first identifier quote, its quotes escaped; a path
 * part by part (`NativeSyntax.identifierPaths`).
 */
export const quotedName = (name: string, syntax: NativeSyntax): string =>
  nameParts(name, syntax)
    .map((part) => quotedPart(part, syntax))
    .join(".");

/**
 * A table's or a column's name as SQL of this syntax writes it: bare when
 * it is a plain lower-case name that no engine reserves, else quoted as
 * `quotedName` quotes it, a path part by part. A bare name of lower-case
 * letters is read as itself by engines that fold unquoted names to lower
 * case and by those that keep or ignore case; one that folds them to upper
 * case (`identifierCase`) reads itself only in upper case.
 */
export const sqlName = (name: string, syntax: NativeSyntax): string => {
  const plain = syntax.identifierCase === "upper" ? /^[A-Z_][A-Z0-9_]*$/ : /^[a-z_][a-z0-9_]*$/;
  return nameParts(name, syntax)
    .map((part) =>
      plain.test(part) && !RESERVED.has(part.toLowerCase()) ? part : quotedPart(part, syntax),
    )
    .join(".");
};

function quotedPart(name: string, syntax: NativeSyntax): string {
  const quote = syntax.identifiers[0] ?? '"';
  if (quote === "[") return `[${name.replaceAll("]", "]]")}]`;
  const escaped = syntax.identifierBackslash
    ? name.replaceAll("\\", "\\\\").replaceAll(quote, `\\${quote}`)
    : name.replaceAll(quote, quote + quote);
  return `${quote}${escaped}${quote}`;
}

/**
 * The names SQL of this syntax writes for a schema, outermost first, each
 * quoted apart: its catalog and itself where schemas are kept in catalogs
 * (`NativeSyntax.catalogs`), else its one name whatever it holds.
 */
export function schemaPath(schema: string, syntax: Pick<NativeSyntax, "catalogs">): string[] {
  const dot = syntax.catalogs === true ? schema.indexOf(".") : -1;
  return dot < 0 ? [schema] : [schema.slice(0, dot), schema.slice(dot + 1)];
}

/** A table as SQL of this syntax names it: in its schema, when it has one. */
export function sqlTableName(
  table: { schema: string | null; name: string },
  syntax: NativeSyntax,
): string {
  const path = table.schema === null ? [] : schemaPath(table.schema, syntax);
  return [...path, table.name].map((name) => sqlName(name, syntax)).join(".");
}

/** Which value a placeholder says it stands for; undefined for one that stands for the next. */
function numberOf(placeholder: string, syntax: NativeSyntax): number | undefined {
  const { numbered } = syntax.placeholders;
  const digits = placeholder.startsWith(":")
    ? numbered !== undefined && placeholder.startsWith(numbered)
      ? /^\d+$/.exec(placeholder.slice(numbered.length))?.[0]
      : undefined
    : /\d+/.exec(placeholder)?.[0];
  return digits === undefined ? undefined : Number(digits);
}

/** A value bound to a compiled statement's placeholder. */
type BoundValue = string | number | boolean | null;

/**
 * A compiled statement (text with the engine's placeholders, and the values
 * bound to them) as a native query's text and tags: each placeholder
 * becomes a value tag (`{{value1}}`, …) whose default is the value it was
 * bound to, typed by that value, so the values stay bound and nothing is
 * written into the text. A placeholder bound to nothing is written `NULL`.
 * One that says its number (`$2`, `?2`, `{p2:Int64}`, and `:p2` where the
 * engine declares that form, `placeholders.numbered`) is that value, so the
 * same placeholder written twice is one tag; others stand for the values in
 * order.
 */
export function templateFromStatement(
  statement: { text: string; params: readonly BoundValue[] },
  syntax: NativeSyntax,
): { text: string; tags: TemplateTag[] } {
  const { tokens } = lex(statement.text, syntax);
  const tags = new Map<number, TemplateTag>();
  let text = "";
  let sequence = 0;
  for (const token of tokens) {
    if (token.kind === "text") text += token.text;
    else if (token.kind === "separator") text += ";";
    else if (token.kind === "open") text += "[[";
    else if (token.kind === "close") text += "]]";
    else if (token.kind === "tag") text += statement.text.slice(token.start, token.end);
    else {
      sequence += 1;
      const index = numberOf(token.text, syntax) ?? sequence;
      const value = statement.params[index - 1];
      if (value === undefined || value === null) {
        text += "NULL";
        continue;
      }
      let tag = tags.get(index);
      if (!tag) {
        tag = {
          name: `value${tags.size + 1}`,
          kind: "value",
          type:
            typeof value === "number" ? "number" : typeof value === "boolean" ? "boolean" : "text",
          default: value,
        };
        tags.set(index, tag);
      }
      text += `{{${tag.name}}}`;
    }
  }
  return { text, tags: [...tags.values()] };
}
