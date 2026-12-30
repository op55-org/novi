import type {
  CardWiring,
  ClickedValue,
  FieldOrigin,
  Parameter,
  ParameterKind,
  ParameterTarget,
  ParameterType,
  ParameterValue,
  Question,
  RelationInfo,
  ResultColumn,
} from "@novi/core";
import {
  columnAcross,
  filterRank,
  filterTargets,
  humanize,
  outsideList,
  parameterFits,
  parameterTypeOf,
  rangeIsBuckets,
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

/** What a new filter asks at first. */
export type FilterStart = Pick<Parameter, "type" | "operator" | "values" | "multiple">;

/** A column or SQL variable a filter can be wired to on one card. */
export interface TargetChoice {
  target: ParameterTarget;
  /** "Product → Category", "Created at (step 2)", "{{status}}". */
  label: string;
  /** Its own name, as its table has it: "Category"; a variable's, as its author has it. */
  name: string;
  /** The table it is of, as people read it; undefined where not known, as for a SQL variable. */
  table?: string | undefined;
  /** The data source it is of, as people read it; undefined for one the person is not shown. */
  source?: string | undefined;
  /** The field the column's values come from, when it comes from one. */
  field?: FieldOrigin | undefined;
  /** The data source of the card's question: a field that names none is of it. */
  datasourceId: string;
  /** Its place among the columns a filter can be made on (`filterRank`). */
  rank: number;
  /** What a new filter on it may ask, best first. */
  starts: readonly FilterStart[];
  /** Whether a filter that asks this can be wired to it. */
  fits: (parameter: ParameterKind) => boolean;
}

export { targetKey } from "@novi/core";

/** Whether two targets are the same. */
export function sameTarget(a: ParameterTarget, b: ParameterTarget): boolean {
  return sameExpr(a, b);
}

/**
 * What a filter of a type may ask at first, best first: text chosen from its
 * columns' values, several of them, or one where every card takes only one.
 */
function startsOf(type: ParameterType): FilterStart[] {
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
 * Everything a card's question can be filtered by: the columns
 * `filterTargets` offers for a structured question (by step), or the
 * variables of one written in SQL that a filter can fill. A field filter
 * names its field, so a filter on that field wires to it as it does to the
 * field's column on a built question; it compares by itself, so a filter
 * may start with its comparison. `source` is what the question's data
 * source is called, where the person may know it.
 */
export function cardTargets(
  question: Pick<Question, "query">,
  metadata: QuestionMetadata | undefined,
  source?: string,
): TargetChoice[] {
  const query = question.query;
  const { datasourceId } = query;
  if (query.type === "native") {
    return query.tags.flatMap((tag): TargetChoice[] => {
      const field = tag.kind === "field-filter" ? tag.field : undefined;
      const fits = (parameter: ParameterKind) => tagMismatch(parameter, tag) === null;
      const [best] = startsOf(tag.type);
      const own: FilterStart = {
        ...best,
        type: tag.type,
        operator: field ? tag.operator : undefined,
        multiple: tag.multiple,
      };
      const starts = [...startsOf(tag.type), own].filter(fits);
      if (starts.length === 0) return [];
      return [
        {
          target: { type: "tag", name: tag.name },
          label: tag.displayName ?? `{{${tag.name}}}`,
          name: field ? humanize(field.column) : (tag.displayName ?? tag.name),
          ...(field
            ? { field: { schema: field.schema, table: field.table, column: field.column } }
            : {}),
          source,
          datasourceId,
          rank: 1,
          starts,
          fits,
        },
      ];
    });
  }
  if (!metadata) return [];
  const steps = query.stages.length;
  const { provider, functions } = metadata;
  // What each table calls its columns: a step's own name for one ("Created at: Month") says more.
  const named = new Map<RelationInfo, ReadonlyMap<string, string>>();
  const nameIn = (relation: RelationInfo, column: string) => {
    const names =
      named.get(relation) ?? new Map(relation.columns.map((each) => [each.name, each.displayName]));
    named.set(relation, names);
    return names.get(column);
  };
  return filterTargets(query, provider, undefined, { functions }).flatMap((entry) => {
    const type = parameterTypeOf(entry.baseType);
    if (type === undefined) return [];
    const { field } = entry;
    const other = field?.datasourceId ? provider.source?.(field.datasourceId) : undefined;
    const relation = field && (field.datasourceId ? other : provider)?.table(field);
    return [
      {
        target: { type: "column", stage: entry.stage, column: entry.column },
        label:
          steps > 1 && entry.stage > 0
            ? t("{column} (step {step})", { column: entry.label, step: entry.stage + 1 })
            : entry.label,
        name: (relation && nameIn(relation, field.column)) ?? entry.displayName,
        table: relation?.displayName,
        source: field?.datasourceId ? other?.name : source,
        field,
        datasourceId,
        rank: filterRank(entry),
        starts: startsOf(type),
        fits: (parameter: ParameterKind) => parameterFits(parameter.type, entry.baseType),
      },
    ];
  });
}

/** What of a card's question a filter that asks this can be wired to (`cardTargets`). */
export function targetsFor(
  question: Pick<Question, "query">,
  metadata: QuestionMetadata | undefined,
  parameter: ParameterKind,
): TargetChoice[] {
  return cardTargets(question, metadata).filter((choice) => choice.fits(parameter));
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

/**
 * What a target reads, as text equal on every card that reads the same: a
 * column of a table by any path (`columnAcross`), or a SQL variable by its
 * name. Undefined for a column that is of its question alone (a
 * calculation, a summary).
 */
export function readsOf(choice: TargetChoice): string | undefined {
  if (choice.field) return columnAcross(choice.field, choice.datasourceId);
  return choice.target.type === "tag" ? `{{${choice.target.name}}}` : undefined;
}

/**
 * The target a card wires a filter to, of those that read one thing
 * (`readsOf`), which may be reached on the card more than one way: its own
 * column, or the one reached through the fewest foreign keys. Two ways
 * equally near (a shipping and a billing address) are left for the person
 * to choose, so a filter never quietly filters the wrong one.
 */
export function nearestOf(matching: readonly TargetChoice[]): TargetChoice | undefined {
  const steps = (choice: TargetChoice) => choice.field?.via?.length ?? 0;
  const fewest = Math.min(...matching.map(steps));
  const nearest = matching.filter((choice) => steps(choice) === fewest);
  const [first] = nearest;
  if (!first) return undefined;
  const one =
    nearest.length === 1 || nearest.every((choice) => sameField(choice.field, first.field));
  return one ? first : undefined;
}

/** The target a card wires a filter to for what `reads` names (`readsOf`, `nearestOf`). */
export function targetFor(
  targets: readonly TargetChoice[],
  reads: string,
): TargetChoice | undefined {
  return nearestOf(targets.filter((choice) => readsOf(choice) === reads));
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
    const read = wired.flatMap(({ entry, wiring }): string[] => {
      const wire = wiring.find((each) => each.parameterId === parameter.id);
      if (!wire) return [];
      const choice = targetsFor(entry.question, entry.metadata, parameter).find((each) =>
        sameTarget(each.target, wire.target),
      );
      const reads = choice && readsOf(choice);
      return reads === undefined ? [] : [reads];
    });
    const offered = targetsFor(added.question, added.metadata, parameter);
    const mine = read
      .map((reads) => targetFor(offered, reads))
      .find((choice) => choice !== undefined);
    if (mine) wires.push({ parameterId: parameter.id, target: mine.target });
  }
  return wires;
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
