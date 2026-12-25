import type { BaseType } from "@novi/core";
import type { Diagnostic } from "./diagnostics.ts";
import type { FunctionDef, FunctionRegistry, ParamType } from "./functions/registry.ts";
import { arity, paramAt } from "./functions/registry.ts";
import type { ResolvedExpr } from "./resolved.ts";
import { familyOf, valuesOfType } from "./types.ts";

/**
 * The query library's diagnostics of a formula, said to the person writing
 * it: what is wrong, by what they wrote, and what to write instead. The
 * resolver names parts as the question's sentence does ("Subtract needs a
 * number."); a formula's reader says it in the formula's own terms ("- needs
 * a number on each side, and "x" is text: write a number, such as 10, or a
 * column of numbers."). The page shows these as they are.
 */

/**
 * A function's name in formulas: its registry name in camel case
 * (`count-distinct` is `countDistinct`), or for an operator its display
 * name (`+` is `add`), used where it is not written between its arguments.
 */
export function formulaName(def: Pick<FunctionDef, "name" | "displayName">): string {
  const base = /^[A-Za-z][A-Za-z0-9-]*$/.test(def.name) ? def.name : def.displayName;
  const words = base.split(/[^A-Za-z0-9]+/).filter((word) => word !== "");
  return words
    .map((word, index) =>
      index === 0 ? word.toLowerCase() : word[0]?.toUpperCase() + word.slice(1).toLowerCase(),
    )
    .join("");
}

/** What a formula's diagnostic is said with. */
export interface FormulaSaid {
  /** The formula as written. */
  text: string;
  /** Where in the text the diagnostic is. */
  span: { from: number; to: number };
  /** The part's resolved expressions, by their path in the query. */
  nodes: ReadonlyMap<string, ResolvedExpr>;
  functions: FunctionRegistry;
  /** Functions written between or before their values (`+`, `and`, `not`), by registry name. */
  operators: ReadonlySet<string>;
  /** Whether the formula is a summary's or a column of one's own's. */
  clause: "custom" | "aggregations";
}

/** The message for a diagnostic of a formula, or the resolver's own where it needs no other. */
export function formulaWords(diagnostic: Diagnostic, said: FormulaSaid): string {
  const written = said.text.slice(said.span.from, said.span.to).trim();
  const node = said.nodes.get(diagnostic.path);
  const parent = said.nodes.get(parentPath(diagnostic.path));
  switch (diagnostic.code) {
    case "type-mismatch":
      if (node && parent?.kind === "call") return mismatch(node, parent, written, said);
      break;
    case "wrong-arguments":
      if (diagnostic.path.endsWith(".args") && parent === undefined) {
        const call = said.nodes.get(diagnostic.path.slice(0, -".args".length));
        if (call?.kind === "call") return argumentCount(call, said);
      }
      if (node && parent?.kind === "call" && /\.args\[\d+\]$/.test(diagnostic.path)) {
        return notConstant(node, parent, written, said);
      }
      break;
    case "aggregate-required":
      if (said.clause === "aggregations" && (node === undefined || node.path.endsWith(".expr"))) {
        return noSummary(said.text.trim(), node);
      }
      if (node) return rowValue(written, node);
      break;
    case "aggregate-not-allowed":
      if (node?.kind === "call") {
        return said.clause === "custom"
          ? `${quoted(written)} adds up many rows, and a column of your own has a value for each row: write it as a summary instead, or leave out ${fnWords(node.fn, said)}.`
          : `${quoted(written)} is a summary inside another, which a summary cannot hold: write the summaries side by side instead, such as sum([Total]) / count().`;
      }
      break;
    case "unknown-function":
      if (node?.kind === "invalid" && node.expr.type === "call") {
        return unknownFunction(node.expr.fn, said);
      }
      break;
    case "unsupported-function":
      if (node?.kind === "call") {
        const of =
          diagnostic.withheldType === undefined
            ? ""
            : ` of ${valuesOfType(diagnostic.withheldType)}`;
        return `This data source's database cannot work out ${fnWords(node.fn, said)}${of}: write the formula without it.`;
      }
      break;
    case "invalid-option": {
      const call = said.nodes.get(diagnostic.path.replace(/\.options$/, ""));
      if (call?.kind === "call") return optionWords(call, written, said);
      break;
    }
    case "invalid-literal":
      if (node?.kind === "literal") return literalWords(node, written);
      break;
    case "attribute-not-allowed":
      return "attribute(…) is for row policies: in a question, write a value or a column instead.";
    default:
      break;
  }
  return diagnostic.message;
}

