import type {
  BaseType,
  ColumnExpr,
  CustomExpr,
  Expr,
  Json,
  LiteralExpr,
  NamedExpr,
  Stage,
  StructuredQuery,
} from "@novi/core";
import { MAX_CALL_ARGS, MAX_EXPR_DEPTH } from "@novi/core";
import { type Diagnostic, formatPath, parsePath, pathWithin } from "./diagnostics.ts";
import type { EditContext } from "./edits.ts";
import { sameExpr } from "./equal.ts";
import { closestName, formulaName, formulaWords, signature } from "./formula-words.ts";
import { builtinFunctions } from "./functions/index.ts";
import type { FunctionDef, FunctionRegistry } from "./functions/registry.ts";
import { columnHint, generatedName, missingLabel, uniqueName } from "./names.ts";
import { resolve } from "./resolve.ts";
import type { ResolvedExpr, ResolvedQuery } from "./resolved.ts";
import { type ScopePoint, scopeOf } from "./scope.ts";
import { numberLiteral } from "./types.ts";

/**
 * Formulas: an expression written as text, as in a spreadsheet, for a
 * column of one's own or a summary. `printFormula` writes an expression
 * and `parseFormula` reads one, over the same names, so a formula printed
 * and read again is the same expression.
 *
 * | Written | Is |
 * | --- | --- |
 * | `[Total]`, `[Product → Category]` | A column, by the name the column lists give it (`->` for `→`; `\]` and `\\` inside) |
 * | `12`, `-0.5`, `1e3`, `9007199254740993` | A number; digits a double would change stay exact |
 * | `"text"` | Text, with JSON's escapes |
 * | `true`, `false`, `null` | Those constants |
 * | `date("2026-01-15")`, `datetime("2026-01-15T10:00")`, `number("1.50")` | A constant of that kind |
 * | `a + b`, `a - b`, `a * b`, `a / b`, `-a` | Arithmetic |
 * | `a = b`, `a != b`, `a < b`, `a <= b`, `a > b`, `a >= b` | Comparisons, one at a time |
 * | `not a`, `a and b`, `a or b` | Conditions |
 * | `sum([Total])`, `timeBucket([Created at], unit: "month")` | A function of the registry, by its formula name, with its options named last |
 *
 * Operators bind as people expect: `or`, then `and`, then `not`, then
 * comparisons, then `+` and `-`, then `*` and `/`, then a minus sign.
 * Names of functions and the words `and`, `or`, `not`, `true`, `false`, and
 * `null` may be written in any case.
 */

/** Where something is in a formula's text: from `from` up to `to`, in UTF-16 units. */
export interface FormulaSpan {
  from: number;
  to: number;
}

/** What is wrong with a formula, and where. */
export interface FormulaProblem extends FormulaSpan {
  message: string;
  severity: "error" | "warning";
}

/** A column a formula may name. */
export interface FormulaColumn {
  /** What the formula writes between brackets: the column's label, made unique among the columns. */
  name: string;
  ref: ColumnExpr | CustomExpr;
  baseType: BaseType;
  /** Where it comes from, as the column lists group it: "Orders", "Products", "Custom columns". */
  group: string;
  /** Whether completion offers it: the person may build on it and it is not hidden. */
  offered: boolean;
}

// ---------------------------------------------------------------------------
// Names of functions
// ---------------------------------------------------------------------------

/** The functions by their formula names, matched without regard to case. */
function functionsByName(functions: FunctionRegistry): Map<string, FunctionDef> {
  const byName = new Map<string, FunctionDef>();
  for (const def of functions.list()) {
    const key = formulaName(def).toLowerCase();
    if (!byName.has(key)) byName.set(key, def);
  }
  return byName;
}

/** Operators written between their arguments, by registry name, with how tightly each binds. */
const BINARY: Record<string, { symbol: string; precedence: number; variadic: boolean }> = {
  or: { symbol: "or", precedence: 1, variadic: true },
  and: { symbol: "and", precedence: 2, variadic: true },
  "=": { symbol: "=", precedence: 4, variadic: false },
  "!=": { symbol: "!=", precedence: 4, variadic: false },
  "<": { symbol: "<", precedence: 4, variadic: false },
  "<=": { symbol: "<=", precedence: 4, variadic: false },
  ">": { symbol: ">", precedence: 4, variadic: false },
  ">=": { symbol: ">=", precedence: 4, variadic: false },
  "+": { symbol: "+", precedence: 5, variadic: true },
  "-": { symbol: "-", precedence: 5, variadic: false },
  "*": { symbol: "*", precedence: 6, variadic: true },
  "/": { symbol: "/", precedence: 6, variadic: false },
};
const NOT_PRECEDENCE = 3;
const COMPARISON_PRECEDENCE = 4;
const UNARY_PRECEDENCE = 7;
const PRIMARY_PRECEDENCE = 8;

/** Constants written as a word and a value in parentheses. */
const LITERAL_FORMS = new Set(["date", "datetime", "number"]);
const KEYWORDS = new Set(["and", "or", "not", "true", "false", "null"]);

/** Functions written between or before their arguments, which completion does not list. */
const WRITTEN_AS_OPERATORS = new Set([...Object.keys(BINARY), "not"]);

// ---------------------------------------------------------------------------
// Printing
// ---------------------------------------------------------------------------

/** A column's name between brackets, with `]` and `\` escaped. */
export function columnToken(name: string): string {
  return `[${name.replace(/\\/g, "\\\\").replace(/\]/g, "\\]")}]`;
}

/**
 * An expression as a formula, naming columns as `columns` does. A column
 * the list does not have is written by its own name, which reads back as a
 * column that is not there.
 */
export function printFormula(
  expr: Expr,
  columns: readonly FormulaColumn[],
  functions: FunctionRegistry = builtinFunctions(),
): string {
  const named = (ref: ColumnExpr | CustomExpr) => {
    const column = columns.find((c) => sameExpr(c.ref, ref));
    if (column) return column.name;
    const taken = new Set(columns.map((c) => looseName(c.name)));
    if (!generatedName(ref.name) && !taken.has(looseName(ref.name))) return ref.name;
    // A missing token must stay missing when the formula is read back,
    // even if an existing column has exactly the same display label.
    const base = missingLabel(ref.name);
    let label = base;
    for (let i = 2; taken.has(looseName(label)); i++) label = `${base} (${i})`;
    return label;
  };
  return print(expr, named, functions).text;
}

