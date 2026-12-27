import type { ParamKind, SqlParam } from "../../src/index.ts";
import { isWord, type Node, parse, split } from "./tsql.ts";

/**
 * What SQL Server makes of the types in a statement the dialect wrote, by
 * its reference, held without running it: a stand-in computes with numbers
 * of any size and knows one collation, so it cannot show either.
 *
 * | Rule | Of https://learn.microsoft.com/en-us/sql/t-sql/… |
 * | --- | --- |
 * | No `COLLATE` on what has an explicit collation already | statements/collation-precedence-transact-sql |
 * | No two explicit collations in one operation | the same |
 * | Text is told apart by its characters: compared, sorted, grouped, and replaced under a binary collation, or found equal under another beside a comparison that is | the dialect's own promise |
 * | A value is cut to a code page (`varchar`) under the collation of the column it is compared with | data-types/char-and-varchar-transact-sql |
 * | No decimal whose places SQL Server would cut to fit 38 digits | data-types/precision-scale-and-length-transact-sql |
 * | No arithmetic on `money`, which is done in four places | data-types/money-and-smallmoney-transact-sql |
 * | No sort in a select another reads, without a limit | queries/select-order-by-clause-transact-sql |
 *
 * A name whose type is not known is taken to be of any. A select whose
 * columns are not named as the compiler names them (`c0`, `v1`) is a
 * person's, or a test's, and compares as whoever wrote it chose: the rules
 * are not held to what it says, only to the selects within it.
 */

/** Text, by the collation it is compared under. */
interface Text {
  kind: "text";
  /** The database's own, a column's, or one a `COLLATE` named; and its name, where it is known. */
  from: "database" | "column" | "explicit";
  collation?: string | undefined;
  /** The collation in whose code page Unicode text was made `varchar`, which loses what it lacks. */
  cutBy?: string | undefined;
  /** The stored column it is, whatever it is compared under; absent for text made of any. */
  of?: string | undefined;
}

/** What is known of an expression's value. */
type Value =
  | Text
  | { kind: "decimal"; precision: number; scale: number }
  | { kind: "integer"; precision: number }
  | { kind: "money" }
  /** A number of a type the reference does not say the digits of: to be cast before it is computed with. */
  | { kind: "loose"; from: string }
  /** An equality of text under a collation that takes other texts for equal too, or one that does not. */
  | { kind: "equality"; exact: boolean }
  | { kind: "other" };

const OTHER: Value = { kind: "other" };
const DEFAULT: Text = { kind: "text", from: "database" };
/** Whether text is told apart by its characters under a collation. */
const isExact = ({ collation }: Text): boolean =>
  collation !== undefined && /_BIN2$/i.test(collation);
const MOST = 38;
const INTEGERS: Readonly<Record<string, number>> = { tinyint: 3, smallint: 5, int: 10, bigint: 19 };

/** A type as SQL Server writes it, as what is known of its values. */
function typed(type: string): Value {
  const [, name = "", first, second] =
    /^(\w+)\s*(?:\(\s*(\w+)\s*(?:,\s*(\w+)\s*)?\))?/.exec(type.trim().toLowerCase()) ?? [];
  if (name === "decimal" || name === "numeric") {
    return { kind: "decimal", precision: Number(first ?? 18), scale: Number(second ?? 0) };
  }
  if (name === "money" || name === "smallmoney") return { kind: "money" };
  if (INTEGERS[name] !== undefined) return { kind: "integer", precision: INTEGERS[name] };
  if (!/^n?(?:var)?char$|^n?text$|^sysname$/.test(name)) return OTHER;
  const collation = / collate (\w+)$/i.exec(type.trim())?.[1];
  return { kind: "text", from: "column", collation };
}

/** Something in a statement these rules do not read. */
export class Unread extends Error {
  constructor(what: string) {
    super(`These rules do not read ${what}.`);
  }
}

/** What the tables a statement reads hold: the type of a column, by its table's name and its own. */
export type ColumnTypes = (table: string, column: string) => string | undefined;

