/** An identifier in a catalog's CREATE TABLE, with its delimiter removed. */
function nameOf(token: string): string {
  if (token.startsWith("[")) return token.slice(1, -1);
  const quote = token[0];
  if (quote === '"' || quote === "'" || quote === "`")
    return token.slice(1, -1).replaceAll(quote + quote, quote);
  return token;
}

/**
 * The column collations of a stored CREATE TABLE. Null is the table
 * default, absence means unknown. Read only top-level column clauses:
 * commas and COLLATE inside expressions, keys, comments or quoted names
 * say nothing about how the column groups.
 */
export function columnCollations(
  ddl: unknown,
  rules?: {
    markStartsSpace: boolean;
    lastCollationWins: boolean;
  },
): Map<string, string | null> {
  const result = new Map<string, string | null>();
  if (typeof ddl !== "string" || !/^CREATE\s+TABLE\b/i.test(ddl)) return result;
  const token =
    /--[^\n]*|\/\*[\s\S]*?\*\/|"(?:""|[^"])*"|'(?:''|[^'])*'|`(?:``|[^`])*`|\[[^\]]*\]|\uFEFF|[\w$\u0080-\uffff]+|\S/g;
  let depth = 0;
  let clause: string[] = [];
  const seen = new Set<string>();
  for (const [word] of ddl.matchAll(token)) {
    // A mark at the start of a token can be whitespace. Inside a
    // bare identifier it belongs to that word, like a no-break space.
    if (word === "\uFEFF") {
      if (rules?.markStartsSpace) continue;
      return new Map();
    }
    if (word.startsWith("--") || word.startsWith("/*")) continue;
    if (word === "(") {
      depth++;
      continue;
    }
    if (word === ")") depth--;
    if ((word === ")" && depth === 0) || (word === "," && depth === 1)) {
      const [first, ...rest] = clause;
      if (first === undefined) return new Map();
      const name = nameOf(first);
      const collate = (t: string) => /^collate$/i.test(t);
      const at = rules?.lastCollationWins ? rest.findLastIndex(collate) : rest.findIndex(collate);
      const order = rest[at + 1];
      // A generated expression can have a collation of its own. A
      // qualified or repeated declaration needs the engine's own rules.
      if (seen.has(name) || rest.some((t) => /^as$/i.test(t))) result.delete(name);
      else if (at < 0) result.set(name, null);
      else if (
        order &&
        rest[at + 2] !== "." &&
        !rest.slice(at + 2).some((t) => /^collate$/i.test(t))
      )
        result.set(name, nameOf(order));
      seen.add(name);
      if (depth === 0) return result;
      clause = [];
    } else if (depth === 1 && word !== ")") clause.push(word);
  }
  // An incomplete declaration proves nothing about any column.
  return new Map();
}