interface Printed {
  text: string;
  precedence: number;
  /** The registry name of the operator it was written with, if any. */
  operator?: string | undefined;
  /** A number written as digits, which a minus sign before it would become part of. */
  number?: boolean;
}

function print(
  expr: Expr,
  named: (ref: ColumnExpr | CustomExpr) => string,
  functions: FunctionRegistry,
): Printed {
  const primary = (text: string, number = false): Printed => ({
    text,
    precedence: PRIMARY_PRECEDENCE,
    number,
  });
  switch (expr.type) {
    case "column":
    case "custom":
      return primary(columnToken(named(expr)));
    case "attribute":
      return primary(`attribute(${JSON.stringify(expr.name)})`);
    case "literal":
      return printLiteral(expr);
    case "call":
      break;
  }
  const args = expr.args.map((arg) => print(arg, named, functions));
  const options = Object.entries(expr.options ?? {});
  const binary = BINARY[expr.fn];
  if (binary && options.length === 0) {
    const fits = binary.variadic ? args.length >= 2 : args.length === 2;
    if (fits) {
      const text = args
        .map((arg, index) => {
          // The first argument may be the same kind of operator unless it would be flattened into
          // this one; the others are bracketed at the same level, which reads them left first.
          const bracket =
            arg.precedence < binary.precedence ||
            (arg.precedence === binary.precedence &&
              (index > 0 ||
                (binary.variadic && arg.operator === expr.fn) ||
                binary.precedence === COMPARISON_PRECEDENCE));
          return bracket ? `(${arg.text})` : arg.text;
        })
        .join(` ${binary.symbol} `);
      return { text, precedence: binary.precedence, operator: expr.fn };
    }
  }
  if (expr.fn === "-" && args.length === 1 && options.length === 0) {
    const arg = args[0] as Printed;
    // A number after a minus sign would be read as a negative number; a minus after a minus is
    // bracketed to be read easily.
    const bracket = arg.precedence < UNARY_PRECEDENCE || arg.number || arg.operator === "-u";
    return {
      text: `-${bracket ? `(${arg.text})` : arg.text}`,
      precedence: UNARY_PRECEDENCE,
      operator: "-u",
    };
  }
  if (expr.fn === "not" && args.length === 1 && options.length === 0) {
    const arg = args[0] as Printed;
    const bracket = arg.precedence < NOT_PRECEDENCE;
    return {
      text: `not ${bracket ? `(${arg.text})` : arg.text}`,
      precedence: NOT_PRECEDENCE,
      operator: "not",
    };
  }
  const def = functions.get(expr.fn);
  const name = def ? formulaName(def) : expr.fn;
  const parts = [
    ...args.map((arg) => arg.text),
    ...options.map(([key, value]) => `${key}: ${printJson(value)}`),
  ];
  return primary(`${name}(${parts.join(", ")})`);
}

function printLiteral(expr: LiteralExpr): Printed {
  const value = expr.value;
  const primary = (text: string, number = false): Printed => ({
    text,
    precedence: PRIMARY_PRECEDENCE,
    number,
  });
  if (expr.as === "date" || expr.as === "datetime")
    return primary(`${expr.as}(${printJson(value)})`);
  if (expr.as === "number") {
    // Exact digits that read back as themselves are written as digits; any other text as it is.
    const read = typeof value === "string" ? numberLiteral(value) : undefined;
    if (typeof value === "string" && read?.as === "number" && read.value === value) {
      return {
        ...primary(value, true),
        precedence: value.startsWith("-") ? UNARY_PRECEDENCE : PRIMARY_PRECEDENCE,
      };
    }
    return primary(`number(${printJson(value)})`);
  }
  if (value === null) return primary("null");
  if (typeof value === "boolean") return primary(value ? "true" : "false");
  if (typeof value === "string") return primary(JSON.stringify(value));
  // A whole number past 2^53 is written with an exponent, which reads back as a double.
  const text =
    Number.isInteger(value) && !Number.isSafeInteger(value) ? value.toExponential() : String(value);
  return {
    text,
    precedence: text.startsWith("-") ? UNARY_PRECEDENCE : PRIMARY_PRECEDENCE,
    number: true,
  };
}

function printJson(value: Json): string {
  if (value === null || typeof value !== "number") return JSON.stringify(value);
  return Number.isInteger(value) && !Number.isSafeInteger(value)
    ? value.toExponential()
    : String(value);
}

// ---------------------------------------------------------------------------
// Reading
// ---------------------------------------------------------------------------

type TokenKind =
  | "number"
  | "string"
  | "column"
  | "name"
  | "operator"
  | "("
  | ")"
  | ","
  | ":"
  | "json"
  | "end";

interface Token extends FormulaSpan {
  kind: TokenKind;
  /** The token as written. */
  text: string;
  /** A column's name, a string's value, or an operator's registry name. */
  value: string;
}

class FormulaError extends Error {
  readonly span: FormulaSpan;
  constructor(message: string, span: FormulaSpan) {
    super(message);
    this.span = span;
  }
}

const OPERATOR_TOKENS: [string, string][] = [
  ["!=", "!="],
  ["<>", "!="],
  ["<=", "<="],
  [">=", ">="],
  ["=", "="],
  ["<", "<"],
  [">", ">"],
  ["+", "+"],
  ["-", "-"],
  ["*", "*"],
  ["/", "/"],
  ["≠", "!="],
  ["≤", "<="],
  ["≥", ">="],
  ["×", "*"],
  ["÷", "/"],
  ["−", "-"],
];

const NUMBER = /^(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][-+]?\d+)?/;
const NAME = /^[A-Za-z_][A-Za-z0-9_]*/;

