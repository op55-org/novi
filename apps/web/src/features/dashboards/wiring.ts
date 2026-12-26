import type {
  CardWiring,
  ClickedValue,
  FieldOrigin,
  Parameter,
  ParameterKind,
  ParameterTarget,
  ParameterValue,
  Question,
  ResultColumn,
} from "@novi/core";
import {
  filterTargets,
  outsideList,
  rangeIsBuckets,
  sameColumnAcross,
  sameExpr,
  sameField,
  tagMismatch,
} from "@novi/query";
import { t } from "../../i18n/index.ts";
import type { QuestionMetadata } from "../questions/metadata.ts";
import type { DashboardDraft } from "./document.ts";
import { numberValue } from "./filters.ts";
import type { CardQuestion } from "./questions.ts";

/**
 * What a filter can be wired to on each card, read from the query library
 * (`filterTargets`, `parameterFits`), and what a click on a card means for
 * the filters wired to it. Nothing here decides what fits: the library does.
 */

/** A column or SQL variable a filter can be wired to on one card. */
export interface TargetChoice {
  target: ParameterTarget;
  /** "Product → Category", "Created at (step 2)", "{{status}}". */
  label: string;
  /** The field the column's values come from, when it comes from one. */
  field?: FieldOrigin | undefined;
  /** The data source of the card's question: a field that names none is of it. */
  datasourceId: string;
  /** How a new filter prefers it: a category first, an identifier last. */
  rank: number;
}

/**
 * What a filter is wired to on another card, to find on this one: a field
 * of a data source (`sameColumnAcross`), or a SQL variable by name.
 */
export type WiredLike = { field: FieldOrigin; datasourceId: string } | { tag: string };

export { targetKey } from "@novi/core";

/** Whether two targets are the same. */
export function sameTarget(a: ParameterTarget, b: ParameterTarget): boolean {
  return sameExpr(a, b);
}

/**
 * The targets a filter can be wired to on a card's question: the
 * columns `filterTargets` offers for a structured question (by step), or
 * the SQL variables it fits (`tagMismatch`) for one written in SQL. A field filter
 * names its field, so a filter on that field wires to it as it does to
 * the field's column on a built question.
 */
export function targetsFor(
  question: Pick<Question, "query">,
  metadata: QuestionMetadata | undefined,
  parameter: ParameterKind,
): TargetChoice[] {
  const query = question.query;
  if (query.type === "native") {
    return query.tags
      .filter((tag) => tagMismatch(parameter, tag) === null)
      .map((tag): TargetChoice => {
        const field = tag.kind === "field-filter" ? tag.field : undefined;
        return {
          target: { type: "tag", name: tag.name },
          label: tag.displayName ?? `{{${tag.name}}}`,
          ...(field
            ? { field: { schema: field.schema, table: field.table, column: field.column } }
            : {}),
          datasourceId: query.datasourceId,
          rank: 1,
        };
      });
  }
  if (!metadata) return [];
  const steps = query.stages.length;
  const { provider, functions } = metadata;
  return filterTargets(query, provider, parameter.type, { functions }).map((entry) => ({
    target: { type: "column", stage: entry.stage, column: entry.column },
    label:
      steps > 1 && entry.stage > 0
        ? t("{column} (step {step})", { column: entry.label, step: entry.stage + 1 })
        : entry.label,
    field: entry.field,
    datasourceId: query.datasourceId,
    rank:
      entry.semanticType === "category"
        ? 0
        : entry.semanticType === "key" || entry.semanticType === "foreign-key"
          ? 2
          : 1,
  }));
}

/**
 * Whether a wire still leads to something its filter fits on a question
 * changed since. Yes where a built question's metadata is not read: nothing
 * can be told of it here, and the save judges every wire.
 */
export function stillFits(
  question: Pick<Question, "query">,
  metadata: QuestionMetadata | undefined,
  parameter: Parameter,
  target: ParameterTarget,
): boolean {
  if (question.query.type === "structured" && !metadata) return true;
  return targetsFor(question, metadata, parameter).some((choice) =>
    sameTarget(choice.target, target),
  );
}

/**
 * The filters of a dashboard, in the bar's order, that stop filtering a
 * question of its own on some card once it is changed to what `question`
 * asks: what they are wired to there is gone, or is of another type.
 */
export function filtersLost(
  { cards, parameters }: Pick<DashboardDraft, "cards" | "parameters">,
  question: Pick<Question, "id" | "query">,
  metadata: QuestionMetadata | undefined,
): Parameter[] {
  const wires = cards.flatMap((card) =>
    card.kind === "question" && card.questionId === question.id ? card.wiring : [],
  );
  return parameters.filter((parameter) =>
    wires.some(
      (wire) =>
        wire.parameterId === parameter.id && !stillFits(question, metadata, parameter, wire.target),
    ),
  );
}

/** A card's question and what it offers, for wiring a new filter. */
export interface CardTargets {
  cardId: string;
  targets: readonly TargetChoice[];
}

