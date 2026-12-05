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
 */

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
  readonly chunks: readonly Chunk[];
  readonly [fragment]: true;
}

const make = (chunks: readonly Chunk[]): Sql => ({ chunks }) as unknown as Sql;

/** A fragment from a template: its text is Novi's own; every interpolation is a fragment. */
export function sql(strings: TemplateStringsArray, ...values: Sql[]): Sql {
  const chunks: Chunk[] = [];
  strings.forEach((text, index) => {
    if (text !== "") chunks.push({ kind: "text", text });
    const value = values[index];
    if (value !== undefined) for (const chunk of value.chunks) chunks.push(chunk);
  });
  return make(chunks);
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

/** Fragments one after another, with a separator between them. */
export function join(parts: readonly Sql[], separator: string): Sql {
  const chunks: Chunk[] = [];
  parts.forEach((part, index) => {
    if (index > 0 && separator !== "") chunks.push({ kind: "text", text: separator });
    for (const chunk of part.chunks) chunks.push(chunk);
  });
  return make(chunks);
}

export const empty: Sql = make([]);

export const isEmpty = (fragment: Sql): boolean => fragment.chunks.length === 0;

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
  let text = "";
  const params: SqlParam[] = [];
  for (const chunk of fragment.chunks) {
    if (chunk.kind === "text") text += chunk.text;
    else if (chunk.kind === "ident") text += target.quoteIdentifier(chunk.name);
    else {
      const bound = target.bind(params.length + 1, chunk.value, chunk.type);
      params.push(bound.value);
      text += bound.text;
    }
  }
  return { text, params };
}

/** How many parameters a fragment binds. */
export const paramCount = (fragment: Sql): number =>
  fragment.chunks.reduce((count, chunk) => count + (chunk.kind === "param" ? 1 : 0), 0);
