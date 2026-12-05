import type {
  ClickedValue,
  FieldOrigin,
  Parameter,
  ParameterTarget,
  ParameterType,
  ParameterValue,
  Question,
  ResultColumn,
} from "@novi/core";
import { filterTargets, sameExpr } from "@novi/query";
import { t } from "../../i18n/index.ts";
import type { QuestionMetadata } from "../questions/metadata.ts";
import { numberValue } from "./filters.ts";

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
  /** How a new filter prefers it: a category first, an identifier last. */
  rank: number;
}

/** A target as one key, for comparing and for a select's values. */
export function targetKey(target: ParameterTarget): string {
  return target.type === "tag"
    ? `tag:${target.name}`
    : `column:${target.stage}:${JSON.stringify(target.column)}`;
}

/** Whether two targets are the same. */
export function sameTarget(a: ParameterTarget, b: ParameterTarget): boolean {
  return sameExpr(a, b);
}

/** Whether two columns read the same field of the same table, through foreign keys or not. */
export function sameField(a: FieldOrigin | undefined, b: FieldOrigin | undefined): boolean {
  return (
    a !== undefined &&
    b !== undefined &&
    a.schema === b.schema &&
    a.table === b.table &&
    a.column === b.column
  );
}

const fieldKey = (field: FieldOrigin) =>
  `${field.schema ?? ""}\u0000${field.table}\u0000${field.column}`;

/**
 * The targets a filter of `type` can be wired to on a card's question: the
 * columns `filterTargets` offers for a structured question (by step), or
 * the SQL variables of that type for one written in SQL.
 */
export function targetsFor(
  question: Question,
  metadata: QuestionMetadata | undefined,
  type: ParameterType,
): TargetChoice[] {
  const query = question.query;
  if (query.type === "native") {
    return query.tags
      .filter((tag) => tag.type === type)
      .map((tag) => ({
        target: { type: "tag", name: tag.name },
        label: tag.displayName ?? `{{${tag.name}}}`,
        rank: 1,
      }));
  }
  if (!metadata) return [];
  const steps = query.stages.length;
  return filterTargets(query, metadata.provider, type).map((entry) => ({
    target: { type: "column", stage: entry.stage, column: entry.column },
    label:
      steps > 1 && entry.stage > 0
        ? t("{column} (step {step})", { column: entry.label, step: entry.stage + 1 })
        : entry.label,
    field: entry.field,
    rank:
      entry.semanticType === "category"
        ? 0
        : entry.semanticType === "key" || entry.semanticType === "foreign-key"
          ? 2
          : 1,
  }));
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
 * Wires a new filter at once: to the field the most cards have as a column
 * of their own (then the most that reach it through a foreign key; among
 * those, a category first and an identifier last; one another filter
 * already filters, after the rest), on every card that offers it, the same field
 * or a field one foreign key away. A SQL question's variables are matched
 * by name. The filter is named after that field's column. Cards in reading
 * order break ties.
 */
export function autoWire(
  cards: readonly CardTargets[],
  fallbackName: string,
  /** Targets other filters are wired to already, by card: their fields come last. */
  taken: ReadonlyMap<string, readonly ParameterTarget[]> = new Map(),
): AutoWiring {
  const counts = new Map<
    string,
    { own: number; count: number; rank: number; label: string; order: number }
  >();
  const keyOf = (choice: TargetChoice) =>
    choice.field
      ? `field:${fieldKey(choice.field)}`
      : choice.target.type === "tag"
        ? `tag:${choice.target.name}`
        : null;
  const used = new Set<string>();
  for (const card of cards) {
    for (const target of taken.get(card.cardId) ?? []) {
      const choice = card.targets.find((each) => sameTarget(each.target, target));
      const key = choice ? keyOf(choice) : null;
      if (key) used.add(key);
    }
  }
  let order = 0;
  for (const card of cards) {
    const seen = new Set<string>();
    for (const choice of card.targets) {
      const key = keyOf(choice);
      if (key === null || seen.has(key)) continue;
      seen.add(key);
      // A card's own column counts first: a field one foreign key away is a second choice.
      const own = (choice.field?.via?.length ?? 0) === 0 ? 1 : 0;
      const entry = counts.get(key);
      if (entry) {
        entry.count += 1;
        entry.own += own;
      } else
        counts.set(key, { own, count: 1, rank: choice.rank, label: choice.label, order: order++ });
    }
  }
  const best = [...counts.entries()].sort(
    ([keyA, a], [keyB, b]) =>
      Number(used.has(keyA)) - Number(used.has(keyB)) ||
      b.own - a.own ||
      b.count - a.count ||
      a.rank - b.rank ||
      a.order - b.order,
  )[0];
  const wiring = new Map<string, ParameterTarget>();
  if (!best) return { name: fallbackName, wiring };
  const [key, entry] = best;
  for (const card of cards) {
    // The column itself before one a foreign key away, and the first step before later ones.
    const matching = card.targets
      .filter((choice) => keyOf(choice) === key)
      .sort((a, b) => (a.field?.via?.length ?? 0) - (b.field?.via?.length ?? 0));
    const chosen = matching[0];
    if (chosen) wiring.set(card.cardId, chosen.target);
  }
  return { name: columnName(entry.label), wiring };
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
 * time bucket or a brushed range sets a date range filter; a value sets a
 * text, number, or yes-or-no filter.
 */
export function clickFilters(
  clicked: readonly ClickedValue[],
  columns: readonly ResultColumn[],
  wired: readonly { parameter: Parameter; field: FieldOrigin | undefined }[],
  format: (value: string | number | boolean, column: ResultColumn) => string,
  formatRange: (from: string, to: string) => string,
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
        found.push({
          parameter,
          value: { type: "absolute", from, to },
          label: t("{filter}: {range}", { filter: parameter.name, range: formatRange(from, to) }),
        });
        continue;
      }
      const value = entry.value;
      if (value === null) continue;
      // A number clicked keeps the digits the result holds: text for one a double would change.
      const number = parameter.type === "number" ? numberValue(value) : undefined;
      const fits =
        (parameter.type === "text" && typeof value === "string") ||
        (parameter.type === "number" && number !== undefined) ||
        (parameter.type === "boolean" && typeof value === "boolean");
      const operator = parameter.operator ?? "equals";
      if (!fits || operator !== "equals") continue;
      const typed = number ?? value;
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