function tokenize(text: string): Token[] {
  const tokens: Token[] = [];
  let at = 0;
  while (at < text.length) {
    const char = text[at] as string;
    if (/\s/.test(char)) {
      at += 1;
      continue;
    }
    const rest = text.slice(at);
    // A list as an option's value is JSON; anywhere else a bracket starts a column's name.
    if (char === "[" && tokens[tokens.length - 1]?.kind === ":") {
      const end = jsonEnd(text, at);
      tokens.push({
        kind: "json",
        text: text.slice(at, end),
        value: text.slice(at, end),
        from: at,
        to: end,
      });
      at = end;
      continue;
    }
    if (char === "[") {
      let end = at + 1;
      let name = "";
      while (end < text.length && text[end] !== "]") {
        if (text[end] === "\\" && end + 1 < text.length) {
          name += text[end + 1];
          end += 2;
        } else {
          name += text[end];
          end += 1;
        }
      }
      if (end >= text.length) {
        throw new FormulaError("This column's name has no closing bracket: write ] after it.", {
          from: at,
          to: text.length,
        });
      }
      tokens.push({
        kind: "column",
        text: text.slice(at, end + 1),
        value: name,
        from: at,
        to: end + 1,
      });
      at = end + 1;
      continue;
    }
    if (char === '"') {
      let end = at + 1;
      while (end < text.length && text[end] !== '"') end += text[end] === "\\" ? 2 : 1;
      if (end >= text.length) {
        throw new FormulaError('This text has no closing quotation mark: write " after it.', {
          from: at,
          to: text.length,
        });
      }
      const raw = text.slice(at, end + 1);
      let value: unknown;
      try {
        value = JSON.parse(escapeControls(raw));
      } catch {
        throw new FormulaError(
          'This text has a backslash that cannot be read: write \\\\ for a backslash, and \\" for a quotation mark.',
          {
            from: at,
            to: end + 1,
          },
        );
      }
      tokens.push({ kind: "string", text: raw, value: String(value), from: at, to: end + 1 });
      at = end + 1;
      continue;
    }
    if (char === "{") {
      const end = jsonEnd(text, at);
      tokens.push({
        kind: "json",
        text: text.slice(at, end),
        value: text.slice(at, end),
        from: at,
        to: end,
      });
      at = end;
      continue;
    }
    const number = NUMBER.exec(rest);
    if (number) {
      tokens.push({
        kind: "number",
        text: number[0],
        value: number[0],
        from: at,
        to: at + number[0].length,
      });
      at += number[0].length;
      continue;
    }
    const name = NAME.exec(rest);
    if (name) {
      tokens.push({
        kind: "name",
        text: name[0],
        value: name[0],
        from: at,
        to: at + name[0].length,
      });
      at += name[0].length;
      continue;
    }
    const operator = OPERATOR_TOKENS.find(([symbol]) => rest.startsWith(symbol));
    if (operator) {
      tokens.push({
        kind: "operator",
        text: operator[0],
        value: operator[1],
        from: at,
        to: at + operator[0].length,
      });
      at += operator[0].length;
      continue;
    }
    if (char === "(" || char === ")" || char === "," || char === ":") {
      tokens.push({ kind: char, text: char, value: char, from: at, to: at + 1 });
      at += 1;
      continue;
    }
    const symbol = String.fromCodePoint(text.codePointAt(at) ?? 0);
    throw new FormulaError(
      `“${symbol}” cannot be read in a formula: write columns in brackets, text in quotation marks, and functions by name.`,
      {
        from: at,
        to: at + symbol.length,
      },
    );
  }
  tokens.push({ kind: "end", text: "", value: "", from: text.length, to: text.length });
  return tokens;
}

/** Text with each control character (a line break typed into text) as JSON's escape for it. */
function escapeControls(text: string): string {
  let out = "";
  for (const char of text) {
    const code = char.charCodeAt(0);
    out += code < 0x20 ? `\\u${code.toString(16).padStart(4, "0")}` : char;
  }
  return out;
}

/** Where a JSON object starting at `start` ends: after its closing brace, strings skipped. */
function jsonEnd(text: string, start: number): number {
  let depth = 0;
  let at = start;
  while (at < text.length) {
    const char = text[at];
    if (char === '"') {
      at += 1;
      while (at < text.length && text[at] !== '"') at += text[at] === "\\" ? 2 : 1;
    } else if (char === "{" || char === "[") depth += 1;
    else if (char === "}" || char === "]") {
      depth -= 1;
      if (depth === 0) return at + 1;
    }
    at += 1;
  }
  throw new FormulaError("This option's value has no closing brace: write } after it.", {
    from: start,
    to: text.length,
  });
}

/** A formula read into a tree, before names become references. */
type Node = FormulaSpan &
  (
    | { kind: "number"; text: string }
    | { kind: "literal"; literal: LiteralExpr }
    | { kind: "column"; ref: ColumnExpr | CustomExpr }
    | { kind: "attribute"; name: string }
    | { kind: "paren"; inner: Node }
    | {
        kind: "call";
        fn: string;
        args: Node[];
        options?: Record<string, Json> | undefined;
        optionsSpan?: FormulaSpan | undefined;
        /** Made by a chain of one operator (`a + b + c`), which the next of the same joins. */
        chain?: boolean;
      }
  );

/** What reading a formula gives. */
export interface FormulaParse {
  /** The expression; absent when the text cannot be read. */
  expr?: Expr | undefined;
  /** Why it cannot be read: one problem, where it is. */
  problems: FormulaProblem[];
  /** Where each part of the expression is in the text, by its path within the expression (`args[0]`, `""` for the whole). */
  spans: ReadonlyMap<string, FormulaSpan>;
}

/**
 * Reads a formula, naming columns as `columns` does and functions as
 * `functions` does. A function the registry does not have keeps the name
 * written, for the resolver to say so; a column the list does not have
 * cannot be read.
 */
export function parseFormula(
  text: string,
  columns: readonly FormulaColumn[],
  functions: FunctionRegistry = builtinFunctions(),
): FormulaParse {
  try {
    const parser = new Parser(text, tokenize(text), columns, functionsByName(functions));
    const node = parser.formula();
    bounded(node, text);
    const spans = new Map<string, FormulaSpan>();
    return { expr: toExpr(node, "", spans), problems: [], spans };
  } catch (error) {
    if (!(error instanceof FormulaError)) throw error;
    return {
      problems: [{ ...error.span, message: error.message, severity: "error" }],
      spans: new Map(),
    };
  }
}

/**
 * Refuses a formula whose calls nest deeper, or take more values, than an
 * expression may (`MAX_EXPR_DEPTH`, `MAX_CALL_ARGS`), which the server would
 * refuse; measured without recursion, so a long chain of `-` is measured
 * before anything walks it.
 */
