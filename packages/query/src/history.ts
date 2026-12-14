import type { CardInput, DashboardSnapshot, HistoryEntry, QuestionSnapshot } from "@novi/core";
import { sameExpr } from "./equal.ts";

type Snapshot = QuestionSnapshot | DashboardSnapshot;

/** The names and queries the reader may see. A missing name never falls back to an id. */
export interface HistoryNames {
  collection(id: string): string | undefined;
  question(
    card: Extract<CardInput, { kind: "question" }>,
    dashboard: DashboardSnapshot,
  ): string | undefined;
  sentence(question: QuestionSnapshot): string | null;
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
      const words = (q: QuestionSnapshot) =>
        q.query.type === "native" ? q.query.text : names.sentence(q);
      const from = words(before);
      const to = words(after);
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

function cardChanges(before: DashboardSnapshot, after: DashboardSnapshot, names: HistoryNames) {
  const old = byId(before.cards);
  const next = byId(after.cards);
  const owned = byId(before.questions);
  const now = byId(after.questions);
  const groups = new Map<string, CardInput[]>();
  function add(verb: string, card: CardInput) {
    const group = groups.get(verb) ?? [];
    group.push(card);
    groups.set(verb, group);
  }
  for (const card of before.cards) if (!next.has(card.id)) add("Removed", card);
  for (const card of after.cards) {
    const was = old.get(card.id);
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
      add("Changed the link on", card);
    else if ("text" in was && "text" in card && was.text !== card.text)
      add("Changed the text on", card);
  }
  return [...groups].map(([verb, cards]) => {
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
            return label ? [`“${label}”`] : [];
          });
    return `${verb} ${cards.length} ${cards.length === 1 ? "card" : "cards"}${titles.length ? ` (${titles.join(", ")})` : ""}`;
  });
}

/** The same change labels for a history in the browser and a tool's answer. */
export function revisionWords(entry: HistoryEntry): string[] {
  if (!entry.available) return ["This version cannot be shown"];
  if (entry.revision === 1) return ["Created"];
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
