import { asItLooks } from "@novi/core";
import { choiceLabels, columnLabel, exprText } from "./display.ts";
import type { ResolvedExpr, ResolvedQuery, ResolvedStage } from "./resolved.ts";

/**
 * What the outputs of a query calculate, followed through custom columns, earlier steps and
 * saved questions: in words, and as a text two calculations are compared by.
 */

/** A saved question a query reads, resolved. */
export type Question = (id: string) => ResolvedQuery | null | undefined;

/** An expression, with the stage and the query it stands in. */
export interface Place {
  query: ResolvedQuery;
  stage: ResolvedStage;
  expr: ResolvedExpr;
}

/** Where a column read from a step before or a saved question is defined. */
export function defined({ query, stage, expr }: Place, question?: Question): Place | undefined {
  if (expr.kind !== "column" || expr.column.read.type === "table") return;
  const { from, read } = expr.column;
  const relation =
    from.kind === "join" ? stage.joins.find((j) => j.alias === from.alias)?.source : stage.input;
  const source = relation?.type === "question" ? question?.(relation.questionId) : query;
  const before =
    relation?.type === "stage" ? source?.stages[relation.index] : source?.stages.at(-1);
  const output = before?.outputs[read.index];
  if (!source || !before || !output) return;
  return { query: source, stage: before, expr: output.expr };
}

/** What an output calculates. */
export interface Calculation {
  /** Its words, which name the custom columns and earlier results in it: "Sum of Adjusted". */
  words: string;
  /** The same, with what each of those stands for where it comes first: "Sum of Adjusted (Units + 1)". */
  spelled: () => string;
  /**
   * Everything it computes and the fields it reads, whatever its parts are called: the same text
   * for two calculations only where they compute the same. The rows that go into it (filters,
   * groupings, how a join matches) are not part of it. For comparing, never for showing.
   */
  definition: () => string;
}

/** What an output calculates. Nothing for a field given as it is, whatever name it is given under. */
export function calculation(place: Place, question?: Question): Calculation | undefined {
  const { expr } = place;
  if (expr.kind === "custom") return calculation({ ...place, expr: expr.definition }, question);
  const at = defined(place, question);
  if (at) return calculation(at, question);
  if (expr.kind === "column") return undefined;
  return {
    words: exprText(expr),
    spelled: () => spelledOut(place, question),
    definition: () => definition(place, question),
  };
}

function spelledOut(place: Place, question?: Question): string {
  // Each definition is said once, so the words grow with the question and not with its reuse.
  const told = new Set<ResolvedExpr>();
  const text = (at: Place): string =>
    exprText(at.expr, { quote: true, part: (expr) => part({ ...at, expr }) });
  const part = (at: Place): string | undefined => {
    const { expr } = at;
    if (expr.kind !== "custom" && expr.kind !== "column") return undefined;
    const behind =
      expr.kind === "custom" ? { ...at, expr: expr.definition } : defined(at, question);
    if (!behind) return undefined;
    const name = exprText(expr);
    if (told.has(behind.expr)) return name;
    told.add(behind.expr);
    const meaning = text(behind);
    const usual = exprText(behind.expr);
    const heading =
      expr.kind === "column" ? columnLabel({ ...expr.column, prefix: undefined }) : name;
    if (asItLooks(heading) !== asItLooks(usual)) return `${name} (${meaning})`;
    // A heading made from the calculation says it already, but for what the names in it stand for.
    if (meaning === usual) return name;
    return expr.kind === "column" && expr.column.prefix
      ? `${expr.column.prefix} → ${meaning}`
      : meaning;
  };
  return text(place);
}