function bounded(root: Node, text: string): void {
  const stack: { node: Node; depth: number }[] = [{ node: root, depth: 1 }];
  while (stack.length > 0) {
    const { node, depth } = stack.pop() as { node: Node; depth: number };
    if (node.kind === "paren") {
      stack.push({ node: node.inner, depth });
      continue;
    }
    if (node.kind !== "call") continue;
    // As core counts it: the call's level, and one more for its values.
    if (depth + (node.args.length > 0 ? 1 : 0) > MAX_EXPR_DEPTH) {
      throw new FormulaError(
        `This formula nests more than ${MAX_EXPR_DEPTH} levels deep: write part of it as a column of your own, and use that column here.`,
        { from: 0, to: text.length },
      );
    }
    if (node.args.length > MAX_CALL_ARGS) {
      throw new FormulaError(
        `This gives more than ${MAX_CALL_ARGS.toLocaleString("en-US")} values at once: write some of them as a column of your own, and use that column here.`,
        { from: node.from, to: node.to },
      );
    }
    for (const arg of node.args) stack.push({ node: arg, depth: depth + 1 });
  }
}

/** A name as people may type it: `->` for `→`, spaces collapsed, any case. */
const looseName = (name: string): string =>
  name.replace(/->/g, "→").replace(/\s+/g, " ").trim().toLowerCase();

class Parser {
  private at = 0;
  /** How many parentheses, calls, and signs are open where the parser is. */
  private open = 0;
  private readonly text: string;
  private readonly tokens: Token[];
  private readonly columns: readonly FormulaColumn[];
  private readonly functions: Map<string, FunctionDef>;

  constructor(
    text: string,
    tokens: Token[],
    columns: readonly FormulaColumn[],
    functions: Map<string, FunctionDef>,
  ) {
    this.text = text;
    this.tokens = tokens;
    this.columns = columns;
    this.functions = functions;
  }

  private peek(offset = 0): Token {
    return this.tokens[Math.min(this.at + offset, this.tokens.length - 1)] as Token;
  }

  private next(): Token {
    const token = this.peek();
    if (this.at < this.tokens.length - 1) this.at += 1;
    return token;
  }

  /**
   * Reads what is inside a parenthesis, a call, or a sign at `token`; one
   * nested deeper than an expression may is refused there, before reading
   * it can come near the stack's limit.
   */
  private nested<T>(token: Token, read: () => T): T {
    this.open += 1;
    try {
      if (this.open > MAX_EXPR_DEPTH) {
        throw new FormulaError(
          `This formula nests more than ${MAX_EXPR_DEPTH} levels deep: write part of it as a column of your own, and use that column here.`,
          token,
        );
      }
      return read();
    } finally {
      this.open -= 1;
    }
  }

  private isWord(token: Token, word: string): boolean {
    return token.kind === "name" && token.value.toLowerCase() === word;
  }

  /** What a token that cannot go where it is says: what is missing before it, or what is in its way. */
  private unexpected(token: Token): FormulaError {
    const before = this.tokens
      .filter((each) => each.to <= token.from && each.kind !== "end")
      .at(-1);
    if (token.kind === "end") {
      return new FormulaError(
        before
          ? `The formula ends where a value should follow: write a column, a number, or a function after “${before.text}”.`
          : "The formula ends where a value should follow: write a column, a number, or a function.",
        token,
      );
    }
    const startsValue = ["column", "number", "string", "name", "(", "json"].includes(token.kind);
    const endsValue =
      before !== undefined && ["column", "number", "string", "name", ")"].includes(before.kind);
    if (startsValue && endsValue) {
      return new FormulaError(
        `“${token.text}” follows a value with nothing between them: write an operator, such as + or *, between them, or a comma between a function's values.`,
        token,
      );
    }
    if (!startsValue && !endsValue) {
      return new FormulaError(
        `A value should come before “${token.text}”: write a column, a number, or a function there.`,
        token,
      );
    }
    return new FormulaError(`“${token.text}” cannot go here: remove it.`, token);
  }

  formula(): Node {
    if (this.peek().kind === "end") {
      throw new FormulaError(
        "Write a formula: columns in brackets, numbers, text in quotation marks, and functions by name.",
        this.peek(),
      );
    }
    const node = this.or();
    const rest = this.peek();
    if (rest.kind !== "end") {
      if (rest.kind === ")")
        throw new FormulaError(
          "This closing parenthesis has no opening one: remove it, or write ( where what it closes starts.",
          rest,
        );
      throw this.unexpected(rest);
    }
    return node;
  }

  private chain(fn: "or" | "and", operand: () => Node): Node {
    let node = operand();
    while (this.isWord(this.peek(), fn)) {
      this.next();
      const right = operand();
      if (node.kind === "call" && node.fn === fn && node.chain) {
        node.args.push(right);
        node.to = right.to;
      } else {
        node = {
          kind: "call",
          fn,
          args: [node, right],
          chain: true,
          from: node.from,
          to: right.to,
        };
      }
    }
    return node;
  }

  private or(): Node {
    return this.chain("or", () => this.and());
  }

  private and(): Node {
    return this.chain("and", () => this.not());
  }

  private not(): Node {
    const token = this.peek();
    if (this.isWord(token, "not") && !this.argumentsAt(this.at + 1)) {
      this.next();
      const operand = this.nested(token, () => this.not());
      return { kind: "call", fn: "not", args: [operand], from: token.from, to: operand.to };
    }
    return this.comparison();
  }

  /**
   * Whether the parentheses opening at token `index` hold a function's
   * arguments rather than one value: nothing, or a comma or a named option
   * outside any inner parentheses. `not (a) = b` is `not` of a comparison;
   * `not(a, b)` is a call.
   */
  private argumentsAt(index: number): boolean {
    if (this.tokens[index]?.kind !== "(") return false;
    let depth = 0;
    for (let at = index + 1; at < this.tokens.length; at++) {
      const token = this.tokens[at] as Token;
      if (token.kind === "(") depth += 1;
      else if (token.kind === ")") {
        if (depth === 0) return at === index + 1;
        depth -= 1;
      } else if (depth === 0 && (token.kind === "," || token.kind === ":")) return true;
      else if (token.kind === "end") return false;
    }
    return false;
  }

