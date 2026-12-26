/**
 * T-SQL read as its words, names, strings, and what its parentheses hold,
 * as far as the dialect writes it: for the stand-ins that run it elsewhere
 * (`sqlserver-stand-ins.ts`) and for what is held of it without running it
 * (`sqlserver-rules.ts`).
 */

/** A word, a string, a name, a sign, or what a pair of parentheses holds. */
export type Node =
  | { kind: "word" | "string" | "name" | "other" | "param"; text: string }
  | { kind: "group"; nodes: Node[] };

export function parse(text: string): Node[] {
  const token =
    /--[^\n]*|\/\*[\s\S]*?\*\/|(N?'(?:[^']|'')*')|(\[(?:[^\]]|\]\])*\])|("(?:[^"]|"")*")|(@p\d+)|([A-Za-z_][\w$]*)|(\d+(?:\.\d*)?(?:[eE][-+]?\d+)?|\.\d+)|(<=|>=|<>|!=)|([()])|(\s+)|([\s\S])/gy;
  const root: Node[] = [];
  const stack: Node[][] = [root];
  for (let match = token.exec(text); match !== null; match = token.exec(text)) {
    const top = stack[stack.length - 1] as Node[];
    const [all, string, bracket, quoted, param, word, , , paren, space] = match;
    if (all.startsWith("--") || all.startsWith("/*")) continue;
    if (string !== undefined) top.push({ kind: "string", text: string });
    else if (bracket !== undefined) {
      const name = bracket.slice(1, -1).replaceAll("]]", "]").replaceAll('"', '""');
      top.push({ kind: "name", text: `"${name}"` });
    } else if (quoted !== undefined) top.push({ kind: "name", text: quoted });
    else if (param !== undefined) top.push({ kind: "param", text: param });
    else if (word !== undefined) top.push({ kind: "word", text: word });
    else if (paren === "(") {
      const group: Node = { kind: "group", nodes: [] };
      top.push(group);
      stack.push(group.nodes);
    } else if (paren === ")") stack.pop();
    else top.push({ kind: "other", text: space !== undefined ? " " : all });
  }
  return root;
}

export const isWord = (node: Node | undefined, ...words: string[]): boolean =>
  node?.kind === "word" && words.includes(node.text.toUpperCase());

/** `nodes` cut at each comma of their own. */
export function split(nodes: readonly Node[]): Node[][] {
  const parts: Node[][] = [[]];
  for (const node of nodes) {
    if (node.kind === "other" && node.text === ",") parts.push([]);
    else (parts[parts.length - 1] as Node[]).push(node);
  }
  return parts;
}
