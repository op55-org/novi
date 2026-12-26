import { asItLooks } from "@novi/core";
import { choiceLabels, columnLabel, exprText } from "./display.ts";
import type {
  ResolvedExpr,
  ResolvedJoin,
  ResolvedQuery,
  ResolvedRelation,
  ResolvedStage,
} from "./resolved.ts";
import { sentenceOf, sentenceText } from "./sentence.ts";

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
  /** Its usual words, which name the custom columns and earlier results in it: "Sum of Adjusted". */
  words: string;
  /**
   * What to say where those are another calculation's too, each saying more than the one before:
   * what each name stands for where it first comes, "Sum of Adjusted (Units + 1)"; the rows it
   * is calculated from, "Sum of Units from Boxes by City where City is York"; and how every
   * filter, grouping and join of those rows is defined.
   */
  fuller: readonly (() => string)[];
  /**
   * Everything it computes, the fields it reads and the rows its totals are over, whatever its
   * parts are called: the same text for two calculations only where they compute the same. For
   * comparing, never for showing.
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
  const spelled = () => spelledOut(place, question);
  const sentence = () => sentenceFor(place, spelled());
  return {
    words: exprText(expr),
    fuller: [
      spelled,
      sentence,
      () => [sentence(), ...conditions(place.query, place.stage.index, question)].join(" · "),
    ],
    definition: () => definition(place, question),
  };
}

/** The sentence of the question up to the step of a calculation, asking for it alone. */
function sentenceFor({ query, stage, expr }: Place, words: string): string {
  const only: ResolvedStage = {
    ...stage,
    // The calculation is spelled out, with the custom columns in it.
    custom: [],
    aggregations: [{ name: words, displayName: words, expr, path: "" }],
    grouped: true,
    orderBy: [],
    limit: undefined,
  };
  return sentenceText(
    sentenceOf({ ...query, stages: [...query.stages.slice(0, stage.index), only] }),
  );
}

const DAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];

/** The clock a question reads its days and weeks on, where it sets its own. */
const clock = ({ query: { options } }: ResolvedQuery): string[] => [
  ...(options?.timeZone === undefined ? [] : [`days in ${options.timeZone}`]),
  ...(options?.weekStart === undefined ? [] : [`weeks from ${DAYS[options.weekStart]}`]),
];

/** How the joins, filters and groupings of a query's steps up to `last` are defined, on which
 * clock, and those of the saved questions it reads. */
function conditions(query: ResolvedQuery, last: number, question?: Question): string[] {
  const seen = new Set<ResolvedQuery>();
  const collect = (from: ResolvedQuery, until: number): string[] => {
    if (seen.has(from)) return [];
    seen.add(from);
    const steps = from.stages.slice(0, until + 1).flatMap((stage) => [
      ...[stage.input, ...stage.joins.map((join) => join.source)].flatMap((relation) => {
        const nested = relation.type === "question" ? question?.(relation.questionId) : undefined;
        return nested ? collect(nested, nested.stages.length) : [];
      }),
      ...[
        ...stage.joins.map((join) => join.on),
        ...stage.filters,
        ...stage.breakouts.map((breakout) => breakout.expr),
      ].map((expr) => spelledOut({ query: from, stage, expr }, question)),
    ]);
    return [...steps, ...clock(from)];
  };
  return collect(query, last);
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
  const steps = new Map<ResolvedStage, number>();
  /** The rows a step calculates over: what it reads, joins and keeps, in the groups it makes. */
  const rows = (query: ResolvedQuery, stage: ResolvedStage): number => {
    const found = steps.get(stage);
    if (found !== undefined) return found;
    const input = source(query, stage.input);
    const each = (exprs: readonly ResolvedExpr[]) =>
      exprs.map((expr) => visit({ query, stage, expr }));
    const made =
      stage.joins.length + stage.filters.length + stage.breakouts.length === 0
        ? input
        : number(
            "rows",
            input,
            stage.joins.map((join) => joined(query, stage, join)),
            each(stage.filters),
            each(stage.breakouts.map((breakout) => breakout.expr)),
            clock(query),
          );
    steps.set(stage, made);
    return made;
  };
  /** The rows a step gives the next. */
  const given = (query: ResolvedQuery, stage: ResolvedStage): number => {
    const from = rows(query, stage);
    if (!stage.grouped && stage.limit === undefined) return from;
    // An order changes which rows there are only under a limit.
    const order =
      stage.limit === undefined
        ? []
        : stage.orderBy.map(({ expr, direction }) => [visit({ query, stage, expr }), direction]);
    return number("given", from, stage.grouped, stage.limit, order);
  };
  const source = (query: ResolvedQuery, relation: ResolvedRelation): number => {
    const stage = relation.type === "stage" ? query.stages[relation.index] : undefined;
    if (stage) return given(query, stage);
    if (relation.type === "table") {
      const { schema, table } = relation.table;
      return number("table", relation.datasource?.id ?? query.query.datasourceId, schema, table);
    }
    if (relation.type !== "question") return number(relation.type);
    const nested = question?.(relation.questionId);
    const last = nested?.stages.at(-1);
    return nested && last ? given(nested, last) : number("question", relation.questionId);
  };
  const joins = new Map<ResolvedJoin, number>();
  const joined = (query: ResolvedQuery, stage: ResolvedStage, join: ResolvedJoin): number => {
    const found = joins.get(join);
    if (found !== undefined) return found;
    // The columns of the join in its own condition say no more of it than its place.
    joins.set(join, number("this join", stage.joins.indexOf(join)));
    const made = number(
      "join",
      join.strategy,
      source(query, join.source),
      visit({ query, stage, expr: join.on }),
    );
    joins.set(join, made);
    return made;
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
        const { from, name, field } = expr.column;
        const join =
          from.kind === "join" ? stage.joins.find((j) => j.alias === from.alias) : undefined;
        const road =
          from.kind === "via" ? from.path : join ? joined(query, stage, join) : undefined;
        const before = defined(at, question);
        if (before) return join ? number("through", road, visit(before)) : visit(before);
        if (expr.column.read.type === "table" && field) {
          const { schema, table, column, datasourceId = query.query.datasourceId } = field;
          return number("field", datasourceId, schema, table, column, road);
        }
        const relation = join?.source ?? stage.input;
        return number(
          "column",
          relation.type === "question" ? relation.questionId : null,
          name,
          road,
        );
      }
      case "call":
        return number(
          "call",
          expr.fn.name,
          expr.args.map((arg) => visit({ ...at, expr: arg })),
          Object.entries(expr.options).sort(([a], [b]) => (a < b ? -1 : 1)),
          expr.fn.kind === "aggregate" ? rows(query, stage) : undefined,
          expr.fn.category === "time" || expr.fn.category === "cast" ? clock(query) : undefined,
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
 * at most. Two that compute different things never look the same: each says more where its words
 * are another's (`Calculation.fuller`), and is numbered where nothing it says shows a difference.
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
  let told = calculations.map((each) => each.words);
  for (const level of [0, 1, 2]) {
    const same = alike(told);
    told = calculations.map((each, i) => {
      const more = (same[i]?.size ?? 0) > 1 ? each.fuller[level] : undefined;
      return more?.() ?? told[i] ?? "";
    });
  }
  const words = shortened(told, limit);
  const still = alike(words);
  return new Map(
    calculations.map((each, i) => {
      const group = [...(still[i] ?? [])].map(([name, displayName]) => ({ name, displayName }));
      return [each, choiceLabels(group).get(definitions[i] ?? "") ?? words[i] ?? ""];
    }),
  );
}
