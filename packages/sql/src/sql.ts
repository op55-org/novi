import { NoviError, type ParamKind } from "@novi/core";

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
 * that would grow out of bounds stops before any of it is written out (or,
 * where it repeats a value to compute once, while it is).
 */

/**
 * The most a statement may hold, in characters of text plus characters of
 * bound values. Questions people build compile to a few kilobytes; one that
 * reaches this is refused with a message asking to simplify it.
 */
export const MAX_STATEMENT_SIZE = 4_000_000;

/** A parameter of a statement, as drivers bind it. */
export type SqlParam = string | number | boolean | null;

export type { ParamKind };

export type Chunk =
  | { kind: "text"; text: string }
  | { kind: "ident"; name: string }
  /**
   * Renders nothing: where the text after it came from in a native
   * template (`at`), and whether it is that text as written (`verbatim`) or
   * what a tag became. Rendering lists where each landed (`RenderedSql.marks`).
   */
  | { kind: "mark"; at: number; verbatim: boolean }
  /** A value to compute once where a statement can (`once`); written out in place elsewhere. */
  | { kind: "once"; of: Sql }
  | {
      kind: "param";
      value: string | number | boolean | null;
      type: ParamKind;
      /** For a `list`: the kind of each of its values. */
      element?: ParamKind | undefined;
      /**
       * For a `list` whose dialect names its values' type itself (a column's
       * own type): that name, which only that dialect's `bind` writes.
       */
      elementType?: string | undefined;
      /** Set for a table of Novi's own (`tableParam`). */
      table?: true | undefined;
    };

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
  /**
   * Whether computing it, or any part of it, may fail for some row
   * (`mayFail`): then a condition may keep it from that row, and it is not
   * computed for every row. A column of a source is taken to be readable in
   * each: a table's, a view's, one the source computes, a question's in SQL.
   * Where it is not, that table or question fails by itself, and no engine
   * promises an order of computing it. The mark is for what Novi's calls
   * make of the columns.
   */
  readonly mayFail: boolean;
  readonly [fragment]: true;
}

const isChunk = (part: Chunk | Sql): part is Chunk => "kind" in part;

/** What a placeholder and its value count towards a statement's size. */
const PARAM_SIZE = 8;

/** What a chunk counts towards a statement's size. */
export function chunkSize(chunk: Chunk): number {
  switch (chunk.kind) {
    case "text":
      return chunk.text.length;
    case "ident":
      return chunk.name.length + 2;
    case "param":
      return (
        PARAM_SIZE +
        (typeof chunk.value === "string" && chunk.table !== true ? chunk.value.length : 0)
      );
    case "mark":
      return 0;
    case "once":
      // What is read is its name. Where it is written out in place instead, `render` counts it.
      return PARAM_SIZE;
  }
}

/** What a statement past `MAX_STATEMENT_SIZE` is refused with. */
export const STATEMENT_TOO_LARGE =
  "This question is too large to run: it would make a database query of more than a few megabytes. Simplify it: use fewer custom columns built on each other, fewer values in its lists, or fewer saved questions joined together.";

/** The error for a statement past `MAX_STATEMENT_SIZE`. */
function statementTooLarge(): NoviError {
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
  let fails = false;
  for (const part of parts) {
    if (isChunk(part)) {
      if (part.kind === "mark") continue;
      size += chunkSize(part);
      if (part.kind === "param") params += 1;
      else if (part.kind === "once") {
        params += part.of.params;
        fails ||= part.of.mayFail;
      }
      empty = false;
    } else {
      size += part.size;
      params += part.params;
      if (!part.empty) empty = false;
      fails ||= part.mayFail;
    }
  }
  if (size > MAX_STATEMENT_SIZE) throw statementTooLarge();
  return { parts, size, params, empty, mayFail: fails } as unknown as Sql;
}

/** A fragment of the same kind as another, from its parts written anew (`compile/applied.ts`). */
export const withParts = (parts: readonly (Chunk | Sql)[]): Sql => make(parts);

