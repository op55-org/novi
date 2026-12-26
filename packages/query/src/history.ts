import type { CardInput, DashboardSnapshot, HistoryEntry, QuestionSnapshot } from "@novi/core";
import {
  type NativeQuery,
  type NativeSyntax,
  neededTags,
  type ParameterValue,
  parameterOperator,
  type Stage,
  type StructuredQuery,
  type TemplateTag,
  tagLabel,
} from "@novi/core";
import { sameExpr } from "./equal.ts";
import { templateTags } from "./template.ts";

type Snapshot = QuestionSnapshot | DashboardSnapshot;

/** The names and queries the reader may see. A missing name never falls back to an id. */
export interface HistoryNames {
  collection(id: string): string | undefined;
  question(
    card: Extract<CardInput, { kind: "question" }>,
    dashboard: DashboardSnapshot,
  ): string | undefined;
  /** Where a card stands on `dashboard`, counted from 1, if its title alone could mean another. */
  place?(card: CardInput, dashboard: DashboardSnapshot): number | undefined;
  sentence(question: QuestionSnapshot): string | null;
}

function defaultWords(value: ParameterValue): string {
  if (value === null) return "none";
  if (Array.isArray(value)) return value.length ? value.map(defaultWords).join(", ") : "empty list";
  if (typeof value !== "object") return JSON.stringify(value);
  if (value.type === "absolute") return `${value.from ?? "any start"} to ${value.to ?? "any end"}`;
  if (value.direction === "current") return `this ${value.unit}`;
  const units = value.amount === 1 ? value.unit : `${value.unit}s`;
  return `${value.direction} ${value.amount} ${units}${value.includeCurrent ? " including this one" : ""}`;
}

/** The bindings beside a statement, only naming fields the reader may see. */
export function tagWords(
  query: NativeQuery,
  fieldName: (field: NonNullable<TemplateTag["field"]>) => string | undefined,
  syntax?: NativeSyntax,
): string | null {
  if (!query.tags.length) return null;
  const needed = neededTags(query.tags, syntax ? templateTags(query.text, syntax).uses : []);
  return query.tags
    .map((tag) => {
      const field = tag.field;
      const name = field && fieldName(field);
      const path =
        field && [field.schema, field.table, field.column].filter((s) => s !== null).join(".");
      const parts = [
        `{{${tag.name}}} · ${tagLabel(tag)}`,
        tag.kind === "field-filter" ? "field filter" : "value",
      ];
      if (field)
        parts.push(
          name
            ? `${name} (${path})${field.alias ? ` as ${field.alias}` : ""}`
            : "a field you can’t see",
        );
      parts.push(tag.type.replace("-", " "));
      if (tag.kind === "field-filter" || tag.operator)
        parts.push(parameterOperator(tag).replaceAll("-", " "));
      if (tag.multiple) parts.push("multiple values");
      parts.push(tag.required || needed.has(tag.name) ? "required" : "optional");
      parts.push(tag.default === undefined ? "no default" : `default ${defaultWords(tag.default)}`);
      return parts.join(" · ");
    })
    .join("\n");
}

/** A readable query, including its bindings on first publication as well as in a comparison. */
export function queryWords(question: QuestionSnapshot, names: HistoryNames) {
  const { query } = question;
  if (query.type === "structured") return names.sentence(question);
  if (query.tags.length === 0) return query.text;
  const tags = names.sentence(question) ?? tagWords(query, () => undefined);
  return `${query.text}\n\n${tags}`;
}

// A sentence can use the same display name for distinct fields or tables.
const clauses: Record<keyof Stage, string> = {
  joins: "joins",
  custom: "custom columns",
  filters: "filters",
  breakouts: "grouping",
  aggregations: "summaries",
  fields: "columns",
  orderBy: "sort order",
  limit: "row limit",
};