  private comparison(): Node {
    const left = this.additive();
    const token = this.peek();
    if (token.kind !== "operator" || BINARY[token.value]?.precedence !== COMPARISON_PRECEDENCE) {
      return left;
    }
    this.next();
    const right = this.additive();
    const after = this.peek();
    if (after.kind === "operator" && BINARY[after.value]?.precedence === COMPARISON_PRECEDENCE) {
      const first = this.text.slice(left.from, left.to).trim();
      const middle = this.text.slice(right.from, right.to).trim();
      throw new FormulaError(
        `Compare two values at a time: write ${first} ${token.value} ${middle} and ${middle} ${after.value} … to compare three.`,
        after,
      );
    }
    return { kind: "call", fn: token.value, args: [left, right], from: left.from, to: right.to };
  }

  private arithmetic(level: 5 | 6, operand: () => Node): Node {
    let node = operand();
    for (;;) {
      const token = this.peek();
      if (token.kind !== "operator" || BINARY[token.value]?.precedence !== level) return node;
      this.next();
      const right = operand();
      const fn = token.value;
      if (BINARY[fn]?.variadic && node.kind === "call" && node.fn === fn && node.chain) {
        node.args.push(right);
        node.to = right.to;
      } else {
        node = {
          kind: "call",
          fn,
          args: [node, right],
          chain: true,
          from: node.from,
          to: right.to,
        };
      }
    }
  }

  private additive(): Node {
    return this.arithmetic(5, () => this.multiplicative());
  }

  private multiplicative(): Node {
    return this.arithmetic(6, () => this.unary());
  }

  private unary(): Node {
    const token = this.peek();
    if (token.kind === "operator" && token.value === "-") {
      this.next();
      const after = this.peek();
      // A minus sign before digits is part of the number.
      if (after.kind === "number") {
        this.next();
        return { kind: "number", text: `-${after.text}`, from: token.from, to: after.to };
      }
      const operand = this.nested(token, () => this.unary());
      return { kind: "call", fn: "-", args: [operand], from: token.from, to: operand.to };
    }
    return this.primary();
  }

  private primary(): Node {
    const token = this.next();
    switch (token.kind) {
      case "number":
        return { kind: "number", text: token.text, from: token.from, to: token.to };
      case "string":
        return {
          kind: "literal",
          literal: { type: "literal", value: token.value },
          from: token.from,
          to: token.to,
        };
      case "column":
        return { kind: "column", ref: this.column(token), from: token.from, to: token.to };
      case "(": {
        const inner = this.nested(token, () => this.or());
        const close = this.next();
        if (close.kind !== ")") {
          if (close.kind === "end") {
            throw new FormulaError(
              "This parenthesis is not closed: write ) where what it holds ends.",
              {
                from: token.from,
                to: token.to,
              },
            );
          }
          throw this.unexpected(close);
        }
        return { kind: "paren", inner, from: token.from, to: close.to };
      }
      case "name":
        return this.named(token);
      default:
        throw this.unexpected(token);
    }
  }

  private column(token: Token): ColumnExpr | CustomExpr {
    const exact = this.columns.find((column) => column.name === token.value);
    if (exact) return exact.ref;
    const loose = looseName(token.value);
    const found = this.columns.filter((column) => looseName(column.name) === loose);
    if (found.length === 1 && found[0]) return found[0].ref;
    if (found.length > 1) {
      throw new FormulaError(
        `Several columns are named “${token.value}”: write the name as the list of columns shows it.`,
        token,
      );
    }
    const near = closestName(
      token.value,
      this.columns.map((column) => column.name),
    );
    throw new FormulaError(
      near
        ? `There is no column named “${token.value}” here: did you mean [${near}]?`
        : `There is no column named “${token.value}” here: type [ to see the columns there are.`,
      token,
    );
  }

  /** A word: a constant, a constant of a kind, or a function's call. */
  private named(token: Token): Node {
    const word = token.value.toLowerCase();
    const open = this.peek();
    if (open.kind !== "(") {
      if (word === "true" || word === "false" || word === "null") {
        const value = word === "null" ? null : word === "true";
        return {
          kind: "literal",
          literal: { type: "literal", value },
          from: token.from,
          to: token.to,
        };
      }
      if (KEYWORDS.has(word)) throw this.unexpected(token);
      const def = this.functions.get(word);
      if (def) {
        throw new FormulaError(
          `${formulaName(def)} is a function: write what it takes in parentheses after it, as ${signature(def)}.`,
          token,
        );
      }
      const column =
        this.columns.find((each) => looseName(each.name) === looseName(token.value))?.name ??
        closestName(
          token.value,
          this.columns.map((each) => each.name),
        );
      const near = closestName(token.value, [...this.functions.values()].map(formulaName));
      throw new FormulaError(
        column
          ? `Columns are written in brackets: write [${column}].`
          : near
            ? `There is no function named ${token.text}: did you mean ${near}(…)? Columns are written in brackets.`
            : `There is no function or column named ${token.text}: write columns in brackets, and type a function's first letters to see the functions there are.`,
        token,
      );
    }
    this.next();
    const args: Node[] = [];
    const options: Record<string, Json> = {};
    let optionsSpan: FormulaSpan | undefined;
    if (this.peek().kind !== ")") {
      for (;;) {
        const start = this.peek();
        if (start.kind === "," || start.kind === ")") {
          throw new FormulaError("A value is missing here: write one, or remove the comma.", start);
        }
        if (start.kind === "name" && this.peek(1).kind === ":") {
          this.next();
          this.next();
          if (Object.hasOwn(options, start.value)) {
            throw new FormulaError(`${start.value} is given twice: write it once.`, start);
          }
          const value = this.optionValue();
          options[start.value] = value.value;
          optionsSpan = { from: optionsSpan?.from ?? start.from, to: value.to };
        } else {
          if (optionsSpan) {
            throw new FormulaError(
              "Values come before named options: move this value before them.",
              start,
            );
          }
          args.push(this.nested(token, () => this.or()));
        }
        const separator = this.next();
        if (separator.kind === ")") break;
        if (separator.kind !== ",") {
          if (separator.kind === "end") {
            throw new FormulaError(
              `The parentheses after ${token.text} are not closed: write ) after its last value.`,
              {
                from: token.from,
                to: open.to,
              },
            );
          }
          throw this.unexpected(separator);
        }
      }
    } else {
      this.next();
    }
    const close = this.tokens[this.at - 1] as Token;
    const span = { from: token.from, to: close.to };
    if (LITERAL_FORMS.has(word) && Object.keys(options).length === 0) {
      return { kind: "literal", literal: this.literalForm(word, token, args), ...span };
    }
    if (word === "attribute" && Object.keys(options).length === 0) {
      const [arg] = args;
      if (args.length !== 1 || arg?.kind !== "literal" || typeof arg.literal.value !== "string") {
        throw new FormulaError(
          'attribute(…) takes a name written as text, such as attribute("region").',
          span,
        );
      }
      return { kind: "attribute", name: arg.literal.value, ...span };
    }
    const def = this.functions.get(word);
    const node: Node = { kind: "call", fn: def?.name ?? token.text, args, ...span };
    if (Object.keys(options).length > 0) {
      node.options = options;
      node.optionsSpan = optionsSpan;
    }
    return node;
  }

