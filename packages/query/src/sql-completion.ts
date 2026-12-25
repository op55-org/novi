import type { NativeSyntax, TableName } from "@novi/core";
import { lex } from "./template.ts";

type Token = { start: number; text: string; name?: string; keyword?: string };

/** Names a catalog completion can read at the cursor in one SQL statement. */
export interface SqlCompletion {
  /** A table position, optionally after a schema and a dot. */
  relation: boolean;
  schema?: string;
  /** A qualified field position, resolved through any alias. */
  table?: TableName;
  /** Distinct tables that may supply unqualified fields. */
  reads: TableName[];
}

const lower = (name: string) => name.replace(/[A-Z]/g, (letter) => letter.toLowerCase());
const clauses = new Set(
  "as where group order having limit offset join left right inner outer full cross on using union except intersect natural window fetch for qualify".split(
    " ",
  ),
);

/**
 * Read the statement around the start of the unfinished word. Strings,
 * comments, and quoted names follow the template lexer, including any
 * separators they contain. Ambiguous qualifiers give no completion.
 */
export function sqlCompletion(
  text: string,
  from: number,
  syntax: NativeSyntax,
): SqlCompletion | undefined {
  const tokens: Token[] = [];
  const bare = (name: string) => (syntax.identifierCase === "lower" ? lower(name) : name);
  let offset = 0;
  let protectedPosition = false;
  const ordinary = (end: number) => {
    for (const match of text.slice(offset, end).matchAll(/[\p{L}_][\p{L}\p{N}_$]*|\S/gu)) {
      const word = match[0];
      const start = offset + match.index;
      if (/^[\p{L}_]/u.test(word))
        tokens.push({ start, text: word, name: bare(word), keyword: lower(word) });
      else tokens.push({ start, text: word });
    }
  };
  lex(text, syntax, (kind, start, end) => {
    ordinary(start);
    offset = end;
    if (start < from && from < end) protectedPosition = true;
    if (kind === "comment") return;
    if (kind === "literal") {
      tokens.push({ start, text: "?" });
      return;
    }
    const quote = text.charAt(start);
    const raw = text.slice(start + 1, end - 1);
    const name = syntax.identifierBackslash
      ? raw.replace(/\\(.)/gs, "$1")
      : raw.replaceAll(quote + quote, quote);
    tokens.push({ start, text: text.slice(start, end), name });
  });
  ordinary(text.length);
  if (protectedPosition) return undefined;
  const cursor = tokens.findIndex((token) => token.start >= from);
  const at = cursor < 0 ? tokens.length : cursor;
  const begin = tokens.slice(0, at).findLastIndex((token) => token.text === ";") + 1;
  const end = tokens.findIndex((token, i) => i >= at && token.text === ";");
  const relationAt = (index: number) =>
    tokens[index]?.keyword === "from" || tokens[index]?.keyword === "join";
  const aliases = new Map<string, TableName | null>();
  const reads = new Map<string, TableName>();
  const key = (name: string) => (syntax.identifierCase === "insensitive" ? lower(name) : name);
  /** The table a name of these parts is, in its schema; a path in one pair of quotes is parted too. */
  const tableAt = (parts: readonly string[]): TableName => {
    const path = syntax.identifierPaths ? parts.join(".") : undefined;
    if (path === undefined) {
      const [first = "", second] = parts;
      return second === undefined ? { schema: null, name: first } : { schema: first, name: second };
    }
    const dot = path.lastIndexOf(".");
    return { schema: dot < 0 ? null : path.slice(0, dot), name: path.slice(dot + 1) };
  };
  for (let i = begin; i < (end < 0 ? tokens.length : end); i++) {
    if (!relationAt(i)) continue;
    const first = tokens[i + 1]?.name;
    if (first === undefined) continue;
    const parts = [first];
    let next = i + 2;
    // A schema and a table; where names are paths, a schema of as many parts as it has.
    const most = syntax.identifierPaths ? Number.POSITIVE_INFINITY : 2;
    while (parts.length < most && tokens[next]?.text === ".") {
      const part = tokens[next + 1]?.name;
      if (part === undefined) break;
      parts.push(part);
      next += 2;
    }
    if (parts.length < most && tokens[next]?.text === ".") continue;
    const table = tableAt(parts);
    const { name } = table;
    reads.set(JSON.stringify([table.schema, name]), table);
    const alias = tokens[tokens[next]?.keyword === "as" ? next + 1 : next];
    const label = key(alias?.name && !clauses.has(alias.keyword ?? "") ? alias.name : name);
    aliases.set(label, aliases.has(label) ? null : table);
  }
  let index = at - 1;
  const parts: string[] = [];
  while (index > begin && tokens[index]?.text === ".") {
    const part = tokens[index - 1]?.name;
    if (part === undefined) return undefined;
    parts.unshift(part);
    index -= 2;
  }
  const relation = relationAt(index);
  const result = { relation, reads: [...reads.values()] };
  const [first, second] = parts;
  if (first === undefined) return result;
  const paths = syntax.identifierPaths !== undefined;
  if (relation) {
    return parts.length === 1 || paths ? { ...result, schema: parts.join(".") } : undefined;
  }
  if (parts.length > 2 && !paths) return undefined;
  // What follows a table's name is a field, and then the fields within it, which are not offered alone.
  if (paths && second !== undefined && aliases.has(key(first))) return undefined;
  const table = second === undefined ? aliases.get(key(first)) : tableAt(parts);
  if (table === null) return undefined;
  return { ...result, table: table ?? { schema: null, name: first } };
}
