import type { Parameter, ParameterKind, ParameterTarget } from "@novi/core";
import { humanize, sameExpr } from "@novi/query";
import { t } from "../../../i18n/index.ts";
import type { Awaited } from "../document.ts";
import type { FilterChange } from "../editor.ts";
import { slugFor, uniqueName } from "../filters.ts";
import { type FilterStart, nearestOf, readsOf, sameTarget, type TargetChoice } from "../wiring.ts";

/**
 * A dashboard's filters by the columns they filter: the columns its
 * questions have, for the list a filter is made and changed from, and the
 * column a filter filters, worked out from its wires. What a card offers,
 * what two cards share, and what fits come from `wiring.ts` and the query
 * library.
 */

/** A question card as its filters see it. */
export interface FilterCard {
  id: string;
  /** The filters it is wired to. */
  wiring: readonly { parameterId: string; target: ParameterTarget }[];
  /** Its question; undefined for one the person may not see. */
  question?: { id: string; name: string } | undefined;
  /** What filters can be wired to on it (`cardTargets`); undefined while it is not known. */
  targets?: readonly TargetChoice[] | undefined;
  /** Why its question could not be read. */
  failure?: string | undefined;
}

/** Whether a card's question is still on its way. */
export const isLoading = (card: FilterCard) =>
  card.question !== undefined && card.targets === undefined && card.failure === undefined;

/** A column of the dashboard's questions, or a variable of its SQL, that a filter can be made on. */
export interface DashboardColumn {
  id: string;
  /** What a filter on it is called: "Channel". */
  name: string;
  /** The table it is of, or what kind of thing it is, as the list's heading says it. */
  group: string;
  /** What it is a column of: its table, or the one question that has it; undefined for a SQL variable. */
  of: string | undefined;
  groupId: string;
  /** What tells it from another of its name: the question a calculation is of. */
  detail?: string | undefined;
  /** What a new filter on it may ask, best first. */
  starts: readonly FilterStart[];
  /** What a card's choice is told by to be this column: what it is, and its path where that is part of it. */
  is: Awaited["is"];
  /** What reads it on each card that has it, by card id: more than one where there are several ways to it. */
  on: ReadonlyMap<string, readonly TargetChoice[]>;
}

/** Headings after the tables, in the order they come. */
const OTHERS = "others";
const VARIABLES = "variables";

/** A column as it is gathered from the cards, and what the order of the list needs. */
interface Gathered {
  id: string;
  via?: readonly string[] | undefined;
  kind: "table" | typeof OTHERS | typeof VARIABLES;
  on: Map<string, TargetChoice[]>;
  detail?: string | undefined;
}

/** What a column is, equal on every card that has the same. */
function gatheredAs(
  card: FilterCard,
  choice: TargetChoice,
): Pick<Gathered, "id" | "kind" | "detail"> {
  const reads = readsOf(choice);
  if (choice.field && reads !== undefined) return { id: reads, kind: "table" };
  if (reads !== undefined) {
    // One name can be of two kinds in two questions, which no filter fills both of.
    return { id: JSON.stringify([VARIABLES, choice.starts[0]?.type, reads]), kind: VARIABLES };
  }
  return {
    id: JSON.stringify([OTHERS, card.question?.id, choice.target]),
    kind: OTHERS,
    detail: card.question?.name,
  };
}

/**
 * A column every card reaches in several ways at once (where goods are
 * sent, and who pays for them) would be a filter of none of them, so each
 * way is a column of its own; any other is one, however a card reaches it.
 */
function byPath(column: Gathered): Gathered[] {
  if ([...column.on.values()].some((choices) => nearestOf(choices))) return [column];
  const ways = new Map<string, Gathered>();
  for (const [cardId, choices] of column.on) {
    for (const choice of choices) {
      const via = choice.field?.via ?? [];
      const path = JSON.stringify(via);
      const way = ways.get(path) ?? { ...column, via, on: new Map() };
      ways.set(path, way);
      way.on.set(cardId, [...(way.on.get(cardId) ?? []), choice]);
    }
  }
  return [...ways.values()];
}

