#!/usr/bin/env node
// Checks that shared code asks a function what it declares
// (`FunctionDef`, packages/query/src/functions/registry.ts) and never which
// function it is: no list, comparison, or switch over functions' names
// outside the functions' own files. A function is then added by its own
// files and one registration, and none is told apart by a list it is
// missing from. Run with `pnpm boundaries`.
//
// It reads each file by itself and follows no names: a function's name held
// in a variable before it is compared, or a list with other words in it too, passes.

import { readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

/** The code that works with functions: what it reads of one, it reads from its definition. */
const SHARED = ["packages/query/src", "packages/sql/src", "apps/server/src", "apps/web/src"];

/** The functions' own files: their definitions, and the SQL they are written in. */
const OWN = [
  "packages/query/src/functions/",
  "packages/sql/src/dialects/",
  "packages/sql/src/compile/functions.ts",
  "packages/sql/src/compile/time.ts",
];

/**
 * The parts of the question language that are calls: conditions, the
 * comparisons filters and joins are made of, the groupings by a unit of
 * time and by bins, the periods of time, and the present moment they are
 * counted from. Shared code writes them into questions and reads them back
 * (a click makes a filter, a join is an equality), so it may name them.
 */
const FORMS = [
  ...["and", "or", "not"],
  ...["=", "!=", "<", "<=", ">", ">=", "between", "in", "not-in", "is-null", "not-null"],
  ...["time-bucket", "time-part", "bin"],
  ...["time-range", "time-relative", "now"],
];

/** Signs that are the grammar of formulas, by the file that reads and writes it. */
const GRAMMAR = { "packages/query/src/formula.ts": ["+", "-", "*", "/"] };

const TOKEN =
  /(?<skip>\s+|\/\/[^\n]*|\/\*[\s\S]*?\*\/|`(?:\\[\s\S]|[^`\\])*`)|(?<string>"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*')|(?<word>[\w$]+)|(?<sign>[=!]==?|\?\.|\S)/gy;
/** A regular expression, where one may stand: after a sign that no value ends with. */
const REGEX =
  /\/(?:\\.|\[(?:\\.|[^\]\\\n])*\]|[^/\\\n*])(?:\\.|\[(?:\\.|[^\]\\\n])*\]|[^/\\\n])*\/[a-z]*/y;

/** The code of `text` as tokens, without its comments and templates. */
function tokensOf(text) {
  const tokens = [];
  let line = 1;
  for (let at = 0; at < text.length; ) {
    const last = tokens.at(-1)?.text ?? "(";
    REGEX.lastIndex = at;
    if (text[at] === "/" && (/^[(,=:[!&|?{;>]+$/.test(last) || last === "return")) {
      const regex = REGEX.exec(text);
      if (regex) {
        at += regex[0].length;
        tokens.push({ text: "/regex/", line });
        continue;
      }
    }
    TOKEN.lastIndex = at;
    const match = TOKEN.exec(text);
    if (!match) throw new Error(`Cannot read the code at line ${line}.`);
    const { skip, string } = match.groups;
    if (string !== undefined) {
      tokens.push({ text: string, value: string.slice(1, -1), line });
    } else if (skip === undefined) tokens.push({ text: match[0], line });
    line += match[0].split("\n").length - 1;
    at += match[0].length;
  }
  return tokens;
}

/** Whether the member chain ending at token `end` is a function's name: `call.fn.name`, `expr.fn`, `def.name`. */
function isFunctionName(tokens, end) {
  const word = (index) => tokens[index]?.text;
  if (word(end) === "fn") return [".", "?."].includes(word(end - 1));
  return (
    word(end) === "name" &&
    [".", "?."].includes(word(end - 1)) &&
    ["fn", "def", "operator"].includes(word(end - 2))
  );
}

/** The index of the bracket that closes the one at `open`. */
function closing(tokens, open) {
  let depth = 0;
  for (let index = open; index < tokens.length; index++) {
    const { text, value } = tokens[index];
    if (value !== undefined) continue;
    if ("([{".includes(text)) depth++;
    else if (")]}".includes(text) && --depth === 0) return index;
  }
  return tokens.length;
}

/**
 * The strings of `text` that name a function where the code tells functions
 * apart, each with its line: compared with a function's name, a case of a
 * switch over one, looked up in a registry (`.get("sum")`), in a list of
 * names, or among the keys of a table of them.
 */
function named(text, ids) {
  const tokens = tokensOf(text);
  const found = [];
  const take = (token) => {
    if (token?.value !== undefined && ids.has(token.value)) found.push(token);
  };
  tokens.forEach((token, index) => {
    const next = tokens[index + 1];
    if (/^[=!]==?$/.test(token.text)) {
      if (isFunctionName(tokens, index - 1)) take(next);
      if (tokens[index - 1]?.value !== undefined) {
        let end = index + 1;
        while ([".", "?."].includes(tokens[end + 1]?.text)) end += 2;
        if (isFunctionName(tokens, end)) take(tokens[index - 1]);
      }
    } else if (token.text === "switch" && next?.text === "(") {
      const close = closing(tokens, index + 1);
      if (!isFunctionName(tokens, close - 1)) return;
      const end = closing(tokens, close + 1);
      for (let each = close + 1; each < end; each++) {
        if (tokens[each]?.text === "case") take(tokens[each + 1]);
      }
    } else if (
      [".", "?."].includes(token.text) &&
      next?.text === "get" &&
      tokens[index + 2]?.text === "(" &&
      tokens[index + 4]?.text === ")"
    ) {
      // A sign is a key of other tables too ("*" in a header): it is a function's name in a registry only.
      const key = tokens[index + 3];
      if (/\w/.test(key?.value ?? "") || /functions|registry/i.test(tokens[index - 1]?.text ?? ""))
        take(key);
    } else if (token.text === "[" && next?.value !== undefined) {
      const inside = tokens.slice(index + 1, closing(tokens, index));
      const names = inside.filter((each) => each.value !== undefined);
      const list = inside.every((each) => each.value !== undefined || each.text === ",");
      const asked =
        names.length > 1 ||
        tokens[index - 2]?.text === "Set" ||
        ["includes", "indexOf"].includes(tokens[index + inside.length + 3]?.text);
      if (list && asked && names.every((each) => ids.has(each.value))) names.forEach(take);
    } else if (token.text === "{") {
      const end = closing(tokens, index);
      const keys = [];
      for (let each = index + 1; each < end; each++) {
        if ("([{".includes(tokens[each].text)) each = closing(tokens, each);
        else if (tokens[each].text === ":") {
          if (each - 2 === index || tokens[each - 2]?.text === ",") keys.push(tokens[each - 1]);
        }
      }
      const name = (key) => key.value ?? key.text;
      if (keys.length > 2 && keys.every((key) => ids.has(name(key)))) {
        for (const key of keys) found.push({ value: name(key), line: key.line });
      }
    }
  });
  return found;
}

/** Code the check must see through, and what it finds there: run each time, so it cannot go blind unnoticed. */
const EXAMPLES = [
  ['const SENSITIVE = new Set(["sum", "avg"]);', ["sum", "avg"]],
  ['if (call.fn.name === "median" || "sum" !== expr.fn) return;', ["median", "sum"]],
  ['switch (call.fn.name) { case "abs": return true; default: return false; }', ["abs"]],
  ['const count = functions.get("count") ?? context.registry?.get("sum");', ["count", "sum"]],
  ['["sum", "min"].includes(name)', ["sum", "min"]],
  ['const MERGES = { count: "SUM", sum: "SUM", min: "MIN" };', ["count", "sum", "min"]],
  ['functions.get("*"); weights.get("*");', ["*"]],
  // Adding a route, writing a call, a setting of the same word, and words in a comment or a text name no function.
  ['app.get("*", page);', []],
  ['add(call("sum", [col("total")])); // "sum" === fn.name', []],
  [`const bounds = { min: 0, max: 1 }; const text = \`\${a} === "sum"\`;`, []],
  ['if (share.name === "sum" || kind === "count") return ["Total", "sum"];', []],
];