/** The filter "Add a filter" makes: its name, and the target it is wired to on each card. */
export interface AutoWiring {
  name: string;
  wiring: Map<string, ParameterTarget>;
}

/**
 * Whether a target, of one card, offers the column another card's field
 * reads, of the same table of the same data source by any path; or the SQL
 * variable `tag`.
 */
function offers(choice: TargetChoice, like: WiredLike): boolean {
  if ("field" in like) {
    return sameColumnAcross(choice.field, choice.datasourceId, like.field, like.datasourceId);
  }
  return choice.target.type === "tag" && choice.target.name === like.tag;
}

/** What a target is to find on other cards: its field, or its SQL variable; null for neither. */
function likeOf(choice: TargetChoice): WiredLike | null {
  if (choice.field) return { field: choice.field, datasourceId: choice.datasourceId };
  return choice.target.type === "tag" ? { tag: choice.target.name } : null;
}

/**
 * The target a card wires a filter to, for a column of a table that may
 * be reached on the card more than one way: its own column, or the one
 * reached through the fewest foreign keys. Two ways equally near (a
 * shipping and a billing address) are left for the person to choose, so
 * a filter never quietly filters the wrong one. A SQL variable is matched
 * by name.
 */
export function targetFor(
  targets: readonly TargetChoice[],
  like: WiredLike,
): TargetChoice | undefined {
  const matching = targets.filter((choice) => offers(choice, like));
  const steps = (choice: TargetChoice) => choice.field?.via?.length ?? 0;
  const fewest = Math.min(...matching.map(steps));
  const nearest = matching.filter((choice) => steps(choice) === fewest);
  const [first] = nearest;
  if (!first) return undefined;
  const one =
    nearest.length === 1 || nearest.every((choice) => sameField(choice.field, first.field));
  return one ? first : undefined;
}

/**
 * Wires a new filter at once: to the field the most cards have as a column
 * of their own (then the most that reach it through a foreign key; among
 * those, a category first and an identifier last; one another filter
 * already filters, after the rest), on every card that offers it, the same
 * field or a field one foreign key away (`targetFor`). A SQL question's
 * variables are matched by name. A field is of one data source: a table
 * another data source has of the same name is another table, and one a
 * card joins from another data source is that data source's
 * (`sameColumnAcross`). The filter is named after that field's column.
 * Cards in reading order break ties.
 */
export function autoWire(
  cards: readonly CardTargets[],
  fallbackName: string,
  /** Targets other filters are wired to already, by card: their fields come last. */
  taken: ReadonlyMap<string, readonly ParameterTarget[]> = new Map(),
): AutoWiring {
  interface Group {
    like: WiredLike;
    own: number;
    count: number;
    rank: number;
    label: string;
    order: number;
  }
  const used: TargetChoice[] = [];
  for (const card of cards) {
    for (const target of taken.get(card.cardId) ?? []) {
      const choice = card.targets.find((each) => sameTarget(each.target, target));
      if (choice) used.push(choice);
    }
  }
  const isUsed = (group: Group) => used.some((choice) => offers(choice, group.like));
  const groups: Group[] = [];
  for (const card of cards) {
    for (const choice of card.targets) {
      const like = likeOf(choice);
      if (like === null || groups.some((group) => offers(choice, group.like))) continue;
      groups.push({
        like,
        own: 0,
        count: 0,
        rank: choice.rank,
        label: choice.label,
        order: groups.length,
      });
    }
  }
  for (const group of groups) {
    for (const card of cards) {
      const chosen = targetFor(card.targets, group.like);
      if (!chosen) continue;
      group.count += 1;
      // A card's own column counts first: a field one foreign key away is a second choice.
      if ((chosen.field?.via?.length ?? 0) === 0) group.own += 1;
    }
  }
  const best = groups
    .filter((group) => group.count > 0)
    .sort(
      (a, b) =>
        Number(isUsed(a)) - Number(isUsed(b)) ||
        b.own - a.own ||
        b.count - a.count ||
        a.rank - b.rank ||
        a.order - b.order,
    )[0];
  const wiring = new Map<string, ParameterTarget>();
  if (!best) return { name: fallbackName, wiring };
  for (const card of cards) {
    const chosen = targetFor(card.targets, best.like);
    if (chosen) wiring.set(card.cardId, chosen.target);
  }
  return { name: columnName(best.label), wiring };
}

/** What a filter added from the menu asks at first. */
export type FilterStart = Pick<Parameter, "type" | "values" | "multiple">;

/**
 * What a new filter of a type may start as, best first: text chosen from its
 * columns' values, several of them, or one where every card takes only one.
 */
function startsOf(type: Parameter["type"]): [FilterStart, ...FilterStart[]] {
  const values = { source: "targets" as const };
  if (type === "text") {
    return [
      { type, values, multiple: true },
      { type, values },
    ];
  }
  return [type === "number" ? { type, values } : { type }];
}

/**
 * A new filter of a type and its wires (`autoWire`). What it asks is settled
 * before its targets are looked for, so each card is wired to one that takes
 * it, and the save does too: the best start that fits any card, or the best
 * of all where none does. `offered` gives what each card offers a start.
 */