/** The columns and variables of a dashboard's questions a filter can be made on, as they come. */
export function dashboardColumns(cards: readonly FilterCard[]): DashboardColumn[] {
  const gathered = new Map<string, Gathered>();
  for (const card of cards) {
    for (const choice of card.targets ?? []) {
      const as = gatheredAs(card, choice);
      const column = gathered.get(as.id) ?? { ...as, on: new Map() };
      gathered.set(as.id, column);
      column.on.set(card.id, [...(column.on.get(card.id) ?? []), choice]);
    }
  }
  const tables = tableNames([...gathered.values()], cards);
  return [...gathered.values()].flatMap((column) => {
    const ways = byPath(column);
    return ways.map(({ id, via, kind, detail, on }): DashboardColumn => {
      const choices = [...on.values()].flat();
      // A built question knows its column's name and type; a SQL variable, what its author said.
      const best = choices.find((choice) => choice.table) ?? choices[0];
      const table = tables.get(column.id);
      const kindOf = best?.starts[0]?.type;
      // The best a card takes, whichever card comes first: of its own kind, compared as its kind is, of several values.
      const worse = ({ type, operator, multiple }: FilterStart) =>
        (type === kindOf ? 0 : 4) + (operator === undefined ? 0 : 2) + (multiple ? 0 : 1);
      const starts = choices.flatMap((choice) => choice.starts).sort((a, b) => worse(a) - worse(b));
      const group = kind === VARIABLES ? t("SQL variables") : t("Other columns");
      return {
        id: via ? JSON.stringify([id, via]) : id,
        is: { id, via },
        name: (via ? best?.label : best?.name) ?? "",
        ...(table ?? { group, groupId: kind }),
        of: table?.group ?? detail,
        detail,
        starts: starts.filter(
          (start, index) => starts.findIndex((each) => sameExpr(each, start)) === index,
        ),
        on,
      };
    });
  });
}

/** A table some cards read, and what can tell it from another of its name. */
interface TableRead {
  name: string;
  /** Whether a built question said its name; a SQL variable knows the database's. */
  known: boolean;
  source: string | undefined;
  schema: string | null;
  /** The first question that reads it. */
  question: string | undefined;
}

/**
 * The heading of each table's columns, by column id: its name, and where
 * two tables have one name, what tells them apart: the data source, the
 * schema, both, or, where the person knows no such name, the question
 * that reads it.
 */
function tableNames(columns: readonly Gathered[], cards: readonly FilterCard[]) {
  const questions = new Map(cards.map((card) => [card.id, card.question?.name]));
  const tables = new Map<string, TableRead>();
  const of = new Map<string, string>();
  for (const { id, kind, on } of columns) {
    if (kind !== "table") continue;
    for (const [cardId, choices] of on) {
      for (const { field, datasourceId, table, source } of choices) {
        if (!field) continue;
        const key = JSON.stringify([field.datasourceId ?? datasourceId, field.schema, field.table]);
        of.set(id, key);
        const before = tables.get(key);
        if (before?.known) continue;
        tables.set(key, {
          name: table ?? humanize(field.table),
          known: table !== undefined,
          source: source ?? before?.source,
          schema: field.schema,
          question: before?.question ?? questions.get(cardId),
        });
      }
    }
  }
  const all = [...tables.values()];
  const places: ((table: TableRead) => string | null | undefined)[] = [
    (table) => table.source,
    (table) => table.schema,
    ({ source, schema }) => source && schema && t("{source}, {schema}", { source, schema }),
    (table) => table.question,
  ];
  const heading = (key: string) => {
    const table = tables.get(key);
    if (!table) return "";
    const others = all.filter((each) => each !== table && each.name === table.name);
    if (others.length === 0) return table.name;
    const apart = places.find(
      (place) => place(table) && others.every((other) => place(other) !== place(table)),
    );
    const place = (apart ?? places[0])?.(table);
    return place ? t("{table} ({place})", { table: table.name, place }) : table.name;
  };
  return new Map([...of].map(([id, key]) => [id, { group: heading(key), groupId: key }]));
}

/** What a filter that asks this is wired to for a column on a card, one whose question came late included. */
export function targetOn(
  { is }: Pick<DashboardColumn, "is">,
  card: FilterCard,
  asks: ParameterKind,
): ParameterTarget | undefined {
  const matching = card.targets?.filter(
    (choice) =>
      choice.fits(asks) &&
      gatheredAs(card, choice).id === is.id &&
      (is.via === undefined || sameExpr(choice.field?.via ?? [], is.via)),
  );
  return nearestOf(matching ?? [])?.target;
}

/** What a filter that asks this is wired to for a column, by card id: nothing where two ways are as near. */
function wiresFor(column: DashboardColumn, asks: ParameterKind): Map<string, ParameterTarget> {
  const wiring = new Map<string, ParameterTarget>();
  for (const [cardId, choices] of column.on) {
    const target = nearestOf(choices.filter((choice) => choice.fits(asks)))?.target;
    if (target) wiring.set(cardId, target);
  }
  return wiring;
}