function definition(place: Place, question?: Question): string {
  // Each different part is written once, under its number, however often it is used.
  const parts = new Map<string, number>();
  const known = new Map<ResolvedExpr, number>();
  const number = (...part: unknown[]): number => {
    const key = JSON.stringify(part);
    const found = parts.get(key) ?? parts.size;
    parts.set(key, found);
    return found;
  };
  const visit = (at: Place): number => {
    const found = known.get(at.expr) ?? read(at);
    known.set(at.expr, found);
    return found;
  };
  const read = (at: Place): number => {
    const { query, stage, expr } = at;
    switch (expr.kind) {
      case "custom":
        return visit({ ...at, expr: expr.definition });
      case "output": {
        const output = stage.outputs[expr.index];
        return output ? visit({ ...at, expr: output.expr }) : number("output", expr.name);
      }
      case "column": {
        const before = defined(at, question);
        if (before) return visit(before);
        const { from, name, field, prefix } = expr.column;
        if (expr.column.read.type === "table" && field) {
          const { schema, table, column, datasourceId = query.query.datasourceId } = field;
          return number("field", datasourceId, schema, table, column, prefix);
        }
        const relation =
          from.kind === "join"
            ? stage.joins.find((j) => j.alias === from.alias)?.source
            : stage.input;
        return number(
          "column",
          relation?.type === "question" ? relation.questionId : null,
          name,
          prefix,
        );
      }
      case "call":
        return number(
          "call",
          expr.fn.name,
          expr.args.map((arg) => visit({ ...at, expr: arg })),
          Object.entries(expr.options).sort(([a], [b]) => (a < b ? -1 : 1)),
        );
      case "literal":
        return number("literal", expr.value, expr.as);
      case "attribute":
        return number("attribute", expr.name);
      case "invalid":
        return number("invalid", expr.expr);
    }
  };
  visit(place);
  return [...parts.keys()].join("\n");
}

/** How many characters two texts begin with in common. */
function shared(one: string, other = ""): number {
  let at = 0;
  while (at < one.length && one[at] === other[at]) at++;
  return at;
}

/** Characters `from` to `to`, never half of a pair. */
const piece = (text: string, from: number, to: number) =>
  text.slice(from, to).replace(/^[\uDC00-\uDFFF]|[\uD800-\uDBFF]$/g, "");

/**
 * Each of `texts` in about `limit` characters at most: its start, or, where another goes on the
 * same past the limit, a shorter start and the part where the two differ.
 */
function shortened(texts: readonly string[], limit: number): string[] {
  // In this order the text that shares the longest start with one stands beside it.
  const sorted = [...new Set(texts)].sort((a, b) => (a < b ? -1 : 1));
  const short = new Map<string, string>();
  for (const [i, text] of sorted.entries()) {
    if (text.length <= limit) continue;
    const same = Math.max(shared(text, sorted[i - 1]), shared(text, sorted[i + 1]));
    const half = Math.floor(limit / 2);
    const from = same - Math.floor(half / 4);
    const to = from + half;
    short.set(
      text,
      same < limit
        ? `${piece(text, 0, limit)}…`
        : `${piece(text, 0, half)}…${piece(text, from, to)}${to < text.length ? "…" : ""}`,
    );
  }
  return texts.map((text) => short.get(text) ?? text);
}

/**
 * Words for each of `calculations`, for a list that holds them all, in about `limit` characters
 * at most. Two that compute different things never look the same: they are spelled out where
 * their usual words are, and numbered where that shows no difference either.
 */
export function calculationWords(
  calculations: readonly Calculation[],
  limit: number,
): ReadonlyMap<Calculation, string> {
  const definitions = calculations.map((each) => each.definition());
  /** The words of the different definitions that look like the words of each. */
  const alike = (words: readonly string[]) => {
    const groups = new Map<string, Map<string, string>>();
    for (const [i, text] of words.entries()) {
      const look = asItLooks(text);
      const group = groups.get(look) ?? new Map<string, string>();
      group.set(definitions[i] ?? "", text);
      groups.set(look, group);
    }
    return words.map((text) => groups.get(asItLooks(text)) ?? new Map<string, string>());
  };
  const usual = alike(calculations.map((each) => each.words));
  const words = shortened(
    calculations.map((each, i) => ((usual[i]?.size ?? 0) > 1 ? each.spelled() : each.words)),
    limit,
  );
  const still = alike(words);
  return new Map(
    calculations.map((each, i) => {
      const group = [...(still[i] ?? [])].map(([name, displayName]) => ({ name, displayName }));
      return [each, choiceLabels(group).get(definitions[i] ?? "") ?? words[i] ?? ""];
    }),
  );
}