function builderChanges(before: StructuredQuery, after: StructuredQuery): string[] {
  const changes: string[] = [];
  if (!sameExpr(before.source, after.source))
    changes.push("Changed the starting table or question");
  if (before.stages.length !== after.stages.length) changes.push("Changed the number of steps");
  for (const key of Object.keys(clauses) as (keyof Stage)[]) {
    if (after.stages.some((stage, i) => !sameExpr(before.stages[i]?.[key], stage[key])))
      changes.push(`Changed the query’s ${clauses[key]}`);
  }
  return changes;
}

/** Changes between adjacent readable snapshots. Neither text nor filter values become names. */
export function compareVersions(
  before: Snapshot,
  after: Snapshot,
  names: HistoryNames,
): Pick<HistoryEntry, "changes" | "query"> {
  const changes: string[] = [];
  let query: HistoryEntry["query"] = null;
  if (before.name !== after.name) changes.push(`Renamed “${before.name}” to “${after.name}”`);
  if (before.description !== after.description)
    changes.push(
      after.description === null
        ? "Removed the description"
        : before.description === null
          ? "Added a description"
          : "Changed the description",
    );
  if (before.collectionId !== after.collectionId) {
    const place = (id: string | null) =>
      id === null ? "a dashboard" : (names.collection(id) ?? "a collection you cannot see");
    changes.push(`Moved from ${place(before.collectionId)} to ${place(after.collectionId)}`);
  }
  if (before.archived !== after.archived)
    changes.push(after.archived ? "Moved to the trash" : "Taken out of the trash");
  if ("query" in before && "query" in after) {
    if (!sameExpr(before.query, after.query)) {
      changes.push("Changed the query");
      const from = queryWords(before, names);
      const to = queryWords(after, names);
      if (before.query.datasourceId !== after.query.datasourceId)
        changes.push("Changed the data source");
      if (before.query.type === "native" && after.query.type === "native") {
        if (before.query.language !== after.query.language)
          changes.push("Changed the query language");
        if (from === to && !sameExpr(before.query.tags, after.query.tags))
          changes.push("Changed the variable settings");
      }
      if (before.query.type === "structured" && after.query.type === "structured") {
        if (!sameExpr(before.query.options, after.query.options))
          changes.push("Changed the query’s time settings");
        if (from !== null && from === to)
          changes.push(...builderChanges(before.query, after.query));
      }
      if (from !== null && to !== null && from !== to)
        query = {
          before: from,
          after: to,
          native: before.query.type === "native" || after.query.type === "native",
        };
    }
    if (before.visualization.type !== after.visualization.type) changes.push("Changed the chart");
    else if (!sameExpr(before.visualization, after.visualization))
      changes.push("Changed the chart settings");
  } else if ("cards" in before && "cards" in after) {
    changes.push(...cardChanges(before, after, names));
    changes.push(
      ...namedChanges("filter", before.parameters, after.parameters),
      ...namedChanges("tab", before.tabs, after.tabs),
    );
  }
  return { changes, query };
}

function namedChanges(
  kind: "filter" | "tab",
  before: { id: string; name: string }[],
  after: { id: string; name: string }[],
) {
  const changes: string[] = [];
  const old = byId(before);
  const next = byId(after);
  for (const item of before)
    if (!next.has(item.id)) changes.push(`Removed the ${kind} “${item.name}”`);
  for (const item of after) {
    const previous = old.get(item.id);
    if (!previous) changes.push(`Added the ${kind} “${item.name}”`);
    else if (!sameExpr(previous, item)) changes.push(`Changed the ${kind} “${item.name}”`);
  }
  const common = (list: typeof before) =>
    list.map((item) => item.id).filter((id) => old.has(id) && next.has(id));
  if (!sameExpr(common(before), common(after))) changes.push(`Reordered the ${kind}s`);
  return changes;
}

function byId<T extends { id: string }>(list: T[]) {
  return new Map(list.map((item) => [item.id, item]));
}

/** Destinations are shown as text even when the link has its own title. */
export function linkDestinations(cards: readonly CardInput[]) {
  return cards.flatMap((card) => (card.kind === "link" ? [`Links to ${card.url}`] : []));
}