/** A filter on a column: what it asks, and the cards it filters by it. */
export interface Offer {
  column: DashboardColumn;
  asks: FilterStart;
  wiring: ReadonlyMap<string, ParameterTarget>;
  /** Whether it asks what the filter that is changed asks now. */
  kept: boolean;
}

/**
 * A filter put on a column: asking what `current` asks where some card
 * takes that, so a condition someone chose stays, and otherwise the best of
 * the column's own starts that a card takes.
 */
function offerOf(column: DashboardColumn, current: Parameter | undefined): Offer {
  const starts = current ? [current, ...column.starts] : column.starts;
  for (const start of starts) {
    const wiring = wiresFor(column, start);
    if (wiring.size > 0) return { column, asks: start, wiring, kept: start === current };
  }
  return { column, asks: starts[0] ?? { type: "text" }, wiring: new Map(), kept: false };
}

/**
 * The columns a filter can be put on, in the list's order: tables first,
 * the one most questions read themselves before those a key leads to;
 * within a table, keys last, then what filters the most cards, then by the
 * library's rank. `current` is the filter that is changed, if one is.
 */
export function offeredColumns(columns: readonly DashboardColumn[], current?: Parameter): Offer[] {
  const offers = columns.map((column) => {
    const choices = [...column.on.values()];
    const own = choices.filter((each) => each.some((choice) => !choice.field?.via?.length)).length;
    // A SQL variable does not know what its column is: a built question's choice says.
    const all = choices.flat();
    const rank = (all.find((choice) => choice.table) ?? all[0])?.rank ?? 1;
    return { offer: offerOf(column, current), own, rank };
  });
  const groups = new Map<string, { own: number; count: number; order: number; last: number }>();
  for (const { offer, own } of offers) {
    const id = offer.column.groupId;
    const group = groups.get(id) ?? {
      own: 0,
      count: 0,
      order: groups.size,
      last: [OTHERS, VARIABLES].indexOf(id),
    };
    group.own = Math.max(group.own, own);
    group.count = Math.max(group.count, offer.wiring.size);
    groups.set(id, group);
  }
  const place = new Map(
    [...groups]
      .sort(
        ([, a], [, b]) =>
          a.last - b.last || b.own - a.own || b.count - a.count || a.order - b.order,
      )
      .map(([id], index) => [id, index]),
  );
  const at = (offer: Offer) => place.get(offer.column.groupId) ?? 0;
  return offers
    .sort(
      (a, b) =>
        at(a.offer) - at(b.offer) ||
        Number(a.rank === 2) - Number(b.rank === 2) ||
        b.offer.wiring.size - a.offer.wiring.size ||
        a.rank - b.rank,
    )
    .map(({ offer }) => offer);
}

/** What stands out of a card, for a filter that filters most by one column. */
export type Exception =
  /** Wired to another column than the filter's. */
  | { kind: "other"; column: DashboardColumn }
  /** Wired to what its question no longer has, or no longer takes. */
  | { kind: "lost" }
  /** Not wired, for the filter's column is reached in several ways. */
  | { kind: "ways" }
  /** Its question could not be read. */
  | { kind: "unread" };

/** What a filter filters, as its wires say. */
export interface Filtered {
  /** The column most of its cards are wired to; undefined where none leads. */
  column: DashboardColumn | undefined;
  /** Every column a card of it is wired to. */
  columns: readonly DashboardColumn[];
  /** How many cards it filters. One not read, yet or at all, is not known to be. */
  count: number;
  /** By card id. */
  exceptions: ReadonlyMap<string, Exception>;
  /** The column a card's wire leads to; undefined where it is not known. */
  columnOf: (cardId: string, target: ParameterTarget) => DashboardColumn | undefined;
}