/** `value`, marked as one whose computing may fail for some row (`Sql.mayFail`). */
export const mayFail = (value: Sql): Sql => (value.mayFail ? value : { ...value, mayFail: true });

/**
 * A value a dialect's writer repeats, to be computed once for each row and
 * read by a name, where the engine takes `CROSS APPLY` (`Dialect.applies`):
 * a statement then grows by the value once, not by each of its repeats.
 * Written out in place where the select it is in has nowhere to name it (a
 * join's condition, a row policy, a field filter). The value may be
 * computed for every row, also for one whose `CASE` would not reach it, so
 * a writer writes only what it guards itself so. Where what it is made of
 * may fail (`Sql.mayFail`), it is named but not held (`Dialect.heldValue`).
 */
export const once = (value: Sql): Sql => make([{ kind: "once", of: value }]);

/**
 * A fragment from a template: its text is Novi's own; every interpolation
 * is a fragment. A letter beyond ASCII is written as an escape (`\u1E9E`):
 * the server's build can write every other text so, and not a template's
 * with a tag, and one such letter doubles what the file it is in takes of
 * a server's memory.
 */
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

/**
 * `fragment`, marked as coming from `at` in a native template (see
 * `Chunk`): as written there when `verbatim`, or what a tag became.
 */
export const marked = (at: number, verbatim: boolean, fragment: Sql): Sql =>
  make([{ kind: "mark", at, verbatim }, fragment]);

/** A value, bound as a parameter of the statement. */
export const param = (value: string | number | boolean | null, type: ParamKind): Sql =>
  make([{ kind: "param", value, type }]);

/**
 * A table of Novi's own a dialect's functions read by position (letters and
 * their capitals, a zone's changes), bound as one value. No question makes
 * it larger, and a target that names its placeholders sends it once
 * however often a statement reads it, so it counts as its placeholder
 * towards the statement's size.
 */
export const tableParam = (value: string, type: ParamKind): Sql =>
  make([{ kind: "param", value, type, table: true }]);

/**
 * A list of values of kind `element`, written as the engine's text of a
 * list, bound as one (`Dialect.bindList`); `elementType`, where given, is
 * the engine's name of its values' type, chosen by the dialect that writes it.
 */
export const listParam = (text: string, element: ParamKind, elementType?: string): Sql =>
  make([{ kind: "param", value: text, type: "list", element, elementType }]);

/** The value and kind `fragment` binds, where it is one bound value and nothing else. */
export function soleParam(
  fragment: Sql,
): { value: string | number | boolean | null; type: ParamKind } | undefined {
  let part: Chunk | Sql = fragment;
  while (!isChunk(part)) {
    if (part.parts.length !== 1) return undefined;
    part = part.parts[0] as Chunk | Sql;
  }
  return part.kind === "param" && part.type !== "list"
    ? { value: part.value, type: part.type }
    : undefined;
}

/**
 * The refusal of an exact number a dialect cannot bind as it is written
 * (`RenderTarget.bind` of an `exact` value): `limit` says what the engine
 * holds. Nothing is rounded, saturated, or wrapped on the way in.
 */
export function numberOutOfRange(engine: string, text: string, limit: string): NoviError {
  return new NoviError(
    "invalid-query",
    `${engine} cannot hold the number ${text} exactly: it holds ${limit}. Use a number within that.`,
    { details: { reason: "number-out-of-range" } },
  );
}

/** Whether an error is the refusal of a number a dialect cannot hold (`numberOutOfRange`). */
export function isNumberOutOfRange(error: unknown): error is NoviError {
  return (
    error instanceof NoviError &&
    (error.details as { reason?: unknown } | undefined)?.reason === "number-out-of-range"
  );
}

/**
 * Whether a dialect binds these exact digits as they are written, for a
 * caller that must answer for a number before the statement is written
 * (a row policy's value is an administrator's, not the person's who runs).
 */