function cardChanges(before: DashboardSnapshot, after: DashboardSnapshot, names: HistoryNames) {
  const old = byId(before.cards);
  const next = byId(after.cards);
  const owned = byId(before.questions);
  const now = byId(after.questions);
  const destinations: string[] = [];
  const groups = new Map<string, CardInput[]>();
  function add(verb: string, card: CardInput) {
    const group = groups.get(verb) ?? [];
    group.push(card);
    groups.set(verb, group);
  }
  for (const card of before.cards) if (!next.has(card.id)) add("Removed", card);
  for (const card of after.cards) {
    const was = old.get(card.id);
    if (card.kind === "link" && was?.kind !== "link")
      destinations.push(...linkDestinations([card]));
    if (!was) {
      add("Added", card);
      continue;
    }
    if (was.x !== card.x || was.y !== card.y || was.tabId !== card.tabId) add("Moved", card);
    if (was.w !== card.w || was.h !== card.h) add("Resized", card);
    if (was.kind !== card.kind) add("Replaced", card);
    else if (was.kind === "question" && card.kind === "question") {
      const replaced = was.questionId !== card.questionId;
      const revised = owned.get(card.questionId)?.revision !== now.get(card.questionId)?.revision;
      const settings =
        !sameExpr(was.overrides ?? {}, card.overrides ?? {}) ||
        !sameExpr(was.wiring ?? [], card.wiring ?? []);
      // Layout and the question id are on every card. A hidden question's own
      // revision, overrides and wires are not, even as a change count.
      const seen = (revised || settings) && names.question(card, after) !== undefined;
      if (replaced || (revised && seen)) add("Changed the question on", card);
      if (settings && seen) add("Changed the settings on", card);
    } else if (
      was.kind === "link" &&
      card.kind === "link" &&
      (was.url !== card.url || was.title !== card.title)
    )
      destinations.push(
        was.url === card.url
          ? `Changed the title of the link to ${card.url}`
          : `Changed the link from ${was.url} to ${card.url}`,
      );
    else if ("text" in was && "text" in card && was.text !== card.text)
      add("Changed the text on", card);
  }
  return destinations.concat(
    [...groups].map(([verb, cards]) => {
      const dashboard = verb === "Removed" ? before : after;
      const titles =
        cards.length > 3
          ? []
          : cards.flatMap((card) => {
              const label =
                card.kind === "question"
                  ? names.question(card, dashboard)
                  : card.kind === "heading"
                    ? card.text
                    : undefined;
              const place = label === undefined ? undefined : names.place?.(card, dashboard);
              const words = [label && `“${label}”`, place && `card ${place}`].filter(Boolean);
              return words.length ? [words.join(" ")] : [];
            });
      return `${verb} ${cards.length} ${cards.length === 1 ? "card" : "cards"}${titles.length ? ` (${titles.join(", ")})` : ""}`;
    }),
  );
}

/** The same change labels for a history in the browser and a tool's answer. */
export function revisionWords(entry: HistoryEntry): string[] {
  if (!entry.available) return ["This version cannot be shown"];
  if (entry.revision === 1) return ["Created", ...entry.changes];
  if (entry.restoredFrom) {
    const date = new Date(entry.restoredFrom).toLocaleDateString("en-GB", {
      day: "numeric",
      month: "long",
      year: "numeric",
    });
    return [`Restored the version of ${date}`, ...entry.changes];
  }
  return entry.changes.length ? entry.changes : ["Saved"];
}

/** The span between the common prefix and suffix, in Unicode code points. */
export function changedText(before: string, after: string) {
  const a = Array.from(before);
  const b = Array.from(after);
  let start = 0;
  while (start < a.length && a[start] === b[start]) start++;
  let end = 0;
  while (
    end < Math.min(a.length, b.length) - start &&
    a[a.length - end - 1] === b[b.length - end - 1]
  )
    end++;
  const split = (text: string[]) => ({
    start: text.slice(0, start).join(""),
    changed: text.slice(start, text.length - end).join(""),
    end: text.slice(text.length - end).join(""),
  });
  return [split(a), split(b)];
}