/** The names a select reads by its tables' aliases. */
type Scope = ReadonlyMap<string, (column: string) => Value>;

/** A function that gives one of its arguments' values, or text made of them. */
const SAME = new Set(["ABS", "MIN", "MAX", "ROUND"]);
const TEXTUAL = new Set([
  ...["LOWER", "UPPER", "LTRIM", "RTRIM", "TRIM", "SUBSTRING", "LEFT", "RIGHT", "REPLICATE"],
  ...["REPLACE", "TRANSLATE", "STUFF", "CONCAT", "NCHAR", "REVERSE"],
]);
const COMPARES = new Set(["=", "<", ">", "<=", ">=", "<>", "!="]);
/** The words that part a select, and what its tables are joined by. */
const CLAUSES = new Set([
  ...["SELECT", "FROM", "WHERE", "GROUP", "HAVING", "ORDER", "OFFSET", "UNION", "EXCEPT"],
  ...["INTERSECT", "JOIN", "APPLY", "ON", "OPTION"],
]);

const isText = (node: Node | undefined, ...texts: string[]): boolean =>
  node?.kind === "other" && texts.includes(node.text);
const nameOf = (node: Node | undefined): string | undefined =>
  node?.kind === "name"
    ? node.text.slice(1, -1).replaceAll('""', '"')
    : node?.kind === "word"
      ? node.text
      : undefined;

/** The names the compiler gives a select's columns. */
const COMPILED = /^[a-z]\d+$/;

/** Reads one statement, and lists what in it breaks the rules. */
class Reader {
  readonly broken: string[] = [];
  /** Whether the select being read is the compiler's. */
  #compiled = true;
  readonly #types: ColumnTypes;
  readonly #values: readonly SqlParam[];
  readonly #kinds: readonly ParamKind[];

  constructor(types: ColumnTypes, values: readonly SqlParam[], kinds: readonly ParamKind[]) {
    this.#types = types;
    this.#values = values;
    this.#kinds = kinds;
  }

  #breaks(what: string): void {
    if (this.#compiled) this.broken.push(what);
  }

  /** A select, or several in a `UNION`; the values of the first one's columns, by their names. */
  select(nodes: readonly Node[], outer: Scope, read = false): Map<string, Value> {
    const around = this.#compiled;
    try {
      return this.#select(nodes, outer, read);
    } finally {
      this.#compiled = around;
    }
  }