/** The path of what holds the expression at `path`: `….args[1]` is in `…`. */
function parentPath(path: string): string {
  const match = /^(.*)\.args\[\d+\]$/.exec(path);
  return match?.[1] ?? "";
}

/** A function as the formula writes it: `-`, `and`, or `round(…)`. */
function fnWords(def: FunctionDef, said: FormulaSaid): string {
  return said.operators.has(def.name) ? `“${def.name}”` : `${formulaName(def)}(…)`;
}

/** What was written, quoted unless it is text in quotation marks already. */
function quoted(written: string): string {
  return written.startsWith('"') ? written : `“${written}”`;
}

/** What a value of a type is, in words: "a number", "text"; undefined when it is not known. */
function kindOf(type: BaseType): string | undefined {
  switch (familyOf(type)) {
    case "number":
      return "a number";
    case "string":
      return "text";
    case "boolean":
      return "a condition (true or false)";
    case "temporal":
      return "a date or time";
    case "other":
      return "a value that is not a number, text, or a time";
    default:
      return undefined;
  }
}

/** What a parameter of a type needs, and what to write for it. */
function needOf(type: ParamType, written: string, arg: ResolvedExpr, said: FormulaSaid) {
  const cast = (name: string) => {
    const def = said.functions.get(name);
    return def ? `${formulaName(def)}(${written})` : undefined;
  };
  switch (type) {
    case "number": {
      if (arg.kind === "literal" && typeof arg.value === "string") {
        const digits = arg.value.trim();
        return {
          need: "a number",
          write: /^[-+]?(\d+\.?\d*|\.\d+)$/.test(digits)
            ? `write it without quotation marks, as ${digits}`
            : "write a number, such as 10, or a column of numbers",
        };
      }
      const asNumber = familyOf(arg.type) === "string" ? cast("to-number") : undefined;
      return {
        need: "a number",
        write: `write a number, such as 10, or a column of numbers${asNumber ? `, or ${asNumber} for the number its text holds` : ""}`,
      };
    }
    case "string": {
      const asText = cast("to-text");
      return {
        need: "text",
        write: `write text in quotation marks, such as "paid"${asText ? `, or ${asText}` : ""}`,
      };
    }
    case "boolean": {
      const family = familyOf(arg.type);
      const example =
        family === "number"
          ? `${written} > 0`
          : family === "string"
            ? `${written} = "paid"`
            : family === "temporal"
              ? `${written} > date("2026-01-15")`
              : `[Status] = "paid"`;
      return {
        need: "a condition (true or false)",
        write: `write a comparison, such as ${example}`,
      };
    }
    case "temporal":
      return {
        need: "a date or time",
        write: `write a column of dates or times, or a date, such as date("2026-01-15")`,
      };
    case "ordered":
      return {
        need: "a number, text, or a time",
        write: "write a column of numbers, text, or times",
      };
    default:
      return { need: "another kind of value", write: "write a value of that kind" };
  }
}

