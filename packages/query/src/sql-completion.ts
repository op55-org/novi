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
const upper = (name: string) => name.replace(/[a-z]/g, (letter) => letter.toUpperCase());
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
  const bare = (name: string) =>
    syntax.identifierCase === "lower"
      ? lower(name)
      : syntax.identifierCase === "upper"
        ? upper(name)
        : name;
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
  /** How many names a schema has in the text at most: its catalog's and its own, or its own alone; any where names are paths. */
  const names = syntax.identifierPaths
    ? Number.POSITIVE_INFINITY
    : syntax.catalogs === true
      ? 2
      : 1;
  /** A table by the names written for it, its schema's joined as the catalog of tables holds them. */
  const tableOf = (written: readonly string[]): TableName => {
    // Several names of a path may stand in one pair of quotes.
    const parts = syntax.identifierPaths ? written.join(".").split(".") : written;
    return {
      schema: parts.length === 1 ? null : parts.slice(0, -1).join("."),
      name: parts[parts.length - 1] ?? "",
    };
  };
  for (let i = begin; i < (end < 0 ? tokens.length : end); i++) {
    if (!relationAt(i)) continue;
    const written = [tokens[i + 1]?.name];
    while (written.length <= names && tokens[i + 2 * written.length]?.text === ".") {
      written.push(tokens[i + 2 * written.length + 1]?.name);
    }
    if (!written.every((part) => part !== undefined)) continue;
    const table = tableOf(written);
    const { name } = table;
    reads.set(JSON.stringify([table.schema, name]), table);
    const next = i + 2 * written.length;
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
  const [first] = parts;
  if (first === undefined) return result;
  if (relation) return parts.length <= names ? { ...result, schema: parts.join(".") } : undefined;
  if (parts.length > names + 1) return undefined;
  // What follows a table's name in a path is a field, and then the fields within it, which are not offered alone.
  if (syntax.identifierPaths && parts.length > 1 && aliases.has(key(first))) return undefined;
  const table = parts.length === 1 ? aliases.get(key(first)) : tableOf(parts);
  if (table === null) return undefined;
  return { ...result, table: table ?? { schema: null, name: first } };
}