  /** `date("2026-01-15")`, `datetime(…)`, `number("1.50")`: one constant, of that kind. */
  private literalForm(word: string, token: Token, args: Node[]): LiteralExpr {
    const [arg] = args;
    const as = word as "date" | "datetime" | "number";
    if (args.length === 1 && arg?.kind === "literal" && arg.literal.as === undefined) {
      return { type: "literal", value: arg.literal.value, as };
    }
    if (args.length === 1 && arg?.kind === "number") {
      const value = Number(arg.text);
      if (Number.isFinite(value)) return { type: "literal", value, as };
    }
    throw new FormulaError(
      as === "number"
        ? `number(…) takes digits written as text, such as number("1.50").`
        : `${as}(…) takes a ${as === "date" ? "date" : "date and time"} written as text, such as ${as}("2026-01-15").`,
      { from: token.from, to: (this.tokens[this.at - 1] as Token).to },
    );
  }

  /** An option's value: text, a number, true, false, null, or a JSON object or list. */
  private optionValue(): { value: Json; to: number } {
    const token = this.next();
    switch (token.kind) {
      case "string":
        return { value: token.value, to: token.to };
      case "number":
        return { value: Number(token.text), to: token.to };
      case "operator":
        if (token.value === "-" && this.peek().kind === "number") {
          const number = this.next();
          return { value: -Number(number.text), to: number.to };
        }
        break;
      case "name": {
        const word = token.value.toLowerCase();
        if (word === "true" || word === "false") return { value: word === "true", to: token.to };
        if (word === "null") return { value: null, to: token.to };
        break;
      }
      case "json":
      case "column":
        try {
          return { value: JSON.parse(token.text) as Json, to: token.to };
        } catch {
          break;
        }
      default:
        break;
    }
    throw new FormulaError(
      "This option's value cannot be read: write text in quotation marks, a number, true, false, or null.",
      token,
    );
  }
}

/** The expression a tree stands for, noting where each part of it is written. */
function toExpr(node: Node, path: string, spans: Map<string, FormulaSpan>): Expr {
  if (node.kind === "paren") return toExpr(node.inner, path, spans);
  spans.set(path, { from: node.from, to: node.to });
  switch (node.kind) {
    case "number": {
      const literal = numberLiteral(node.text);
      if (!literal) {
        throw new FormulaError(
          "This number has more digits than a database holds (38): write it with 38 digits or fewer.",
          node,
        );
      }
      return literal.as === undefined
        ? { type: "literal", value: literal.value }
        : { type: "literal", value: literal.value, as: literal.as };
    }
    case "literal":
      return node.literal;
    case "column":
      return node.ref;
    case "attribute":
      return { type: "attribute", name: node.name };
    case "call": {
      const at = (segment: string) => (path === "" ? segment : `${path}.${segment}`);
      const expr: Expr = {
        type: "call",
        fn: node.fn,
        args: node.args.map((arg, index) => toExpr(arg, `${at("args")}[${index}]`, spans)),
      };
      if (node.options) {
        expr.options = node.options;
        spans.set(at("options"), node.optionsSpan ?? { from: node.from, to: node.to });
      }
      return expr;
    }
  }
}

/** The span of the part at `path` within an expression, or of the nearest part holding it. */
function spanAt(spans: ReadonlyMap<string, FormulaSpan>, path: string): FormulaSpan | undefined {
  const segments = parsePath(path);
  if (!segments) return spans.get("");
  for (let length = segments.length; length >= 0; length--) {
    const found = spans.get(formatPath(segments.slice(0, length)));
    if (found) return found;
  }
  return undefined;
}

// ---------------------------------------------------------------------------
// Formulas of a query's parts
// ---------------------------------------------------------------------------

/**
 * The part a formula is for: a column of one's own, or a summary, of a
 * stage. `index` is the part being changed; absent for one being added.
 */
export interface FormulaTarget {
  stage: number;
  clause: "custom" | "aggregations";
  index?: number | undefined;
}

function pointOf(query: StructuredQuery, target: FormulaTarget): ScopePoint {
  if (target.clause === "aggregations") return "aggregations";
  const count = query.stages[target.stage]?.custom?.length ?? 0;
  return { clause: "custom", index: target.index ?? count };
}

/**
 * The columns a formula for `target` may name: those the column lists
 * offer at its point (completion offers only those the person may build
 * on), and the stage's hidden columns, which a formula may still read.
 * Each is named by its label; a label two columns share is followed by the
 * column's own name, and then by a number.
 */
export function formulaColumns(
  query: StructuredQuery,
  target: FormulaTarget,
  context: EditContext,
): FormulaColumn[] {
  const resolved = resolve(query, context.metadata, context);
  return columnsOf(resolved, query, target, context);
}