export function holdsExactNumber(target: Pick<RenderTarget, "bind">, digits: string): boolean {
  try {
    target.bind(1, digits, "exact");
    return true;
  } catch (error) {
    if (isNumberOutOfRange(error)) return false;
    throw error;
  }
}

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

/** A whole number bound exactly: as a number where it is a safe integer, else as its digits. */
export function wholeParam(value: bigint): Sql {
  const number = Number(value);
  return Number.isSafeInteger(number) && BigInt(number) === value
    ? param(number, "integer")
    : param(value.toString(), "exact");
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
  /**
   * The text for the parameter at `index` (from 1), and the value as the
   * driver binds it; `element` is the kind of a `list`'s values, and
   * `elementType` the dialect's own name of their type, where it gave one
   * (`listParam`).
   */
  bind(
    index: number,
    value: string | number | boolean | null,
    type: ParamKind,
    element?: ParamKind,
    elementType?: string,
  ): { text: string; value: SqlParam };
  /**
   * Whether a placeholder names its parameter by number (`$2`, `?2`,
   * `{p2:String}`), so one parameter can be written in several places: a
   * value bound more than once in a statement is then sent once. Leave it
   * out where placeholders are matched to values in order (`?`).
   */
  namesParams?: boolean;
}

/** A statement's text, its parameters, and what each parameter stands for. */
export interface RenderedSql {
  text: string;
  params: SqlParam[];
  /** The kind of each parameter, by position, as the compiler knew it. */
  kinds: ParamKind[];
  /**
   * Where the fragment's marks landed, in order: the index in `text`, and
   * the mark's place in its template. Absent when it had none.
   */
  marks?: readonly { rendered: number; at: number; verbatim: boolean }[];
}

/** Writes a fragment out: identifiers quoted, placeholders numbered in order of appearance. */
export function render(fragment: Sql, target: RenderTarget): RenderedSql {
  const texts: string[] = [];
  const params: SqlParam[] = [];
  const kinds: ParamKind[] = [];
  const marks: { rendered: number; at: number; verbatim: boolean }[] = [];
  let length = 0;
  const write = (text: string) => {
    texts.push(text);
    length += text.length;
    // A value to compute once counted as its name, and is written out in full here.
    if (length > MAX_STATEMENT_SIZE) throw statementTooLarge();
  };
  // Each value's number, where the target can write one number twice.
  const numbered = new Map<string, number>();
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
    if (part.kind === "once") {
      stack.push({ parts: part.of.parts, next: 0 });
      continue;
    }
    if (part.kind === "text") write(part.text);
    else if (part.kind === "ident") write(target.quoteIdentifier(part.name));
    else if (part.kind === "mark") {
      marks.push({ rendered: length, at: part.at, verbatim: part.verbatim });
    } else {
      const key =
        target.namesParams === true
          ? paramKey(part.value, part.type, `${part.element ?? ""}:${part.elementType ?? ""}`)
          : undefined;
      const known = key === undefined ? undefined : numbered.get(key);
      if (known !== undefined) {
        write(target.bind(known, part.value, part.type, part.element, part.elementType).text);
        continue;
      }
      const bound = target.bind(
        params.length + 1,
        part.value,
        part.type,
        part.element,
        part.elementType,
      );
      params.push(bound.value);
      kinds.push(part.type);
      write(bound.text);
      if (key !== undefined) numbered.set(key, params.length);
    }
  }
  return marks.length > 0
    ? { text: texts.join(""), params, kinds, marks }
    : { text: texts.join(""), params, kinds };
}

/**
 * What makes two bound values one: their kind (with a list's element kind
 * and type), their type in JavaScript, and the value itself.
 */
const paramKey = (
  value: string | number | boolean | null,
  type: ParamKind,
  element: string,
): string => `${type}:${element}:${typeof value}:${Object.is(value, -0) ? "-0" : String(value)}`;
