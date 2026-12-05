import { NoviError } from "@novi/core";

/**
 * SQL fragments. Statements are built from fragments, never from strings:
 *
 * - text written by Novi's own code (`sql` template strings, `raw` for
 *   constants chosen from closed sets such as unit names),
 * - identifiers (`ident`), quoted by the dialect when rendered,
 * - bound values (`param`), which become placeholders.
 *
 * A template's interpolations must be fragments, so a string cannot slip
 * into a statement by accident. Placeholders are numbered only when the whole
 * statement is rendered, so fragments can be built in any order.
 *
 * A fragment is a tree that shares its parts: building one costs the number
 * of parts it is made of, not the size of what it holds, and a fragment used
 * twice is held once. Every fragment knows its rendered size, and one larger
 * than `MAX_STATEMENT_SIZE` is refused the moment it is made, so a statement
 * that would grow out of bounds stops before any of it is written out.
 */

/**
 * The most a statement may hold, in characters of text plus characters of
 * bound values. Questions people build compile to a few kilobytes; one that
 * reaches this is refused with a message asking to simplify it.
 */
export const MAX_STATEMENT_SIZE = 4_000_000;

/** A parameter of a statement, as drivers bind it. */
export type SqlParam = string | number | boolean | null;

/**
 * What a bound value stands for, which decides the cast a dialect writes
 * around its placeholder and the form the value is bound in:
 *
 * | Kind | Value given | Means |
 * | --- | --- | --- |
 * | `text` | string | Text. |
 * | `integer` | number | A whole number. |
 * | `number` | number | Any number. |
 * | `exact` | decimal digits as text (`-12.50`) | A number kept exactly, of any size a database's exact numbers hold. |
 * | `boolean` | boolean | True or false. |
 * | `date` | `YYYY-MM-DD` | A calendar day. |
 * | `local` | `YYYY-MM-DDTHH:MM:SS.sss` | A wall-clock date and time without a zone. |
 * | `instant` | epoch milliseconds | A point in time. |
 * | `zone` | string | An IANA time zone name. |
 */
export type ParamKind =
  | "text"
  | "integer"
  | "number"
  | "exact"
  | "boolean"
  | "date"
  | "local"
  | "instant"
  | "zone";

export type Chunk =
  | { kind: "text"; text: string }
  | { kind: "ident"; name: string }
  | { kind: "param"; value: string | number | boolean | null; type: ParamKind };

declare const fragment: unique symbol;

/** A piece of a statement. Make one with `sql`, `raw`, `ident`, `param`, or `join`. */
export interface Sql {
  /** Its chunks and fragments, in order. */
  readonly parts: readonly (Chunk | Sql)[];
  /** Characters it renders to, bound values included. */
  readonly size: number;
  /** Placeholders it binds. */
  readonly params: number;
  /** Whether it renders to nothing. */
  readonly empty: boolean;
  readonly [fragment]: true;
}

const isChunk = (part: Chunk | Sql): part is Chunk => "kind" in part;

/** What a placeholder and its value count towards a statement's size. */
const PARAM_SIZE = 8;

function chunkSize(chunk: Chunk): number {
  switch (chunk.kind) {
    case "text":
      return chunk.text.length;
    case "ident":
      return chunk.name.length + 2;
    case "param":
      return PARAM_SIZE + (typeof chunk.value === "string" ? chunk.value.length : 0);
  }
}

/** What a statement past `MAX_STATEMENT_SIZE` is refused with. */
export const STATEMENT_TOO_LARGE =
  "This question is too large to run: it would make a database query of more than a few megabytes. Simplify it: use fewer custom columns built on each other, fewer values in its lists, or fewer saved questions joined together.";

/** The error for a statement past `MAX_STATEMENT_SIZE`. */
export function statementTooLarge(): NoviError {
  return new NoviError("invalid-query", STATEMENT_TOO_LARGE, {
    details: { reason: "statement-too-large" },
  });
}

/** Whether an error is the refusal of a statement past `MAX_STATEMENT_SIZE`. */
export function isStatementTooLarge(error: unknown): boolean {
  return (
    error instanceof NoviError &&
    (error.details as { reason?: unknown } | undefined)?.reason === "statement-too-large"
  );
}