export function startFilter(
  type: Parameter["type"],
  offered: (start: FilterStart) => readonly CardTargets[],
  fallbackName: string,
  taken?: ReadonlyMap<string, readonly ParameterTarget[]>,
): AutoWiring & { start: FilterStart } {
  const [best, ...others] = startsOf(type);
  const wired = (start: FilterStart) => ({
    start,
    ...autoWire(offered(start), fallbackName, taken),
  });
  const first = wired(best);
  if (first.wiring.size > 0) return first;
  return others.map(wired).find(({ wiring }) => wiring.size > 0) ?? first;
}

/**
 * The wires a question gets as it is placed on a dashboard (added, or
 * replacing a card's question): to each filter wired on another card, or
 * on the card it replaces, to a field this question offers too
 * (`targetFor`), or to a SQL variable of the same name.
 */
export function wiringForQuestion(
  added: CardQuestion,
  parameters: readonly Parameter[],
  wired: readonly { entry: CardQuestion; wiring: readonly CardWiring[] }[],
): CardWiring[] {
  const wires: CardWiring[] = [];
  for (const parameter of parameters) {
    const likes = wired.flatMap(({ entry, wiring }): WiredLike[] => {
      const wire = wiring.find((each) => each.parameterId === parameter.id);
      if (!wire) return [];
      const choice = targetsFor(entry.question, entry.metadata, parameter).find((each) =>
        sameTarget(each.target, wire.target),
      );
      const like = choice ? likeOf(choice) : null;
      return like ? [like] : [];
    });
    const offered = targetsFor(added.question, added.metadata, parameter);
    const mine = likes
      .map((like) => targetFor(offered, like))
      .find((choice) => choice !== undefined);
    if (mine) wires.push({ parameterId: parameter.id, target: mine.target });
  }
  return wires;
}

/** A target's label without the path to it: "Product → Category" is "Category". */
export function columnName(label: string): string {
  const last = label.split("→").pop()?.trim() ?? label;
  return last.replace(/^\{\{(.+)\}\}$/, "$1") || label;
}

/** What a click on a card sets: a filter, and its value. */
export interface ClickFilter {
  parameter: Parameter;
  value: ParameterValue;
  /** "Category is Toys", "Created at: 1 Mar 2026 – 1 Apr 2026". */
  label: string;
}

/**
 * The filters a click sets: for each value clicked, the filters wired on
 * this card to a column of the same field, whose type takes the value. A
 * time bucket or a brushed range sets a date range filter, where a range of
 * times can say its rows (`rangeIsBuckets`); a value sets a text, number, or
 * yes-or-no filter. A filter with a fixed list is set only to what its list
 * holds. `timeZone` is the one the answer's times were cut in.
 */
export function clickFilters(
  clicked: readonly ClickedValue[],
  columns: readonly ResultColumn[],
  wired: readonly { parameter: Parameter; field: FieldOrigin | undefined }[],
  format: (value: string | number | boolean, column: ResultColumn) => string,
  formatRange: (from: string, to: string) => string,
  timeZone: string,
): ClickFilter[] {
  const found: ClickFilter[] = [];
  for (const entry of clicked) {
    const column = columns.find((candidate) => candidate.name === entry.column);
    if (!column?.field) continue;
    for (const { parameter, field } of wired) {
      if (!sameField(field, column.field)) continue;
      if (found.some((existing) => existing.parameter.id === parameter.id)) continue;
      if ("from" in entry) {
        if (parameter.type !== "date-range") continue;
        const from = instant(entry.from);
        const to = instant(entry.to);
        if (from === null || to === null) continue;
        const { unit } = column;
        if (unit && !rangeIsBuckets(Date.parse(from), Date.parse(to), unit, timeZone)) continue;
        const range: ParameterValue = { type: "absolute", from, to };
        if (outsideList(parameter, range)) continue;
        found.push({
          parameter,
          value: range,
          label: t("{filter}: {range}", { filter: parameter.name, range: formatRange(from, to) }),
        });
        continue;
      }
      // A number of several groups is no value of its column.
      if (!("value" in entry) || entry.value === null) continue;
      const { value } = entry;
      // A number clicked keeps the digits the result holds: text for one a double would change.
      const number = parameter.type === "number" ? numberValue(value) : undefined;
      const fits =
        (parameter.type === "text" && typeof value === "string") ||
        (parameter.type === "number" && number !== undefined) ||
        (parameter.type === "boolean" && typeof value === "boolean");
      const operator = parameter.operator ?? "equals";
      if (!fits || operator !== "equals") continue;
      const typed = number ?? value;
      if (outsideList(parameter, typed)) continue;
      found.push({
        parameter,
        value: parameter.multiple && typeof typed !== "boolean" ? [typed] : typed,
        label: t("{filter} is {value}", { filter: parameter.name, value: format(value, column) }),
      });
    }
  }
  return found;
}

/** An instant as the API writes it, from a click's epoch milliseconds or text. */
function instant(value: string | number): string | null {
  if (typeof value === "string") return value;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}