  /** `read` where another select reads this one. */
  #select(nodes: readonly Node[], outer: Scope, read: boolean): Map<string, Value> {
    const clauses: { word: string; nodes: Node[] }[] = [];
    for (const node of nodes) {
      const word = node.kind === "word" ? node.text.toUpperCase() : "";
      if (CLAUSES.has(word)) clauses.push({ word, nodes: [] });
      else clauses.at(-1)?.nodes.push(node);
    }
    const scope = new Map(outer);
    let columns: Map<string, Value> | undefined;
    // What a select reads is named after it is read: its tables first.
    let start = 0;
    while (start < clauses.length) {
      const next = clauses.findIndex(
        ({ word }, index) => index > start && /^(?:UNION|EXCEPT|INTERSECT)$/.test(word),
      );
      const own = clauses.slice(start, next < 0 ? undefined : next);
      const tables = new Map(scope);
      for (const { word, nodes: part } of own) {
        if (["FROM", "JOIN", "APPLY"].includes(word)) {
          for (const table of split(part)) this.#table(table, tables);
        }
      }
      const listed = new Map<string, Value>();
      this.#compiled = own.some(
        ({ word, nodes: part }) =>
          word === "SELECT" &&
          split(tight(part)).every((item) => COMPILED.test(nameOf(item.at(-1)) ?? "")),
      );
      const has = (clause: string) => own.find(({ word }) => word === clause)?.nodes;
      if (read && has("ORDER") && !has("OFFSET") && !has("SELECT")?.some((n) => isWord(n, "TOP"))) {
        this.#breaks("ORDER BY without a limit in a select another reads");
      }
      for (const { word, nodes: part } of own) {
        if (word === "SELECT") this.#columns(part, tables, listed);
        else if (["ON", "WHERE", "HAVING"].includes(word)) this.condition(joinWords(part), tables);
        else if (word === "GROUP" || word === "ORDER") this.#keys(word, part, tables);
      }
      columns ??= listed;
      start = next < 0 ? clauses.length : next + 1;
    }
    return columns ?? new Map();
  }

  #table(nodes: readonly Node[], scope: Map<string, (column: string) => Value>): void {
    const own = tight(nodes).filter(
      (node) => !isWord(node, "AS", "INNER", "LEFT", "RIGHT", "FULL", "OUTER", "CROSS"),
    );
    const [first] = own;
    if (first?.kind === "group") {
      const inner = tight(first.nodes);
      if (isWord(inner[0], "WITH")) this.broken.push("WITH in a select another reads");
      const alias = nameOf(own[1]) ?? "";
      if (isWord(inner[0], "SELECT")) {
        const columns = this.select(first.nodes, scope, true);
        scope.set(alias, (column) => stored(columns.get(column)));
      } else scope.set(alias, () => OTHER);
      return;
    }
    const names = own.filter((node) => !isText(node, ".")).flatMap((node) => nameOf(node) ?? []);
    const dotted = own.filter((node) => isText(node, ".")).length;
    const table = names[dotted] ?? "";
    scope.set(names[dotted + 1] ?? table, (column) => {
      const type = this.#types(table, column);
      if (type === undefined) return OTHER;
      const value = typed(type);
      const of = `${names[dotted + 1] ?? table}.${column}`;
      return value.kind === "text" ? { ...value, of } : value;
    });
  }

  #columns(nodes: readonly Node[], scope: Scope, listed: Map<string, Value>): void {
    let own = tight(nodes);
    if (isWord(own[0], "DISTINCT", "ALL")) own = own.slice(1);
    if (isWord(own[0], "TOP")) own = own.slice(2);
    for (const item of split(own)) {
      const as = item.findLastIndex((node) => isWord(node, "AS"));
      const value = this.value(as < 0 ? item : item.slice(0, as), scope);
      const name = nameOf(as < 0 ? item.at(-1) : item[as + 1]);
      if (name !== undefined) listed.set(name, value);
    }
  }

  #keys(clause: string, nodes: readonly Node[], scope: Scope): void {
    const own = tight(nodes).filter((node) => !isWord(node, "BY", "ASC", "DESC"));
    const keys = split(own).map((key) => this.value(key, scope));
    /** Whether a grouping has the same column by its characters too, whose groups it then has. */
    const beside = (key: Value): boolean =>
      clause === "GROUP" &&
      key.kind === "text" &&
      key.of !== undefined &&
      keys.some((other) => other.kind === "text" && isExact(other) && other.of === key.of);
    for (const key of keys) if (!beside(key)) this.told(key, clause);
  }

  /** A condition, whose parts that are equal under a collation must be beside one that is exact. */
  condition(nodes: readonly Node[], scope: Scope): void {
    this.settled(this.value(nodes, scope));
  }

  /** What an equality is as a condition of its own. */
  settled(value: Value): Value {
    if (value.kind !== "equality") return value;
    if (!value.exact) this.#breaks("= of text takes other texts for equal");
    return OTHER;
  }

  /** Text that an operation tells apart by its characters. */
  told(value: Value, what: string): void {
    if (value.kind === "text" && !isExact(value)) {
      this.#breaks(`${what} of text under ${value.collation ?? `the ${value.from}'s collation`}`);
    }
  }

  /** The value of an expression: what `OR` joins, and so on down to a name. */
  value(nodes: readonly Node[], scope: Scope): Value {
    return new Expression(tight(nodes), scope, this).whole();
  }

  /** Letters replaced one for one must be whole: a character past U+FFFF is two halves, which others share. */
  replaced(letters: readonly Node[]): void {
    for (const node of letters) {
      if (node.kind !== "param") continue;
      const table = this.#values[Number(node.text.slice(2)) - 1];
      if (typeof table === "string" && /[\u{10000}-\u{10ffff}]/u.test(table)) {
        this.broken.push("TRANSLATE of characters past U+FFFF, which it takes by their halves");
      }
    }
  }

  param(text: string): Value {
    const index = Number(text.slice(2)) - 1;
    const value = this.#values[index];
    switch (this.#kinds[index]) {
      case "integer":
        return { kind: "integer", precision: Math.abs(Number(value)) < 2 ** 31 ? 10 : 19 };
      case "number":
      case "boolean":
      case "zone":
        return OTHER;
      default:
        return DEFAULT;
    }
  }

  /** The value of an operation that compares or joins its operands' text. */
  together(values: readonly Value[], what: string): Value {
    const texts = values.filter((value) => value.kind === "text");
    if (texts.length === 0) return OTHER;
    const of = (from: Text["from"]) => texts.filter((each) => each.from === from);
    const named = new Set(of("explicit").map(({ collation }) => collation));
    if (named.size > 1) this.#breaks(`${what} joins ${[...named].join(" and ")}`);
    const [first = DEFAULT] = [...of("explicit"), ...of("column"), ...of("database")];
    return { kind: "text", from: first.from, collation: first.collation };
  }

  /** The equality of two values: of text, under which collation, and of what a code page kept of one. */
  equal(a: Value, b: Value): Value {
    const under = this.together([a, b], "=");
    if (under.kind !== "text") return OTHER;
    for (const [one, other] of [
      [a, b],
      [b, a],
    ] as const) {
      if (one.kind !== "text" || one.cutBy === undefined || other.kind !== "text") continue;
      if (one.cutBy !== other.collation) {
        this.#breaks(`a value cut by ${one.cutBy} is compared with one in ${other.collation}`);
      }
    }
    return { kind: "equality", exact: isExact(under) };
  }

  collated(value: Value, collation: string): Value {
    if (value.kind === "text" && value.from === "explicit") {
      this.#breaks(`COLLATE ${collation} on what is in ${value.collation}`);
    }
    const cutBy = value.kind === "text" ? value.cutBy : undefined;
    const of = value.kind === "text" ? value.of : undefined;
    return { kind: "text", from: "explicit", collation, cutBy, of };
  }

  /** The value of `a` and `b` in arithmetic, or as values of one choice. */
  arithmetic(operator: string, a: Value, b: Value): Value {
    // Whole numbers of whatever type have no places to lose in a choice.
    const whole = (value: Value) =>
      value.kind === "loose" ||
      value.kind === "integer" ||
      (value.kind === "decimal" && value.scale === 0);
    if (operator === "choice" && whole(a) && whole(b)) return b.kind === "loose" ? b : a;
    for (const each of [a, b]) {
      if (each.kind === "loose") {
        this.#breaks(`${operator} of what ${each.from} gives, of a type not said`);
        return OTHER;
      }
    }
    if (a.kind === "money" || b.kind === "money") {
      if (operator !== "choice" || a.kind !== b.kind) this.#breaks(`${operator} of money`);
      return OTHER;
    }
    if (a.kind === "integer" && b.kind === "integer") {
      return { kind: "integer", precision: Math.max(a.precision, b.precision) };
    }
    const digits = (value: Value): [number, number] | null =>
      value.kind === "decimal"
        ? [value.precision, value.scale]
        : value.kind === "integer"
          ? [value.precision, 0]
          : null;
    const [left, right] = [digits(a), digits(b)];
    if (left === null || right === null || operator === "/" || operator === "%") return OTHER;
    const [p1, s1] = left;
    const [p2, s2] = right;
    const integral = Math.max(p1 - s1, p2 - s2);
    let precision: number;
    let scale: number;
    let kept: number;
    if (operator === "*") {
      precision = p1 + p2 + 1;
      scale = s1 + s2;
      kept =
        precision <= MOST
          ? scale
          : precision - scale < 32
            ? Math.min(scale, MOST - (precision - scale))
            : Math.min(scale, 6);
    } else {
      scale = Math.max(s1, s2);
      precision = integral + scale + (operator === "choice" ? 0 : 1);
      kept = precision <= MOST ? scale : Math.min(scale, MOST - integral);
    }
    if (kept < scale) {
      this.#breaks(
        `${operator} of decimal(${p1}, ${s1}) and decimal(${p2}, ${s2}) keeps ${kept} of ${scale} places`,
      );
    }
    return { kind: "decimal", precision: Math.min(precision, MOST), scale: kept };
  }
}