function columnsOf(
  resolved: ResolvedQuery,
  query: StructuredQuery,
  target: FormulaTarget,
  context: EditContext,
): FormulaColumn[] {
  const point = pointOf(query, target);
  const all = scopeOf(resolved, target.stage, point, context.metadata);
  const offered = new Set(
    scopeOf(resolved, target.stage, point, context.metadata, {
      buildableOnly: context.buildableOnly,
    }).flatMap((group) => group.columns.map((entry) => JSON.stringify(entry.ref))),
  );
  const taken = new Set<string>();
  const refs = new Set<string>();
  const columns: FormulaColumn[] = [];
  const add = (
    label: string,
    own: string,
    ref: ColumnExpr | CustomExpr,
    baseType: BaseType,
    group: string,
    isOffered: boolean,
  ) => {
    const key = JSON.stringify(ref);
    if (refs.has(key)) return;
    refs.add(key);
    let name = label;
    if (taken.has(label)) {
      const qualified = `${label} (${columnHint(own) ?? "column"})`;
      name = qualified;
      for (let n = 2; taken.has(name); n++) name = `${qualified} ${n}`;
    }
    taken.add(name);
    columns.push({ name, ref, baseType, group, offered: isOffered });
  };
  for (const group of all) {
    for (const entry of group.columns) {
      if (entry.ref.type === "output") continue;
      add(
        entry.label,
        entry.name,
        entry.ref,
        entry.baseType,
        group.displayName,
        offered.has(JSON.stringify(entry.ref)),
      );
    }
  }
  const stage = resolved.stages[target.stage];
  const inputGroup = all.find((group) => group.kind === "input")?.displayName ?? "";
  for (const column of stage?.inputColumns ?? []) {
    if (column.visibility !== "hidden") continue;
    add(column.displayName, column.name, column.ref, column.baseType, inputGroup, false);
  }
  return columns;
}

/** A formula for `target`'s expression, as its editor shows it. */
export function formulaOf(
  query: StructuredQuery,
  target: FormulaTarget,
  expr: Expr,
  context: EditContext,
): string {
  return printFormula(expr, formulaColumns(query, target, context), context.functions);
}

/** What a formula for a part comes to. */
export interface FormulaReading {
  /** The expression; absent when the text cannot be read. */
  expr?: Expr | undefined;
  /** The type of its values, when it resolves; `unknown` when they have none known. */
  type?: BaseType | undefined;
  /**
   * What is wrong with it, where it is in the text, errors first: what
   * cannot be read, and the query library's diagnostics of the part, in
   * its words.
   */
  problems: FormulaProblem[];
}

/**
 * Reads a formula for `target` and checks it there, as the query would
 * hold it: a column of one's own sees the columns before it, a summary
 * must summarize. Nothing is changed; the edits that add or replace the
 * part (`addCustomColumn`, `addAggregation`, `replacePart`) take `expr`.
 */
export function readFormula(
  query: StructuredQuery,
  target: FormulaTarget,
  text: string,
  context: EditContext,
): FormulaReading {
  const resolvedBefore = resolve(query, context.metadata, context);
  const columns = columnsOf(resolvedBefore, query, target, context);
  const parsed = parseFormula(text, columns, context.functions);
  if (!parsed.expr) return { problems: parsed.problems };
  const reads = resolvedBefore.stages[target.stage];
  const placed = place(query, target, parsed.expr, [
    ...(reads?.inputColumns.map((column) => column.outputName) ?? []),
    ...(reads?.joins.flatMap((join) => join.columns.map((column) => column.outputName)) ?? []),
  ]);
  if (!placed) return { expr: parsed.expr, problems: [] };
  const resolved = resolve(placed.query, context.metadata, context);
  const part = resolved.stages[target.stage]?.[target.clause][placed.index];
  const partPath = formatPath(["stages", target.stage, target.clause, placed.index]);
  const exprPath = `${partPath}.expr`;
  const whole = { from: 0, to: text.length };
  const nodes = new Map<string, ResolvedExpr>();
  if (part) nodesOf(part.expr, nodes);
  const functions = context.functions ?? builtinFunctions();
  const problems: FormulaProblem[] = [];
  const seen = new Set<string>();
  // A summary with no aggregate is said once, of the whole formula, not again at each column;
  // and what is inside a function that does not exist is not judged against it.
  const summarizesNothing = resolved.diagnostics.some(
    (diagnostic) => diagnostic.code === "aggregate-required" && diagnostic.path === exprPath,
  );
  const unknown = resolved.diagnostics
    .filter((diagnostic) => diagnostic.code === "unknown-function")
    .map((diagnostic) => diagnostic.path);
  for (const diagnostic of resolved.diagnostics) {
    // The part's name is not the formula's: its editor checks it.
    if (diagnostic.code === "duplicate-name" || diagnostic.code === "invalid-name") continue;
    if (
      summarizesNothing &&
      diagnostic.code === "aggregate-required" &&
      diagnostic.path !== exprPath
    ) {
      continue;
    }
    if (unknown.some((path) => path !== diagnostic.path && pathWithin(diagnostic.path, path))) {
      continue;
    }
    const found = spanOf(diagnostic, partPath, exprPath, parsed.spans);
    if (found === undefined) continue;
    const span = found === "whole" ? whole : found;
    const message = formulaWords(diagnostic, {
      text,
      span,
      nodes,
      functions,
      operators: WRITTEN_AS_OPERATORS,
      clause: target.clause,
    });
    const key = `${span.from}:${span.to}:${message}`;
    if (seen.has(key)) continue;
    seen.add(key);
    problems.push({ from: span.from, to: span.to, message, severity: diagnostic.severity });
  }
  problems.sort((a, b) =>
    a.severity === b.severity ? a.from - b.from : a.severity === "error" ? -1 : 1,
  );
  return { expr: parsed.expr, type: part?.expr.type, problems };
}

/** Each expression of a part by its path, down through calls; a custom column it uses is its own part. */
function nodesOf(expr: ResolvedExpr, nodes: Map<string, ResolvedExpr>): void {
  nodes.set(expr.path, expr);
  if (expr.kind === "call") for (const arg of expr.args) nodesOf(arg, nodes);
}

/** Where a diagnostic of the placed part falls in the formula; undefined when it is not about the formula. */
function spanOf(
  diagnostic: Diagnostic,
  partPath: string,
  exprPath: string,
  spans: ReadonlyMap<string, FormulaSpan>,
): FormulaSpan | "whole" | undefined {
  if (diagnostic.path === exprPath || diagnostic.path === partPath) return "whole";
  if (diagnostic.path.startsWith(`${exprPath}.`) || diagnostic.path.startsWith(`${exprPath}[`)) {
    return spanAt(spans, diagnostic.path.slice(exprPath.length).replace(/^\./, "")) ?? "whole";
  }
  return undefined;
}