/** An argument of the wrong type: what the function needs, what was written, what to write. */
function mismatch(
  arg: ResolvedExpr,
  call: Extract<ResolvedExpr, { kind: "call" }>,
  written: string,
  said: FormulaSaid,
): string {
  const index = call.args.indexOf(arg);
  const param = paramAt(call.fn, index);
  const kind = kindOf(arg.type) ?? "another kind of value";
  const who = fnWords(call.fn, said);
  if (param?.type === "same") {
    const first = call.args.find((other) => other !== arg && kindOf(other.type) !== undefined);
    const wanted = first ? kindOf(first.type) : undefined;
    return wanted
      ? `${who} needs values of one kind, and ${quoted(written)} is ${kind} where the others are ${wanted}: write ${wanted} here.`
      : `${who} needs values of one kind, and ${quoted(written)} is ${kind}: write values of one kind.`;
  }
  const { need, write } = needOf(param?.type ?? "any", written, arg, said);
  const where = said.operators.has(call.fn.name)
    ? call.args.length > 1
      ? " on each side"
      : ""
    : "";
  return `${who} needs ${need}${where}, and ${quoted(written)} is ${kind}: ${write}.`;
}

/** "sum(value)", "substring(text, start, length?)", "timeBucket(time, unit: …)". */
export function signature(def: FunctionDef): string {
  const params = def.params.map(
    (param) => `${param.name}${param.variadic ? "…" : ""}${param.optional ? "?" : ""}`,
  );
  const shape = (def.options as { shape?: Record<string, unknown> } | undefined)?.shape;
  const options = shape ? Object.keys(shape).map((key) => `${key}: …`) : [];
  return `${formulaName(def)}(${[...params, ...options].join(", ")})`;
}

/** Too many or too few values for a function. */
function argumentCount(call: Extract<ResolvedExpr, { kind: "call" }>, said: FormulaSaid): string {
  const { min, max } = arity(call.fn);
  const takes =
    min === max
      ? `${min} value${min === 1 ? "" : "s"}`
      : max === Number.POSITIVE_INFINITY
        ? `at least ${min} value${min === 1 ? "" : "s"}`
        : `${min} to ${max} values`;
  const given = call.args.length;
  const has = `${given === 0 ? "none is" : `${given} ${given === 1 ? "is" : "are"}`} given`;
  if (said.operators.has(call.fn.name)) {
    return `${fnWords(call.fn, said)} takes ${takes}, and ${has}: write a value on each side of it.`;
  }
  return `${formulaName(call.fn)}(…) takes ${takes}, and ${has}: write it as ${signature(call.fn)}.`;
}

/** A parameter that must be written out, given something worked out from each row. */
function notConstant(
  arg: ResolvedExpr,
  call: Extract<ResolvedExpr, { kind: "call" }>,
  written: string,
  said: FormulaSaid,
): string {
  const param = paramAt(call.fn, call.args.indexOf(arg));
  const example =
    param?.type === "number"
      ? "a number, such as 2"
      : param?.type === "string"
        ? 'text in quotation marks, such as "a"'
        : "a value";
  return `The ${param?.name ?? "value"} of ${fnWords(call.fn, said)} must be the same for every row, and ${quoted(written)} changes from row to row: write ${example}.`;
}

/** A summary's formula with nothing that adds rows up. */
function noSummary(text: string, node: ResolvedExpr | undefined): string {
  const numeric = node !== undefined && familyOf(node.type) === "number";
  return numeric
    ? `A summary adds up many rows, and this formula has nothing that does: write it inside a function that does, such as sum(${text}), or use count().`
    : "A summary adds up many rows, and this formula has nothing that does: write it with a function that does, such as count() or max(…).";
}

/** A value of each row where a summary has one for many. */
function rowValue(written: string, node: ResolvedExpr): string {
  const numeric = familyOf(node.type) === "number";
  return `${quoted(written)} has a value for each row, and a summary has one for many: write it inside a function that adds rows up, such as ${numeric ? `sum(${written})` : `countDistinct(${written})`} or max(${written}).`;
}