/** A column that holds `value`: text in it has its collation as a column's own. */
const stored = (value: Value | undefined): Value =>
  value?.kind === "text" ? { ...value, from: "column" } : (value ?? OTHER);

/** Without the blanks between. */
const tight = (nodes: readonly Node[]): Node[] =>
  nodes.filter((node) => !(node.kind === "other" && /^\s+$/.test(node.text)));

/** A condition without the word that begins the next join (`… LEFT JOIN`). */
const joinWords = (nodes: readonly Node[]): Node[] => {
  const own = tight(nodes);
  while (isWord(own.at(-1), "INNER", "LEFT", "RIGHT", "FULL", "OUTER", "CROSS")) own.pop();
  return own;
};

/** One expression, read by what binds loosest first. */
class Expression {
  #at = 0;
  readonly #nodes: readonly Node[];
  readonly #scope: Scope;
  readonly #reader: Reader;

  constructor(nodes: readonly Node[], scope: Scope, reader: Reader) {
    this.#nodes = nodes;
    this.#scope = scope;
    this.#reader = reader;
  }

  get #next(): Node | undefined {
    return this.#nodes[this.#at];
  }

  #take(...words: string[]): boolean {
    if (!isWord(this.#next, ...words)) return false;
    this.#at++;
    return true;
  }

  whole(): Value {
    const value = this.#either();
    if (this.#at < this.#nodes.length) {
      const left = this.#nodes
        .slice(this.#at)
        .map((node) => (node.kind === "group" ? "(…)" : node.text));
      throw new Unread(`${left.join(" ").slice(0, 200)}`);
    }
    return value;
  }

  #either(): Value {
    const value = this.#all();
    if (!isWord(this.#next, "OR")) return value;
    this.#reader.settled(value);
    while (this.#take("OR")) this.#reader.settled(this.#all());
    return OTHER;
  }

  #all(): Value {
    const parts = [this.#condition()];
    while (this.#take("AND")) parts.push(this.#condition());
    const [only] = parts;
    if (parts.length === 1 && only !== undefined) return only;
    const equalities = parts.filter((part) => part.kind === "equality");
    return equalities.length === 0
      ? OTHER
      : { kind: "equality", exact: equalities.some(({ exact }) => exact) };
  }

  #condition(): Value {
    if (this.#take("NOT")) {
      this.#reader.settled(this.#condition());
      return OTHER;
    }
    if (this.#take("EXISTS")) {
      this.#primary();
      return OTHER;
    }
    const left = this.#sum();
    const next = this.#next;
    if (next?.kind === "other" && COMPARES.has(next.text)) {
      this.#at++;
      const right = this.#sum();
      if (next.text === "=") return this.#reader.equal(left, right);
      this.#reader.told(this.#reader.together([left, right], next.text), next.text);
      return OTHER;
    }
    if (this.#take("IS")) {
      this.#take("NOT");
      this.#take("NULL");
      return OTHER;
    }
    this.#take("NOT");
    if (this.#take("LIKE")) {
      this.#reader.told(this.#reader.together([left, this.#sum()], "LIKE"), "LIKE");
      if (this.#take("ESCAPE")) this.#primary();
      return OTHER;
    }
    if (this.#take("BETWEEN")) {
      const low = this.#sum();
      this.#take("AND");
      const all = this.#reader.together([left, low, this.#sum()], "BETWEEN");
      this.#reader.told(all, "BETWEEN");
      return OTHER;
    }
    if (this.#take("IN")) {
      const list = this.#next;
      this.#at++;
      const values = list?.kind === "group" ? this.#args(list.nodes) : [];
      this.#reader.told(this.#reader.together([left, ...values], "IN"), "IN");
      return OTHER;
    }
    return left;
  }

  #sum(): Value {
    let value = this.#product();
    while (isText(this.#next, "+", "-")) {
      const operator = (this.#next as { text: string }).text;
      this.#at++;
      const right = this.#product();
      const text = value.kind === "text" || right.kind === "text";
      value = text
        ? this.#reader.together([value, right], operator)
        : this.#reader.arithmetic(operator, value, right);
    }
    return value;
  }

  #product(): Value {
    let value = this.#unary();
    while (isText(this.#next, "*", "/", "%")) {
      const operator = (this.#next as { text: string }).text;
      this.#at++;
      value = this.#reader.arithmetic(operator, value, this.#unary());
    }
    return value;
  }

  #unary(): Value {
    if (isText(this.#next, "-", "+")) this.#at++;
    let value = this.#primary();
    while (this.#take("COLLATE")) {
      value = this.#reader.collated(value, nameOf(this.#next) ?? "");
      this.#at++;
    }
    return value;
  }

  #args(nodes: readonly Node[]): Value[] {
    if (tight(nodes).length === 0) return [];
    if (isWord(tight(nodes)[0], "SELECT")) {
      return [...this.#reader.select(nodes, this.#scope, true).values()].map(stored);
    }
    return split(nodes).map((arg) => this.#reader.value(arg, this.#scope));
  }

  #primary(): Value {
    const node = this.#next;
    this.#at++;
    switch (node?.kind) {
      case "string":
        return DEFAULT;
      case "param":
        return this.#reader.param(node.text);
      case "group": {
        const [value = OTHER] = this.#args(node.nodes);
        return value;
      }
      case "other":
        // A number, or the star of COUNT(*).
        if (/^[\d.*]/.test(node.text)) return OTHER;
        break;
      case "name":
        return this.#name(node);
      case "word":
        return this.#word(node);
    }
    throw new Unread(node === undefined ? "the end" : `“${node.text}” as a value`);
  }

  #name(first: Node): Value {
    const names = [nameOf(first) ?? ""];
    while (isText(this.#next, ".")) {
      names.push(nameOf(this.#nodes[this.#at + 1]) ?? "");
      this.#at += 2;
    }
    const [column = "", table] = names.reverse();
    if (table !== undefined) return this.#scope.get(table)?.(column) ?? OTHER;
    // A name alone is one of whichever table read here has it.
    for (const of of this.#scope.values()) {
      const value = of(column);
      if (value.kind !== "other") return value;
    }
    return OTHER;
  }

  #word(node: { text: string } & Node): Value {
    const word = node.text.toUpperCase();
    if (word === "NULL") return OTHER;
    if (word === "CASE") return this.#case();
    const group = this.#next;
    if (group?.kind !== "group") return this.#name(node);
    this.#at++;
    const value = this.#function(word, group.nodes);
    // A window's own keys.
    if (this.#take("OVER")) {
      const over = this.#next;
      this.#at++;
      if (over?.kind === "group") this.#over(over.nodes);
    }
    return value;
  }

  #over(nodes: readonly Node[]): void {
    const own = tight(nodes);
    const frame = own.findIndex((node) => isWord(node, "ROWS", "RANGE"));
    const keys = (frame < 0 ? own : own.slice(0, frame)).map(
      (node): Node => (isWord(node, "ORDER", "PARTITION") ? { kind: "other", text: "," } : node),
    );
    for (const key of split(keys.filter((node) => !isWord(node, "BY", "ASC", "DESC")))) {
      if (key.length > 0) this.#reader.told(this.#reader.value(key, this.#scope), "OVER");
    }
  }

  #case(): Value {
    let value: Value | undefined;
    const choice = (next: Value) => {
      value =
        value === undefined
          ? next
          : value.kind === "text" || next.kind === "text"
            ? this.#reader.together([value, next], "CASE")
            : this.#reader.arithmetic("choice", value, next);
    };
    while (this.#take("WHEN")) {
      this.#reader.settled(this.#either());
      this.#take("THEN");
      choice(this.#either());
    }
    if (this.#take("ELSE")) choice(this.#either());
    if (!this.#take("END")) throw new Unread("a CASE without its END");
    return value ?? OTHER;
  }

  #function(name: string, nodes: readonly Node[]): Value {
    if (name === "CAST" || name === "TRY_CAST") {
      const as = nodes.findLastIndex((node) => isWord(node, "AS"));
      return this.#cast(this.#reader.value(nodes.slice(0, as), this.#scope), nodes.slice(as + 1));
    }
    if (name === "CONVERT" || name === "TRY_CONVERT") {
      const [type = [], value = []] = split(nodes);
      return this.#cast(this.#reader.value(value, this.#scope), type);
    }
    // The word that names a part of a time is no value.
    if (/^DATE(?:ADD|DIFF|DIFF_BIG|PART|NAME|TRUNC)$/.test(name)) {
      for (const arg of split(nodes).slice(1)) this.#reader.value(arg, this.#scope);
      return OTHER;
    }
    if (name === "TRIM") {
      const from = nodes.findIndex((node) => isWord(node, "FROM"));
      const parts = from < 0 ? [nodes] : [nodes.slice(0, from), nodes.slice(from + 1)];
      return this.#reader.together(
        parts.map((part) => this.#reader.value(part, this.#scope)),
        name,
      );
    }
    if (name === "TRANSLATE") this.#reader.replaced(tight(split(nodes)[1] ?? []));
    const distinct = isWord(tight(nodes)[0], "DISTINCT");
    const args = this.#args(distinct ? tight(nodes).slice(1) : nodes);
    const [first = OTHER] = args;
    if (
      distinct ||
      ["MIN", "MAX", "REPLACE", "TRANSLATE", "CHARINDEX", "PATINDEX"].includes(name)
    ) {
      this.#reader.told(this.#reader.together(args, name), name);
    }
    if (TEXTUAL.has(name)) {
      const text = this.#reader.together(args, name);
      if (text.kind !== "text") return DEFAULT;
      // Blanks that end a text are not compared, so without them it is the same one.
      return name === "RTRIM" && first.kind === "text" ? { ...text, of: first.of } : text;
    }
    if (SAME.has(name)) return first;
    switch (name) {
      case "FLOOR":
      case "CEILING":
        return first.kind === "decimal" ? { kind: "loose", from: name } : first;
      case "LEN":
      case "DATALENGTH":
        // A `bigint`, of the types that hold the longest text and bytes.
        return { kind: "integer", precision: 19 };
      case "SUM":
        if (first.kind === "money") return this.#reader.arithmetic(name, first, first);
        return first.kind === "decimal"
          ? { kind: "decimal", precision: MOST, scale: first.scale }
          : first;
      case "COALESCE":
      case "NULLIF":
        return args.reduce((value, next) =>
          value.kind === "text" || next.kind === "text"
            ? this.#reader.together([value, next], name)
            : this.#reader.arithmetic("choice", value, next),
        );
      case "LAG":
      case "LEAD":
      case "FIRST_VALUE":
      case "LAST_VALUE":
        return first;
      default:
        this.#reader.together(args, name);
        return OTHER;
    }
  }

  #cast(value: Value, type: readonly Node[]): Value {
    const name = written(type).trim();
    const to = typed(name);
    if (to.kind !== "text") return to;
    // Text keeps its collation; what is not text has the database's as text.
    if (value.kind !== "text") return DEFAULT;
    return { ...value, cutBy: /^n/i.test(name) ? undefined : (value.collation ?? "the database") };
  }
}

const written = (nodes: readonly Node[]): string =>
  nodes.map((node) => (node.kind === "group" ? `(${written(node.nodes)})` : node.text)).join("");

/** What in a statement of the dialect's breaks SQL Server's rules of types; none where all of it holds. */
export function brokenRules(
  text: string,
  values: readonly SqlParam[] = [],
  kinds: readonly ParamKind[] = [],
  types: ColumnTypes = () => undefined,
): string[] {
  const reader = new Reader(types, values, kinds);
  reader.select(parse(text), new Map());
  return [...new Set(reader.broken)];
}
