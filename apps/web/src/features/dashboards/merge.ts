import type { CardWiring, ParameterTarget } from "@novi/core";
import { sameExpr } from "@novi/query";
import { keptValue } from "../../app/drafts.ts";
import { cardTitle, type DashboardDraft, type DraftCard, type QuestionCard } from "./document.ts";
import { withoutOverlaps } from "./layout.ts";

/**
 * Putting one person's changes on top of another's: my changes (from
 * `base` to `mine`) on `theirs`, property by property.
 *
 * - A property I changed since the base is mine; one I did not is theirs.
 *   A card's place, its size, its question, its text or link, each thing it
 *   overrides, and each of its wires are properties apart; so is each
 *   setting of a filter, a tab's name, and the dashboard's name and
 *   description. A property neither listed here nor grouped is its own, so
 *   one added to a document merges without being named.
 * - An entry one of us added stays; one removed stays removed, unless the
 *   other changed it, which keeps it.
 * - Order is a property of a list: if only one of us reordered a list, that
 *   order holds, the other's new entries placed after the neighbour they
 *   followed.
 * - Where we both changed one property to different things, mine is kept,
 *   and the thing is listed in `replaced`, so the person can be told.
 *
 * The dashboard's own questions merge the same way, each property apart,
 * at the revision theirs has: a save then changes the question as it now is.
 * A card and its own question are one thing: one of us changing either
 * while the other removed the card is one conflict about it, kept with
 * mine (the card with my question, or neither when I removed it) and
 * said once, by the card's name.
 *
 * Cards on a tab that is gone go to the first tab; cards that came to
 * overlap are moved down.
 */
export interface MergedDraft {
  draft: DashboardDraft;
  /** Their changes that mine replaced: each thing once, in the order met. */
  replaced: ReplacedThing[];
}

/** Something of theirs that a change of mine replaced. */
export type ReplacedThing =
  | { kind: "card" | "filter" | "tab"; label: string | null }
  | { kind: "name" | "description" }
  | { kind: "order"; of: "tabs" | "filters" };

export function mergeDrafts(
  base: DashboardDraft,
  mine: DashboardDraft,
  theirs: DashboardDraft,
): MergedDraft {
  const replaced: ReplacedThing[] = [];
  const report = (thing: ReplacedThing) => {
    if (!replaced.some((each) => sameExpr(each, thing))) replaced.push(thing);
  };

  // Filters my wires use, and those theirs use, so a removal does not leave a wire without one.
  const wiredBy = (side: DashboardDraft) => changedWires(base, side);
  const mineWires = wiredBy(mine);
  const theirWires = wiredBy(theirs);

  const parameters = mergeList(base.parameters, mine.parameters, theirs.parameters, {
    merge: (b, m, th, conflict) => mergeObject(b, m, th, {}, conflict),
    keepRemoved: (id, side) => (side === "theirs" ? mineWires.has(id) : false),
    label: (parameter) => ({ kind: "filter", label: parameter.name }),
    order: "filters",
    report,
  });
  const tabs = mergeList(base.tabs, mine.tabs, theirs.tabs, {
    merge: (b, m, th, conflict) => mergeObject(b, m, th, {}, conflict),
    keepRemoved: () => false,
    label: (tab) => ({ kind: "tab", label: tab.name }),
    order: "tabs",
    report,
  });
  const cards = mergeList(base.cards, mine.cards, theirs.cards, {
    merge: mergeCard,
    keepRemoved: () => false,
    changedWith: (id, side) => ownQuestionChanged(base, side === "mine" ? mine : theirs, id),
    label: (card) => ({ kind: "card", label: cardLabel(card) }),
    order: null,
    report,
  });
  const shownOn = (questionId: string) =>
    [...cards, ...base.cards].find(
      (card): card is QuestionCard => card.kind === "question" && card.questionId === questionId,
    );
  const questions = mergeList(base.questions, mine.questions, theirs.questions, {
    merge: (b, m, th, conflict) =>
      mergeObject(b, m, th, { nested: { revision: (_b, _m, revision) => revision } }, conflict),
    // A question one of us still shows stays: the save trashes only what no card shows.
    keepRemoved: (id) => cards.some((card) => card.kind === "question" && card.questionId === id),
    // Said as its card is, so a card and its own question are one thing to the person.
    label: (question) => ({
      kind: "card",
      label: shownOn(question.id)?.overrides.title?.trim() || question.name,
    }),
    order: null,
    report,
  });

  // Their wires to a filter I removed go with it, and they are told.
  const parameterIds = new Set(parameters.map((parameter) => parameter.id));
  for (const id of theirWires) {
    if (parameterIds.has(id)) continue;
    const parameter = base.parameters.find((each) => each.id === id);
    if (parameter && !mine.parameters.some((each) => each.id === id)) {
      report({ kind: "filter", label: parameter.name });
    }
  }
  const tabIds = new Set(tabs.map((tab) => tab.id));
  const placed = cards.map((card): DraftCard => {
    const tabId =
      tabs.length === 0
        ? null
        : card.tabId !== null && tabIds.has(card.tabId)
          ? card.tabId
          : (tabs[0]?.id ?? null);
    const moved = tabId === card.tabId ? card : { ...card, tabId };
    if (moved.kind !== "question") return moved;
    const wiring = moved.wiring.filter((wire) => parameterIds.has(wire.parameterId));
    return wiring.length === moved.wiring.length ? moved : { ...moved, wiring };
  });

  const conflict = (thing: ReplacedThing) => () => report(thing);
  return {
    draft: {
      name: three(base.name, mine.name, theirs.name, conflict({ kind: "name" })),
      description: three(
        base.description,
        mine.description,
        theirs.description,
        conflict({ kind: "description" }),
      ),
      parameters,
      tabs,
      cards: withoutOverlapsByTab(placed),
      questions,
      ...(mine.setAside ? { setAside: mine.setAside } : {}),
      ...(mine.awaited ? { awaited: mine.awaited } : {}),
    },
    replaced,
  };
}

