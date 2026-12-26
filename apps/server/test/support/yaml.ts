/**
 * Reads the YAML the deployment files are written in (`deploy/`), so tests
 * can check them without Docker, an AWS account, or a YAML library, which
 * nothing else here needs: block and one-line flow collections, plain and
 * quoted scalars, folded and literal text, comments, anchors, and tags.
 * Anything else throws rather than being read some other way.
 *
 * A tag is CloudFormation's short form, given as its long one: `!Ref X` is
 * `{ Ref: "X" }`, `!If [a, b, c]` is `{ "Fn::If": ["a", "b", "c"] }`.
 */

export type Yaml = null | boolean | number | string | Yaml[] | { [key: string]: Yaml };

const KEY = /^("[^"]*"|[^\s"'#&*!|>%@`{}[\],-][^\s:]*(?::+[^\s:]+)*):(?:\s+(.*))?$/;

/** `text` without a comment at its end; a `#` inside quotes or a word is none. */
function withoutComment(text: string): string {
  let quote: string | null = null;
  for (let at = 0; at < text.length; at++) {
    const char = text[at] as string;
    if (quote !== null) {
      if (char === "\\" && quote === '"') at++;
      else if (char === quote) quote = null;
    } else if ((char === '"' || char === "'") && /(^|[\s,:[{])$/.test(text.slice(0, at))) {
      quote = char;
    } else if (char === "#" && (at === 0 || /\s/.test(text[at - 1] as string))) {
      return text.slice(0, at).trimEnd();
    }
  }
  if (quote !== null) throw new Error(`A quote is not closed on one line: ${text}`);
  return text.trimEnd();
}

function plain(text: string): Yaml {
  if (text === "" || text === "null" || text === "~") return null;
  if (text === "true" || text === "false") return text === "true";
  return /^-?(0|[1-9]\d*)(\.\d+)?$/.test(text) ? Number(text) : text;
}

const tagged = (tag: string, value: Yaml): Yaml =>
  tag === "Ref" || tag === "Condition" ? { [tag]: value } : { [`Fn::${tag}`]: value };

/** The lines of a folded text (`>`): joined by spaces, a blank one a line's end. */
function folded(lines: readonly string[]): string {
  let text = "";
  for (const line of lines) {
    if (line === "") text += "\n";
    else text += text === "" || text.endsWith("\n") ? line : ` ${line}`;
  }
  return text;
}

/** One flow value, such as `{ a: [1, "b"], c: !Ref d }`, or a scalar, filling `text`. */
function flow(text: string): Yaml {
  let at = 0;
  const fail = (): never => {
    throw new Error(`Not read as YAML at ${at}: ${text}`);
  };
  const space = () => {
    while (text[at] === " ") at++;
  };
  const quoted = (): string => {
    const quote = text[at++];
    let out = "";
    while (text[at] !== quote) {
      if (at >= text.length) fail();
      if (quote === '"' && text[at] === "\\") {
        const next = text[++at] as string;
        if (!'"\\/'.includes(next)) fail();
      }
      out += text[at++];
    }
    at++;
    return out;
  };
  const name = (): string => {
    const found = /^[^\s:,{}[\]]+/.exec(text.slice(at))?.[0] ?? fail();
    at += found.length;
    return found;
  };
  const value = (inside: boolean): Yaml => {
    space();
    const char = text[at];
    if (char === "!") {
      const tag = /^!([A-Za-z]+)(?=\s|$)/.exec(text.slice(at))?.[1] ?? fail();
      at += tag.length + 1;
      return tagged(tag, value(inside));
    }
    if (char === '"' || char === "'") return quoted();
    if (char === "[") {
      const items: Yaml[] = [];
      at++;
      for (space(); text[at] !== "]"; space()) {
        items.push(value(true));
        space();
        if (text[at] === ",") at++;
        else if (text[at] !== "]") fail();
      }
      at++;
      return items;
    }
    if (char === "{") {
      const out: { [key: string]: Yaml } = {};
      at++;
      for (space(); text[at] !== "}"; space()) {
        const key = text[at] === '"' ? quoted() : name();
        if (text[at] !== ":" || key in out) fail();
        at++;
        out[key] = value(true);
        space();
        if (text[at] === ",") at++;
        else if (text[at] !== "}") fail();
      }
      at++;
      return out;
    }
    if (!inside) {
      const rest = text.slice(at);
      at = text.length;
      return plain(rest);
    }
    const found = /^[^,[\]{}]*/.exec(text.slice(at))?.[0] ?? "";
    at += found.length;
    return plain(found.trim());
  };
  const out = value(false);
  space();
  if (at !== text.length) fail();
  return out;
}

export function parseYaml(source: string): Yaml {
  const lines = source.split("\n");
  const anchors = new Map<string, Yaml>();
  let at = 0;
  const indentOf = (line: string): number => line.length - line.trimStart().length;
  const fail = (why: string): never => {
    throw new Error(`Line ${at + 1}: ${why}: ${lines[at]}`);
  };
  /** Moves to the next line that says something; its indent, or -1 at the end. */
  const next = (): number => {
    while (at < lines.length && /^\s*(#.*)?$/.test(lines[at] as string)) at++;
    if (at >= lines.length) return -1;
    if (/^\s*\t/.test(lines[at] as string)) fail("a tab");
    return indentOf(lines[at] as string);
  };

  /** Folded (`>`) or literal (`|`) text, indented more than `parent`. */
  const text = (style: string, parent: number): string => {
    const taken: string[] = [];
    let indent = -1;
    for (; at < lines.length; at++) {
      const line = lines[at] as string;
      if (line.trim() !== "") {
        if (indentOf(line) <= parent) break;
        if (indent < 0) indent = indentOf(line);
        if (indentOf(line) < indent) fail("text indented less than its first line");
      }
      taken.push(line.slice(Math.max(indent, 0)).trimEnd());
    }
    while (taken.at(-1) === "") taken.pop();
    const body = style.startsWith("|") ? taken.join("\n") : folded(taken);
    return style.endsWith("-") ? body : `${body}\n`;
  };

  /** What follows `key:` or `- ` on its line, or on the lines under it. */
  const value = (rest: string, parent: number, inMap: boolean): Yaml => {
    const tag = /^!([A-Za-z]+)(?:\s+(.*))?$/.exec(rest);
    if (tag && (tag[2] === undefined || /^[>|]/.test(tag[2])))
      return tagged(tag[1] as string, value(tag[2] ?? "", parent, inMap));
    const anchor = /^&(\w+)(?:\s+(.*))?$/.exec(rest);
    if (anchor) {
      const held = value(anchor[2] ?? "", parent, inMap);
      anchors.set(anchor[1] as string, held);
      return held;
    }
    const alias = /^\*(\w+)$/.exec(rest);
    if (alias) {
      const held = anchors.get(alias[1] as string);
      return held === undefined ? fail("an alias to nothing") : held;
    }
    if (/^[>|]-?$/.test(rest)) return text(rest, parent);
    if (rest !== "") {
      if (/^[>|%@`]/.test(rest)) fail("a form this reader does not read");
      return flow(rest);
    }
    const indent = next();
    if (indent > parent) return block(indent);
    // A list may stand under its key without being indented.
    if (inMap && indent === parent && /^\s*-(\s|$)/.test(lines[at] as string)) return block(indent);
    return null;
  };

  const block = (indent: number): Yaml => {
    const first = (lines[at] as string).trimStart();
    if (/^-(\s|$)/.test(first)) {
      const items: Yaml[] = [];
      while (next() === indent && /^\s*-(\s|$)/.test(lines[at] as string)) {
        const rest = (lines[at] as string).slice(indent + 1);
        const inner = withoutComment(rest.trimStart());
        if (KEY.test(inner) || /^-\s/.test(inner)) {
          // The item is a collection that begins on this line: read it as if on a line of its own.
          const column = indent + 1 + indentOf(rest);
          lines[at] = " ".repeat(column) + rest.trimStart();
          items.push(block(column));
        } else {
          at++;
          items.push(value(inner, indent, false));
        }
      }
      if (next() > indent) fail("an unexpected indent");
      return items;
    }
    const out: { [key: string]: Yaml } = {};
    while (next() === indent) {
      const line = withoutComment((lines[at] as string).trim());
      const entry = KEY.exec(line) ?? fail("not a key and its value");
      const key = (entry[1] as string).replace(/^"(.*)"$/, "$1");
      if (key in out) fail("a key given twice");
      at++;
      out[key] = value(entry[2] ?? "", indent, true);
    }
    if (next() > indent) fail("an unexpected indent");
    return out;
  };

  const indent = next();
  if (indent < 0) return null;
  const out = block(indent);
  if (next() >= 0) fail("not part of what is before it");
  return out;
}