/** What a filter filters: its column, and the cards that differ from it. */
export function filteredBy(
  parameter: Parameter,
  cards: readonly FilterCard[],
  columns: readonly DashboardColumn[],
): Filtered {
  const wiresOf = (card: FilterCard) =>
    card.wiring.filter((wire) => wire.parameterId === parameter.id);
  const columnOf = (cardId: string, target: ParameterTarget) =>
    columns.find((column) =>
      column.on.get(cardId)?.some((choice) => sameTarget(choice.target, target)),
    );
  const wired = new Map<DashboardColumn, number>();
  const onCard = new Map<string, readonly DashboardColumn[]>();
  for (const card of cards) {
    const found = wiresOf(card).flatMap((wire) => columnOf(card.id, wire.target) ?? []);
    onCard.set(card.id, found);
    for (const column of new Set(found)) wired.set(column, (wired.get(column) ?? 0) + 1);
  }
  const [first, second] = [...wired].sort(([, a], [, b]) => b - a);
  const column = first && first[1] > (second?.[1] ?? 0) ? first[0] : undefined;

  let count = 0;
  const exceptions = new Map<string, Exception>();
  for (const card of cards) {
    const wires = wiresOf(card);
    const fits = (target: ParameterTarget) =>
      card.targets?.some((choice) => sameTarget(choice.target, target) && choice.fits(parameter));
    const lost = card.targets !== undefined && wires.some((wire) => !fits(wire.target));
    if (wires.length > 0 && !lost && card.failure === undefined && !isLoading(card)) count += 1;
    const other = onCard.get(card.id)?.find((each) => each !== column);
    const matching = column?.on.get(card.id)?.filter((choice) => choice.fits(parameter)) ?? [];
    if (card.failure !== undefined) exceptions.set(card.id, { kind: "unread" });
    else if (lost) exceptions.set(card.id, { kind: "lost" });
    else if (other) exceptions.set(card.id, { kind: "other", column: other });
    else if (wires.length === 0 && matching.length > 0 && !nearestOf(matching))
      exceptions.set(card.id, { kind: "ways" });
  }
  return { column, columns: [...wired.keys()], count, exceptions, columnOf };
}

/** A new filter on a column, named after it, its address among those of `parameters`. */
export function newFilter(
  { column, asks }: Offer,
  id: string,
  parameters: readonly Parameter[],
): Parameter {
  const name = uniqueName(
    column.name,
    parameters.map((each) => each.name),
  );
  return { id, name, slug: slugFor(name, slugsOf(parameters)), ...asks };
}

/** The cards a filter put on a column waits for: those whose questions are on their way. */
export function awaitedFor(column: DashboardColumn, cards: readonly FilterCard[]): Awaited {
  return {
    is: column.is,
    cards: cards.flatMap((card) =>
      isLoading(card) && card.question ? [{ id: card.id, questionId: card.question.id }] : [],
    ),
  };
}

const slugsOf = (parameters: readonly Parameter[]) => parameters.map((each) => each.slug);

/** Whether a filter is called what Novi called it: its column's name, with or without a number after it. */
function namedAfter(name: string, column: DashboardColumn): boolean {
  if (!name.startsWith(column.name)) return false;
  return /^( \d+)?$/.test(name.slice(column.name.length));
}

/**
 * What changes of a filter as it is put on another column, or on its own
 * again, which wires every card to it and changes nothing else of a filter
 * a card takes as it is:
 *
 * - It asks what it asked where a card takes that. A period or a day means
 *   the same on any date, so its default and list stay; any other default
 *   and list hold the other column's values, and go.
 * - Otherwise it asks what a new filter on the column would.
 * - It takes the column's name, unless a person gave it its own, and an
 *   address after it until it is saved: links to a saved one keep working.
 */
export function filterMoved(
  parameter: Parameter,
  { column, asks, kept }: Offer,
  {
    from,
    columns,
    parameters,
    saved,
  }: {
    from: Filtered;
    columns: readonly DashboardColumn[];
    parameters: readonly Parameter[];
    saved: boolean;
  },
): { change: FilterChange; keepsList: boolean } {
  const own = from.column === column;
  if (own && kept) return { change: {}, keepsList: true };
  const others = parameters.filter((each) => each.id !== parameter.id);
  // One no card is wired to any more is still called after the column it was on.
  const named =
    !own &&
    (from.columns.length > 0 ? from.columns : columns).some((each) =>
      namedAfter(parameter.name, each),
    );
  const change: FilterChange = {};
  if (named) {
    change.name = uniqueName(
      column.name,
      others.map((each) => each.name),
    );
    if (!saved) change.slug = slugFor(change.name, slugsOf(others));
  }
  if (!kept) {
    const anew = {
      operator: undefined,
      multiple: undefined,
      values: undefined,
      default: undefined,
    };
    return { change: { ...change, ...anew, ...asks }, keepsList: false };
  }
  if (parameter.type === "date" || parameter.type === "date-range")
    return { change, keepsList: true };
  change.default = undefined;
  if (parameter.values?.source === "list")
    change.values = column.starts.find((start) => start.type === parameter.type)?.values;
  return { change, keepsList: false };
}