/** The query with `expr` in the target's place, and that place's index; undefined when there is no such stage or part. */
function place(
  query: StructuredQuery,
  target: FormulaTarget,
  expr: Expr,
  /** Names the stage reads, which a new part's name must not repeat. */
  inputNames: readonly string[],
): { query: StructuredQuery; index: number } | undefined {
  const stage = query.stages[target.stage];
  if (!stage || !Number.isInteger(target.stage)) return undefined;
  const parts: NamedExpr[] = [...(stage[target.clause] ?? [])];
  let index = target.index ?? parts.length;
  if (target.index !== undefined) {
    const current = parts[target.index];
    if (!current) return undefined;
    parts[target.index] = { ...current, expr };
  } else {
    const taken = new Set([
      ...inputNames,
      ...[...(stage.custom ?? []), ...(stage.breakouts ?? []), ...(stage.aggregations ?? [])].map(
        (part) => part.name,
      ),
    ]);
    parts.push({ name: uniqueName("formula", taken), expr });
    index = parts.length - 1;
  }
  const next: Stage = { ...stage, [target.clause]: parts };
  return {
    query: { ...query, stages: query.stages.map((each, i) => (i === target.stage ? next : each)) },
    index,
  };
}

// ---------------------------------------------------------------------------
// Completion
// ---------------------------------------------------------------------------

/** Something a formula's editor offers to write where the cursor is. */
export interface FormulaCompletion {
  kind: "column" | "function";
  /** What the list shows: a column's name, or a function's with what it takes: "sum(value)". */
  label: string;
  /** The text that replaces `from` up to `to`. */
  insert: string;
  from: number;
  to: number;
  /** A column's type, or a function's kind of result. */
  baseType?: BaseType | undefined;
  /** Where a column comes from ("Orders"), or a function's description. */
  detail?: string | undefined;
}

/**
 * What to offer at `cursor` in a formula for `target`: the columns and
 * functions whose names match the word being written (`[Tot`, or `su`),
 * columns first among a bracket, functions first among a word. With no
 * word at the cursor, every column offered, then every function. Functions
 * are those the data source can compute (`supports`); a column of one's
 * own is offered no summaries.
 */
export function formulaCompletions(
  query: StructuredQuery,
  target: FormulaTarget,
  text: string,
  cursor: number,
  context: EditContext,
): FormulaCompletion[] {
  const columns = formulaColumns(query, target, context).filter((column) => column.offered);
  const functions = (context.functions ?? builtinFunctions())
    .list()
    .filter(
      (def) =>
        !WRITTEN_AS_OPERATORS.has(def.name) &&
        (!context.supports || context.supports.has(def.name)) &&
        (target.clause === "aggregations" || def.kind !== "aggregate"),
    );
  const word = wordAt(text, cursor);
  if (word === undefined) return [];
  // 0 for the name itself, 1 for a name that starts with the word, 2 for one that holds it.
  const matches = (name: string) => {
    if (word.text === "") return 3;
    const loose = looseName(name);
    const typed = looseName(word.text);
    if (loose === typed) return 0;
    if (loose.startsWith(typed)) return 1;
    return loose.includes(typed) ? 2 : -1;
  };
  const found: { completion: FormulaCompletion; rank: number; order: number }[] = [];
  columns.forEach((column, index) => {
    const rank = matches(column.name);
    if (rank < 0) return;
    found.push({
      rank: rank * 2 + (word.bracket ? 0 : 1),
      order: index,
      completion: {
        kind: "column",
        label: column.name,
        insert: columnToken(column.name),
        from: word.from,
        to: word.to,
        baseType: column.baseType,
        detail: column.group,
      },
    });
  });
  if (!word.bracket) {
    functions.forEach((def, index) => {
      const name = formulaName(def);
      const byWords = word.text !== "" && matches(def.displayName) >= 0 ? 2 : -1;
      const ranks = [matches(name), byWords].filter((rank) => rank >= 0);
      if (ranks.length === 0) return;
      const rank = Math.min(...ranks);
      // A summary's formula lists the summaries before the functions of one row.
      const later = target.clause === "aggregations" && def.kind !== "aggregate" ? 1 : 0;
      found.push({
        rank: rank * 2 + (word.text === "" ? 1 : 0),
        order: columns.length + later * functions.length + index,
        completion: {
          kind: "function",
          label: signature(def),
          insert: `${name}(`,
          from: word.from,
          to: word.to,
          baseType:
            typeof def.returns === "string" && def.returns !== "same" && def.returns !== "common"
              ? def.returns
              : undefined,
          detail: def.description,
        },
      });
    });
  }
  return found
    .sort((a, b) => a.rank - b.rank || a.order - b.order)
    .map((entry) => entry.completion);
}

/**
 * The word being written at `cursor`: inside an open bracket, the column
 * name so far; or letters and digits. An empty word where a value may
 * start; undefined inside text in quotes.
 */
function wordAt(
  text: string,
  cursor: number,
): { text: string; from: number; to: number; bracket: boolean } | undefined {
  // Where the cursor is: inside quotes, inside brackets, or neither.
  let open: number | undefined;
  let quoted = false;
  for (let at = 0; at < cursor; at++) {
    const char = text[at];
    if (open !== undefined) {
      if (char === "\\") at += 1;
      else if (char === "]") open = undefined;
    } else if (quoted) {
      if (char === "\\") at += 1;
      else if (char === '"') quoted = false;
    } else if (char === "[") open = at;
    else if (char === '"') quoted = true;
  }
  if (quoted) return undefined;
  if (open !== undefined) {
    let close = cursor;
    while (close < text.length && text[close] !== "]" && text[close] !== "[") {
      close += text[close] === "\\" ? 2 : 1;
    }
    const to = text[close] === "]" ? close + 1 : Math.min(close, text.length);
    const typed = text.slice(open + 1, cursor).replace(/\\(.)/g, "$1");
    return { text: typed, from: open, to, bracket: true };
  }
  let from = cursor;
  while (from > 0 && /[A-Za-z0-9_]/.test(text[from - 1] as string)) from -= 1;
  let to = cursor;
  while (to < text.length && /[A-Za-z0-9_]/.test(text[to] as string)) to += 1;
  const typed = text.slice(from, cursor);
  // Digits are a number being written, not a name.
  if (/^[0-9]/.test(typed)) return undefined;
  return { text: typed, from, to, bracket: false };
}