/**
 * One value: theirs where I left it as it was, mine where I changed it, as
 * a save's answer keeps a change (`keptValue`); a conflict when both of us
 * changed it to different things.
 */
function three<T>(base: T, mine: T, theirs: T, conflict: () => void): T {
  if (!sameExpr(mine, base) && !sameExpr(theirs, base) && !sameExpr(mine, theirs)) conflict();
  return keptValue(base, mine, theirs, sameExpr);
}

/**
 * An object merged property by property. `groups` names keys that change
 * together as one property (a place is its tab, column, and row); `nested`
 * merges a key by its own rule. Every other key is a property of its own.
 */
function mergeObject<T extends object>(
  base: T,
  mine: T,
  theirs: T,
  rules: {
    groups?: readonly (readonly string[])[];
    nested?: Record<string, (base: unknown, mine: unknown, theirs: unknown) => unknown>;
  },
  conflict: () => void,
): T {
  const b = base as Record<string, unknown>;
  const m = mine as Record<string, unknown>;
  const th = theirs as Record<string, unknown>;
  const result: Record<string, unknown> = {};
  const done = new Set<string>();
  for (const group of rules.groups ?? []) {
    const pick = (side: Record<string, unknown>) =>
      Object.fromEntries(group.map((key) => [key, side[key]]));
    const chosen = three(pick(b), pick(m), pick(th), conflict);
    for (const key of group) {
      done.add(key);
      if (chosen[key] !== undefined) result[key] = chosen[key];
    }
  }
  const keys = new Set([...Object.keys(th), ...Object.keys(m), ...Object.keys(b)]);
  for (const key of keys) {
    if (done.has(key)) continue;
    const nested = rules.nested?.[key];
    const value = nested
      ? nested(b[key], m[key], th[key])
      : three(b[key], m[key], th[key], conflict);
    if (value !== undefined) result[key] = value;
  }
  return result as T;
}

/** A card: its place, its size, its question, and each of its other properties, overrides, and wires apart. */
function mergeCard(base: DraftCard, mine: DraftCard, theirs: DraftCard, conflict: () => void) {
  return mergeObject(
    base,
    mine,
    theirs,
    {
      groups: [
        ["tabId", "x", "y"],
        ["w", "h"],
        ["questionId", "question"],
      ],
      nested: {
        overrides: (b, m, th) =>
          mergeObject(
            (b ?? {}) as Record<string, unknown>,
            (m ?? {}) as Record<string, unknown>,
            (th ?? {}) as Record<string, unknown>,
            {},
            conflict,
          ),
        wiring: (b, m, th) =>
          mergeWiring(
            (b ?? []) as CardWiring[],
            (m ?? []) as CardWiring[],
            (th ?? []) as CardWiring[],
            conflict,
          ),
      },
    },
    conflict,
  );
}

