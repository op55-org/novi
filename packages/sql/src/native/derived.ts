import { NoviError } from "@novi/core";
import { lex } from "@novi/query";
import type { Dialect } from "../dialect.ts";
import { type Chunk, raw, type Sql, sql, withParts } from "../sql.ts";

/**
 * A SQL question's text as a subquery, for an engine whose subqueries take
 * neither a `WITH` of their own nor an `ORDER BY` alone
 * (`NativeColumns.plainSubqueries`). Both have one exact way out: the parts
 * of the `WITH` go to the head of the statement the question is embedded
 * in, and an order that ends in `OFFSET 0 ROWS` may be a subquery's. Text
 * read as anything else is left as it is, for the engine to answer for.
 */

/** One `name AS (…)` of a `WITH`. */
export interface NamedPart {
  /** As the engine compares names (`NativeColumns.key`). */
  key: string;
  /** As it is written, for a message. */
  name: string;
  sql: Sql;
}

export interface DerivedTable {
  /** The parts of its own `WITH`, in order. */
  parts: NamedPart[];
  /** The rest, which a subquery takes. */
  query: Sql;
  /** Every name in the text, as the engine compares names: what a part of another question may not be called. */
  names: ReadonlySet<string>;
}

type Placed = { chunk: Chunk; from: number; to: number };

/** A fragment's chunks in the order they render, each with its place in `text`; a bound value is a word of its own there. */
function flatten(fragment: Sql, dialect: Dialect): { placed: Placed[]; text: string } {
  const placed: Placed[] = [];
  const texts: string[] = [];
  let at = 0;
  const walk = (part: Sql) => {
    for (const each of part.parts) {
      if (!("kind" in each)) {
        walk(each);
        continue;
      }
      if (each.kind === "once") {
        walk(each.of);
        continue;
      }
      const text =
        each.kind === "text"
          ? each.text
          : each.kind === "ident"
            ? dialect.quoteIdentifier(each.name)
            : each.kind === "param"
              ? "@p "
              : "";
      placed.push({ chunk: each, from: at, to: at + text.length });
      texts.push(text);
      at += text.length;
    }
  };
  walk(fragment);
  return { placed, text: texts.join("") };
}

/** What renders between two places, which are never inside a name Novi quoted or a value. */
function slice(placed: readonly Placed[], from: number, to: number): Sql {
  const chunks: Chunk[] = [];
  for (const each of placed) {
    if (each.to <= from || each.from >= to) continue;
    chunks.push(
      each.chunk.kind === "text"
        ? {
            kind: "text",
            text: each.chunk.text.slice(Math.max(0, from - each.from), to - each.from),
          }
        : each.chunk,
    );
  }
  return withParts(chunks);
}

interface Word {
  /** In capitals, for a word outside quotes; else empty, which is no keyword. */
  word: string;
  name: string;
  from: number;
  to: number;
}
type Mark = { sign: "(" | ")" | "," | "other"; from: number; to: number };

