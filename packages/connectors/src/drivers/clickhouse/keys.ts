/**
 * What a table's keys are made of, from the expressions ClickHouse keeps
 * them as (`system.tables`): `site, toStartOfHour(at)`, or, for a partition
 * key of several, `(toYYYYMM(day), region)`.
 */

type Token =
  | { kind: "name"; name: string }
  /** A word that calls a function: `toYYYYMM(`. */
  | { kind: "function"; name: string }
  | { kind: "sign"; text: string };

/**
 * Text and numbers, which name nothing, before words; a quoted name
 * escapes with a backslash, or by doubling its quote. A name may have
 * dots: a nested column's is `visits.at`.
 */
const TOKENS =
  /'(?:[^'\\]|\\.|'')*'|`((?:[^`\\]|\\.|``)*)`|"((?:[^"\\]|\\.|"")*)"|\d[\w.]*|([\p{L}_][\p{L}\p{N}_]*(?:\.[\p{L}_][\p{L}\p{N}_]*)*)(\s*\()?|[(),]/gsu;

const unquoted = (quoted: string) =>
  quoted.replace(/\\(.)|``|""/gs, (pair, escaped: string | undefined) => escaped ?? pair.charAt(0));

function tokensOf(expression: string): Token[] {
  const tokens: Token[] = [];
  for (const [text, ticked, quoted, word, call] of expression.matchAll(TOKENS)) {
    const name = ticked ?? quoted;
    if (name !== undefined) tokens.push({ kind: "name", name: unquoted(name) });
    else if (word !== undefined && call === undefined) tokens.push({ kind: "name", name: word });
    else if (word !== undefined) {
      tokens.push({ kind: "function", name: word }, { kind: "sign", text: "(" });
    } else if ("(),".includes(text)) tokens.push({ kind: "sign", text });
  }
  return tokens;
}

/** The parts between the commas of `tokens` that no parenthesis holds. */
function split(tokens: readonly Token[]): Token[][] {
  const parts: Token[][] = [[]];
  let depth = 0;
  for (const token of tokens) {
    if (token.kind === "sign" && token.text === "(") depth++;
    if (token.kind === "sign" && token.text === ")") depth--;
    if (depth === 0 && token.kind === "sign" && token.text === ",") parts.push([]);
    else parts.at(-1)?.push(token);
  }
  return parts;
}

/** `(a, b)` and `tuple(a, b)` as `a, b`; anything else as it is. */
function withoutTuple(tokens: Token[]): Token[] {
  const [first, second] = tokens;
  const called = first?.kind === "function" && first.name === "tuple";
  const open = called ? second : first;
  if (open?.kind !== "sign" || open.text !== "(") return tokens;
  const start = called ? 2 : 1;
  let depth = 1;
  for (let at = start; at < tokens.length; at++) {
    const token = tokens[at];
    if (token?.kind !== "sign") continue;
    if (token.text === "(") depth++;
    if (token.text === ")" && --depth === 0) {
      return at === tokens.length - 1 ? tokens.slice(start, at) : tokens;
    }
  }
  return tokens;
}

/**
 * The columns each part of a key names, the parts in the key's order and
 * the columns in the part's: `(day_utc, toDate(at))` is `[["day_utc"],
 * ["at"]]`. Names are compared whole and exactly, as ClickHouse compares
 * them; a function's name, text, and a word that is no column name none.
 */
export function keyParts(expression: string, columns: ReadonlySet<string>): string[][] {
  return split(withoutTuple(tokensOf(expression))).map((part) => [
    ...new Set(
      part.flatMap((token) =>
        token.kind === "name" && columns.has(token.name) ? [token.name] : [],
      ),
    ),
  ]);
}