/** What a filter is wired to on a card, in order: more than one where it has several columns there. */
const targetsOf = (wiring: readonly CardWiring[], parameterId: string): ParameterTarget[] =>
  wiring.filter((wire) => wire.parameterId === parameterId).map((wire) => wire.target);

/** A card's wires, each filter's apart: all it is wired to there. */
function mergeWiring(
  base: readonly CardWiring[],
  mine: readonly CardWiring[],
  theirs: readonly CardWiring[],
  conflict: () => void,
): CardWiring[] {
  const ids = [...new Set([...theirs, ...mine, ...base].map((wire) => wire.parameterId))];
  return ids.flatMap((id) =>
    three(targetsOf(base, id), targetsOf(mine, id), targetsOf(theirs, id), conflict).map(
      (target) => ({ parameterId: id, target }),
    ),
  );
}

/**
 * Whether `side` changed the dashboard's own question that the card `id`
 * showed in the base. A question gone with its card is not a change.
 */
function ownQuestionChanged(base: DashboardDraft, side: DashboardDraft, id: string): boolean {
  const card = base.cards.find((each) => each.id === id);
  if (card?.kind !== "question") return false;
  const before = base.questions.find((question) => question.id === card.questionId);
  const after = side.questions.find((question) => question.id === card.questionId);
  return before !== undefined && after !== undefined && !sameExpr(before, after);
}

/** The filters whose wires `side` added or changed on some card since the base. */
function changedWires(base: DashboardDraft, side: DashboardDraft): Set<string> {
  const found = new Set<string>();
  for (const card of side.cards) {
    if (card.kind !== "question") continue;
    const before = base.cards.find((each) => each.id === card.id);
    const wiring = before?.kind === "question" ? before.wiring : [];
    for (const { parameterId } of card.wiring) {
      if (!sameExpr(targetsOf(wiring, parameterId), targetsOf(card.wiring, parameterId)))
        found.add(parameterId);
    }
  }
  return found;
}

/**
 * A list of entries by id: each entry merged, entries added and removed
 * on either side, and the order as the side that reordered it left it.
 */
function mergeList<T extends { id: string }>(
  base: readonly T[],
  mine: readonly T[],
  theirs: readonly T[],
  rules: {
    merge: (base: T, mine: T, theirs: T, conflict: () => void) => T;
    /** Whether an entry `side` removed stays because the other side needs it. */
    keepRemoved: (id: string, side: "mine" | "theirs") => boolean;
    /** Whether `side` changed something of the entry kept outside it (a card's own question). */
    changedWith?: (id: string, side: "mine" | "theirs") => boolean;
    label: (entry: T) => ReplacedThing;
    /** The list's name, when its order counts; null for a list whose order means nothing. */
    order: "tabs" | "filters" | null;
    report: (thing: ReplacedThing) => void;
  },
): T[] {
  const byId = (list: readonly T[]) => new Map(list.map((entry) => [entry.id, entry]));
  const inBase = byId(base);
  const inMine = byId(mine);
  const inTheirs = byId(theirs);
  const merged = new Map<string, T>();
  const ids = new Set([...inTheirs.keys(), ...inMine.keys(), ...inBase.keys()]);
  for (const id of ids) {
    const b = inBase.get(id);
    const m = inMine.get(id);
    const th = inTheirs.get(id);
    if (b === undefined) {
      // Added: by one of us, or (the same id) by both, mine then winning.
      if (m !== undefined && th !== undefined && !sameExpr(m, th)) rules.report(rules.label(th));
      const added = m ?? th;
      if (added !== undefined) merged.set(id, added);
      continue;
    }
    if (m === undefined && th === undefined) continue;
    const changed = (entry: T, side: "mine" | "theirs") =>
      !sameExpr(entry, b) || (rules.changedWith?.(id, side) ?? false);
    if (m === undefined && th !== undefined) {
      // I removed it: gone, and if they changed it, theirs is replaced by my removal.
      if (changed(th, "theirs")) rules.report(rules.label(th));
      continue;
    }
    if (th === undefined && m !== undefined) {
      // They removed it: gone, unless I changed it or need it, which keeps it.
      if (!changed(m, "mine") && !rules.keepRemoved(id, "theirs")) continue;
      rules.report(rules.label(m));
      merged.set(id, m);
      continue;
    }
    if (m !== undefined && th !== undefined) {
      let replaced = false;
      const entry = rules.merge(b, m, th, () => {
        replaced = true;
      });
      // Named as it now reads, so the person can find it.
      if (replaced) rules.report(rules.label(entry));
      merged.set(id, entry);
    }
  }
  const kept = new Set(merged.keys());
  const listName = rules.order;
  // A list whose order means nothing (cards, placed by their boxes) keeps theirs first, so where
  // our cards meet, theirs stay put and mine move.
  const order =
    listName === null
      ? [...theirs, ...mine]
          .map((entry) => entry.id)
          .filter((id, index, all) => kept.has(id) && all.indexOf(id) === index)
      : mergeOrder(
          base.map((entry) => entry.id),
          mine.map((entry) => entry.id),
          theirs.map((entry) => entry.id),
          kept,
          () => rules.report({ kind: "order", of: listName }),
        );
  return order.flatMap((id) => {
    const entry = merged.get(id);
    return entry === undefined ? [] : [entry];
  });
}