/** The words, quoted names, and signs of the text, with its comments and constants left out. */
function tokensOf(text: string, dialect: Dialect): (Word | Mark)[] {
  // Its tags are values by now, so `[[` and `{{` are the language's own.
  const syntax = { ...dialect.syntax, optionalClauses: false };
  const spans: { kind: string; from: number; to: number }[] = [];
  lex(text, syntax, (kind, from, to) => spans.push({ kind, from, to }));
  const tokens: (Word | Mark)[] = [];
  const scan = /[\p{L}_@#][\p{L}\p{N}_@#$]*|\d[\w.]*|\S/gu;
  const plain = (from: number, to: number) => {
    scan.lastIndex = from;
    for (let m = scan.exec(text); m !== null && m.index < to; m = scan.exec(text)) {
      const [found] = m;
      const place = { from: m.index, to: m.index + found.length };
      if (/^[\p{L}_#]/u.test(found))
        tokens.push({ word: found.toUpperCase(), name: found, ...place });
      else tokens.push({ sign: "(),".includes(found) ? (found as "(") : "other", ...place });
    }
  };
  let at = 0;
  for (const { kind, from, to } of spans) {
    plain(at, from);
    if (kind === "identifier") {
      const [open, close] = [text[from], text[to - 1] ?? ""];
      const inner = text.slice(from + 1, to - 1);
      const name = open === close || close === "]" ? inner.replaceAll(close + close, close) : inner;
      tokens.push({ word: "", name, from, to });
    } else if (kind === "literal") tokens.push({ sign: "other", from, to });
    at = to;
  }
  plain(at, text.length);
  return tokens;
}

const isWord = (token: Word | Mark | undefined, word?: string): token is Word =>
  token !== undefined && "word" in token && (word === undefined || token.word === word);
const isSign = (token: Word | Mark | undefined, sign: Mark["sign"]): boolean =>
  token !== undefined && "sign" in token && token.sign === sign;

/** The place after the parenthesis that closes the one at `open`. */
function closing(tokens: readonly (Word | Mark)[], open: number): number | undefined {
  let depth = 0;
  for (let i = open; i < tokens.length; i++) {
    if (isSign(tokens[i], "(")) depth += 1;
    else if (isSign(tokens[i], ")") && --depth === 0) return i + 1;
  }
  return undefined;
}

/** Reads `text`, a SQL question's one statement, as `DerivedTable` says. */
export function derivedTable(text: Sql, dialect: Dialect): DerivedTable {
  const { key } = dialect.nativeColumns;
  const { placed, text: written } = flatten(text, dialect);
  const tokens = tokensOf(written, dialect);
  const names = new Set(tokens.flatMap((token) => ("name" in token ? [key(token.name)] : [])));
  const parts: NamedPart[] = [];
  let next = 0;
  if (isWord(tokens[0], "WITH")) {
    const found: NamedPart[] = [];
    let i = 1;
    for (;;) {
      const name = tokens[i];
      if (!isWord(name)) return { parts, query: text, names };
      i += 1;
      if (isSign(tokens[i], "(")) i = closing(tokens, i) ?? tokens.length;
      if (!isWord(tokens[i], "AS") || !isSign(tokens[i + 1], "(")) {
        return { parts, query: text, names };
      }
      const end = closing(tokens, i + 1);
      if (end === undefined) return { parts, query: text, names };
      const to = (tokens[end - 1] as Mark).to;
      found.push({ key: key(name.name), name: name.name, sql: slice(placed, name.from, to) });
      i = end;
      if (!isSign(tokens[i], ",")) break;
      i += 1;
    }
    parts.push(...found);
    next = i;
  }
  const start = tokens[next];
  let query = parts.length > 0 && start ? slice(placed, start.from, written.length) : text;
  if (sortedAlone(tokens.slice(next))) query = sql`${query}\n${raw("OFFSET 0 ROWS")}`;
  return { parts, query, names };
}

/** Whether the statement itself, not a part of it, has an order, and no limit or form of output that lets a subquery keep one. */
function sortedAlone(tokens: readonly (Word | Mark)[]): boolean {
  let depth = 0;
  let sorted = false;
  for (const [index, token] of tokens.entries()) {
    if (isSign(token, "(")) depth += 1;
    else if (isSign(token, ")")) depth -= 1;
    else if (depth !== 0 || !isWord(token)) continue;
    else if (token.word === "ORDER" && isWord(tokens[index + 1], "BY")) sorted = true;
    else if (token.word === "TOP" || token.word === "OFFSET") return false;
    else if (
      token.word === "FOR" &&
      ["XML", "JSON"].some((form) => isWord(tokens[index + 1], form))
    )
      return false;
  }
  return sorted;
}

/**
 * The refusal of a part of one question's `WITH` whose name another
 * question's text uses: at the head of one statement the part would answer
 * for both, and quietly change what the other reads.
 */
export const sharedName = (name: string, engine: string): NoviError =>
  new NoviError(
    "invalid-query",
    `Two SQL questions read together here both use the name “${name}”, one of them for a part of its WITH. ${engine} would read both as that part. Give the part another name in its SQL.`,
  );