function make(parts: readonly (Chunk | Sql)[]): Sql {
  let size = 0;
  let params = 0;
  let empty = true;
  for (const part of parts) {
    if (isChunk(part)) {
      size += chunkSize(part);
      if (part.kind === "param") params += 1;
      empty = false;
    } else {
      size += part.size;
      params += part.params;
      if (!part.empty) empty = false;
    }
  }
  if (size > MAX_STATEMENT_SIZE) throw statementTooLarge();
  return { parts, size, params, empty } as unknown as Sql;
}

/** A fragment from a template: its text is Novi's own; every interpolation is a fragment. */
export function sql(strings: TemplateStringsArray, ...values: Sql[]): Sql {
  const parts: (Chunk | Sql)[] = [];
  strings.forEach((text, index) => {
    if (text !== "") parts.push({ kind: "text", text });
    const value = values[index];
    if (value !== undefined && !value.empty) parts.push(value);
  });
  return make(parts);
}

/**
 * Text written as it is. Only for constants Novi's code chooses from a
 * closed set (a unit's name, a function's name); never for anything a person
 * or a database supplied.
 */
export const raw = (text: string): Sql => make(text === "" ? [] : [{ kind: "text", text }]);

/**
 * One of a closed set of SQL words (a unit, a join keyword), looked up by
 * key. A key outside the set is a programming error, never text.
 */
export function word<K extends string>(table: Readonly<Record<K, string>>, key: K): Sql {
  if (!Object.hasOwn(table, key)) throw new Error(`There is no SQL word for "${key}".`);
  return raw(table[key]);
}

/** A real schema, table, or column name, quoted by the dialect exactly as given. */
export const ident = (name: string): Sql => make([{ kind: "ident", name }]);

/** A value, bound as a parameter of the statement. */
export const param = (value: string | number | boolean | null, type: ParamKind): Sql =>
  make([{ kind: "param", value, type }]);

/**
 * A number as a bound value. Whole numbers past 2^53 are bound as exact
 * digits: bound as doubles, a database compares its 64-bit integers with
 * them as doubles, and 9007199254740993 would equal 9007199254740992.
 */
export function numberParam(value: number): Sql {
  if (Number.isSafeInteger(value)) return param(value, "integer");
  if (Number.isInteger(value) && Math.abs(value) < 1e38) {
    return param(BigInt(value).toString(), "exact");
  }
  return param(value, "number");
}

/** Fragments one after another, with a separator between them. */
export function join(parts: readonly Sql[], separator: string): Sql {
  const joined: (Chunk | Sql)[] = [];
  parts.forEach((part, index) => {
    if (index > 0 && separator !== "") joined.push({ kind: "text", text: separator });
    if (!part.empty) joined.push(part);
  });
  return make(joined);
}

export const empty: Sql = make([]);

export const isEmpty = (fragment: Sql): boolean => fragment.empty;

/** How a dialect writes identifiers and placeholders when a statement is rendered. */
export interface RenderTarget {
  quoteIdentifier(name: string): string;
  /** The text for the parameter at `index` (from 1), and the value as the driver binds it. */
  bind(
    index: number,
    value: string | number | boolean | null,
    type: ParamKind,
  ): { text: string; value: SqlParam };
}

/** A statement's text and parameters. */
export interface RenderedSql {
  text: string;
  params: SqlParam[];
}

/** Writes a fragment out: identifiers quoted, placeholders numbered in order of appearance. */
export function render(fragment: Sql, target: RenderTarget): RenderedSql {
  const texts: string[] = [];
  const params: SqlParam[] = [];
  // Depth-first without recursion: shared fragments are written out at each use.
  const stack: { parts: readonly (Chunk | Sql)[]; next: number }[] = [
    { parts: fragment.parts, next: 0 },
  ];
  while (stack.length > 0) {
    const top = stack[stack.length - 1] as { parts: readonly (Chunk | Sql)[]; next: number };
    if (top.next >= top.parts.length) {
      stack.pop();
      continue;
    }
    const part = top.parts[top.next] as Chunk | Sql;
    top.next += 1;
    if (!isChunk(part)) {
      stack.push({ parts: part.parts, next: 0 });
      continue;
    }
    if (part.kind === "text") texts.push(part.text);
    else if (part.kind === "ident") texts.push(target.quoteIdentifier(part.name));
    else {
      const bound = target.bind(params.length + 1, part.value, part.type);
      params.push(bound.value);
      texts.push(bound.text);
    }
  }
  return { text: texts.join(""), params };
}

/** How many parameters a fragment binds. */
export const paramCount = (fragment: Sql): number => fragment.params;