function unknownFunction(name: string, said: FormulaSaid): string {
  const near = closestName(
    name,
    said.functions
      .list()
      .filter((def) => !said.operators.has(def.name))
      .map(formulaName),
  );
  return near
    ? `There is no function named ${name}: did you mean ${near}(…)?`
    : `There is no function named ${name}: type its first letters to see the functions there are.`;
}

/** The changes from one word to another, one letter at a time. */
function editDistance(a: string, b: string): number {
  let row = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const next = [i];
    for (let j = 1; j <= b.length; j++) {
      next[j] = Math.min(
        (row[j] ?? 0) + 1,
        (next[j - 1] ?? 0) + 1,
        (row[j - 1] ?? 0) + (a[i - 1] === b[j - 1] ? 0 : 1),
      );
    }
    row = next;
  }
  return row[b.length] ?? 0;
}

/** Options a function does not take, or values it does not accept. */
function optionWords(
  call: Extract<ResolvedExpr, { kind: "call" }>,
  written: string,
  said: FormulaSaid,
): string {
  const who = fnWords(call.fn, said);
  const schema = call.fn.options;
  const given = Object.keys(call.options);
  if (!schema) return `${who} takes no options: remove ${quoted(written)}.`;
  const shape = (schema as { shape?: Record<string, unknown> }).shape ?? {};
  const known = Object.keys(shape);
  const unknown = given.filter((key) => !known.includes(key));
  if (unknown.length > 0) {
    return `${who} has no option ${unknown.join(" or ")}: its options are ${known.join(", ")}.`;
  }
  const parsed = schema.safeParse(call.options);
  const issue = parsed.success ? undefined : parsed.error.issues[0];
  const key = String(issue?.path[0] ?? known[0] ?? "");
  const value = JSON.stringify(call.options[key]);
  const raw = issue as { code?: string; minimum?: unknown; maximum?: unknown; values?: unknown[] };
  const write =
    raw?.code === "too_big"
      ? `write a number up to ${String(raw.maximum)}`
      : raw?.code === "too_small"
        ? `write a number from ${String(raw.minimum)}`
        : Array.isArray(raw?.values)
          ? `write one of ${raw.values.map((each) => JSON.stringify(each)).join(", ")}`
          : `write the kind of value ${key} takes`;
  if (missingOption(key, call)) {
    // Written as the call with the option added before its closing parenthesis.
    const example = written.endsWith(")") ? `${written.slice(0, -1)}, ${key}: …)` : `${key}: …`;
    return `${who} needs its option ${key}: write ${example}.`;
  }
  return `${who}'s option ${key} cannot be ${value}: ${write}.`;
}

const missingOption = (key: string, call: Extract<ResolvedExpr, { kind: "call" }>) =>
  !Object.hasOwn(call.options, key);

/** A constant that is not what its form says: a date that is not one, say. */
function literalWords(node: Extract<ResolvedExpr, { kind: "literal" }>, written: string): string {
  const value = JSON.stringify(node.value);
  switch (node.as) {
    case "date":
      return `${value} is not a date: write a year, a month, and a day, such as date("2026-01-15").`;
    case "datetime":
      return `${value} is not a date and time: write one such as datetime("2026-01-15T09:30:00").`;
    case "number":
      return `${value} is not a number: write its digits as text, such as number("1.50").`;
    default:
      return `${quoted(written)} cannot be read: write a number, text in quotation marks, true, false, or null.`;
  }
}

/** The name among `names` closest in spelling to `word`, when one is close enough to be meant. */
export function closestName(word: string, names: readonly string[]): string | undefined {
  const wanted = word.toLowerCase();
  const most = Math.max(1, Math.floor(wanted.length / 4));
  let best: { name: string; distance: number } | undefined;
  for (const name of names) {
    const distance = editDistance(wanted, name.toLowerCase());
    if (distance <= most && distance < (best?.distance ?? Number.POSITIVE_INFINITY)) {
      best = { name, distance };
    }
  }
  return best?.name;
}