function* sourceFiles(dir) {
  for (const entry of readdirSync(dir)) {
    const path = join(dir, entry);
    if (statSync(path).isDirectory()) yield* sourceFiles(path);
    else if (/\.tsx?$/.test(entry)) yield path;
  }
}

const { BUILTIN_FUNCTIONS } = await import(join(ROOT, "packages/query/src/functions/index.ts"));
const ids = new Set(BUILTIN_FUNCTIONS.map((def) => def.name));
const forms = new Set(FORMS);

for (const form of FORMS) {
  if (!ids.has(form)) throw new Error(`"${form}" is listed as a form and is no function.`);
}
for (const [code, wanted] of EXAMPLES) {
  const got = [...new Set(named(code, ids).map((token) => token.value))];
  if (got.join() !== wanted.join()) {
    throw new Error(`The check reads this wrongly: ${code}\n  found: ${got.join() || "nothing"}`);
  }
}

const problems = [];
for (const root of SHARED) {
  for (const path of sourceFiles(join(ROOT, root))) {
    const file = relative(ROOT, path);
    if (OWN.some((own) => file.startsWith(own))) continue;
    const grammar = GRAMMAR[file] ?? [];
    for (const { value, line } of named(readFileSync(path, "utf8"), ids)) {
      if (!forms.has(value) && !grammar.includes(value)) {
        problems.push(`${file}:${line}: names the function "${value}".`);
      }
    }
  }
}

if (problems.length > 0) {
  console.error([...new Set(problems)].join("\n"));
  console.error(
    "\nShared code reads what a function declares, never which one it is: make it a property of FunctionDef (packages/query/src/functions/registry.ts) with a safe answer for one that does not say.",
  );
  process.exit(1);
}
console.log("Shared code names no function.");