/** The ids `list` holds that `among` holds too, in `list`'s order. */
const common = (list: readonly string[], among: ReadonlySet<string>) =>
  list.filter((id) => among.has(id));

/** Whether `side` put the entries it shares with `base` in another order. */
function reordered(base: readonly string[], side: readonly string[]): boolean {
  const shared = new Set(side);
  const before = common(base, shared);
  const after = common(side, new Set(base));
  return !sameExpr(before, after);
}

/**
 * The order of a merged list: the order of whichever side reordered it
 * (mine when both did, which is a conflict when they differ), with the
 * entries only the other side has placed after the neighbour they followed.
 */
function mergeOrder(
  base: readonly string[],
  mine: readonly string[],
  theirs: readonly string[],
  kept: ReadonlySet<string>,
  conflict: () => void,
): string[] {
  const mineMoved = reordered(base, mine);
  const theirsMoved = reordered(base, theirs);
  if (mineMoved && theirsMoved) {
    const all = new Set(base.filter((id) => mine.includes(id) && theirs.includes(id)));
    if (!sameExpr(common(mine, all), common(theirs, all))) conflict();
  }
  const [first, second] = mineMoved ? [mine, theirs] : [theirs, mine];
  const order = first.filter((id) => kept.has(id));
  for (const list of [second, base]) {
    list.forEach((id, index) => {
      if (!kept.has(id) || order.includes(id)) return;
      let at = 0;
      for (let before = index - 1; before >= 0; before--) {
        const neighbour = order.indexOf(list[before] ?? "");
        if (neighbour !== -1) {
          at = neighbour + 1;
          break;
        }
      }
      order.splice(at, 0, id);
    });
  }
  return order;
}

/** What a card is called in a message: its title, a heading's or text's words, a link's title. */
function cardLabel(card: DraftCard): string | null {
  switch (card.kind) {
    case "question":
      return cardTitle(card);
    case "heading":
      return card.text.trim() || null;
    case "text": {
      const words = card.text.trim().split("\n")[0]?.trim() ?? "";
      return words === "" ? null : words.length > 40 ? `${words.slice(0, 39)}…` : words;
    }
    case "link":
      return card.title?.trim() || card.url;
  }
}

function withoutOverlapsByTab(cards: DraftCard[]): DraftCard[] {
  const byTab = new Map<string | null, DraftCard[]>();
  for (const card of cards) byTab.set(card.tabId, [...(byTab.get(card.tabId) ?? []), card]);
  const moved = new Map<string, DraftCard>();
  for (const list of byTab.values())
    for (const card of withoutOverlaps(list)) moved.set(card.id, card);
  return cards.map((card) => moved.get(card.id) ?? card);
}
