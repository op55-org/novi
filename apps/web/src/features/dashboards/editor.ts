import type {
  CardOverrides,
  CardQuestion,
  CardWiring,
  OwnedQuestion,
  Parameter,
  ParameterTarget,
  Tab,
} from "@novi/core";
import { newId } from "@novi/core";
import { controlParameter, sameExpr } from "@novi/query";
import {
  type Awaited,
  awaitedCards,
  type DashboardDraft,
  type DashboardRead,
  type DraftCard,
  draftOf,
  type QuestionCard,
  type SetAside,
  sameDraft,
} from "./document.ts";
import { type FilterCard, targetOn } from "./filterbar/columns.ts";
import {
  type Box,
  clampBox,
  endSpot,
  firstFreeSpot,
  isPacked,
  overlaps,
  packUp,
  stepInReadingOrder,
} from "./layout.ts";
import { mergeDrafts, type ReplacedThing } from "./merge.ts";
import { sameTarget } from "./wiring.ts";

/**
 * Editing a dashboard: one draft of its document, changed by the actions
 * below, with undo and redo for every change. The draft is saved whole;
 * `saved` is what was last read or saved, so the page knows whether there
 * is anything to save, and `revision` is what saving sends.
 */
export interface EditorState {
  /** The dashboard as last read or saved. */
  saved: DashboardDraft;
  /** The revision `saved` is at. */
  revision: number;
  /** Earlier drafts, oldest first. */
  past: DashboardDraft[];
  present: DashboardDraft;
  /** Drafts undone, the next one to redo last. */
  future: DashboardDraft[];
  /** Set while consecutive changes of this kind merge into one step (typing a name). */
  merging: string | null;
  /**
   * Whether the cards are kept packed to the top, as they were when editing
   * started: then a gap a change leaves closes. A dashboard laid out with
   * gaps keeps them.
   */
  packed: boolean;
  /**
   * What of someone else's changes the last merge replaced with this
   * person's, for the page to say once; a new array at each merge.
   */
  replaced: readonly ReplacedThing[];
  /**
   * The agent's draft these changes were opened from, which saving them
   * finishes (the save's `draftId`); null once they are saved or dropped.
   */
  fromDraft: string | null;
}

/** What changes of a filter. One of another type keeps nothing it asked (`changeFilter`). */
export type FilterChange = Partial<Omit<Parameter, "id">>;

/** A card to add, before it has a place. */
export type NewCard =
  | {
      kind: "question";
      questionId: string;
      question: CardQuestion;
      wiring?: CardWiring[];
      /** The question, when it is one the dashboard makes with this card. */
      owned?: OwnedQuestion;
    }
  | { kind: "text"; text: string }
  | { kind: "heading"; text: string }
  | { kind: "link"; url: string; title?: string };

/** What changes on a card, by kind. */
export type CardChange =
  | { kind: "overrides"; overrides: CardOverrides }
  | { kind: "text"; text: string }
  | { kind: "link"; url: string; title: string | undefined };

export type EditorAction =
  /** Cards moved or resized: their new boxes, by id. */
  | { type: "layout"; boxes: readonly (Box & { id: string })[] }
  /**
   * A card added in the first free space of a tab, at `size`, or at its end
   * (`at: "end"`, below every card, as a phone adds one: last in the order
   * a phone shows). `id` is made by the caller. Cards added by one choice
   * share a `merge`, and are one step of undo.
   */
  | {
      type: "add-card";
      id: string;
      tabId: string | null;
      card: NewCard;
      size: { w: number; h: number };
      at?: "end";
      merge?: string;
    }
  | { type: "change-card"; id: string; change: CardChange; merge?: string }
  /** A question card shows another question; `wiring` is what still fits it. */
  | {
      type: "replace-question";
      id: string;
      questionId: string;
      question: CardQuestion;
      wiring: CardWiring[];
    }
  /**
   * One of the dashboard's own questions changed: its cards show it as
   * `shown`, with the wiring that still fits it (by card id). It keeps the
   * revision it was read at.
   */
  | {
      type: "change-owned";
      question: Omit<OwnedQuestion, "revision">;
      shown: CardQuestion;
      wiring: ReadonlyMap<string, CardWiring[]>;
    }
  /**
   * A question read again (it changed under its cards): every card that
   * shows it shows it as read now, in every draft of the history and in
   * what is saved, but for a draft in which the person changed it (one of
   * the dashboard's own). Not a change of the person's, so not a step of
   * undo.
   */
  | { type: "question-read"; questionId: string; question: CardQuestion }
  | { type: "duplicate-card"; id: string; newId: string; at?: "end" }
  /** A card moved a step in the order a phone shows cards in, the layout making room. */
  | { type: "step-card"; id: string; step: -1 | 1 }
  | { type: "remove-card"; id: string }
  /**
   * A removed card put back where it was in the list (`index`), as the
   * removal's toast offers: where its place has been taken since, it goes
   * to the first free place of its size on its tab, or the first tab.
   */
  | { type: "restore-card"; card: DraftCard; index: number }
  | { type: "add-tab"; id: string; name: string; firstName: string }
  | { type: "rename-tab"; id: string; name: string }
  | { type: "move-tab"; id: string; to: number }
  /** Removes a tab; its cards go to `destination`, or are removed when it is null. */
  | { type: "remove-tab"; id: string; destination: string | null }
  /** A filter added, wired to the cards given, and to those it awaits as they are read. */
  | {
      type: "add-parameter";
      parameter: Parameter;
      wiring: ReadonlyMap<string, ParameterTarget>;
      awaited?: Awaited;
    }
  | { type: "change-parameter"; id: string; change: FilterChange; merge?: string }
  /**
   * A filter put on another column: `wiring` is all it is wired to, by card
   * id, with what it `awaited` still, and `change` what it asks and is called
   * now. Its own list, left for another source, is not offered again where
   * `keepsList` is false: its values were the other column's. The cards it
   * `leaves` stay wired as they are.
   */
  | {
      type: "filter-column";
      id: string;
      change: FilterChange;
      wiring: ReadonlyMap<string, ParameterTarget>;
      keepsList: boolean;
      awaited?: Awaited;
      leaves?: ReadonlySet<string>;
    }
  /**
   * A card's question was read, or could not be (`targets` absent): every
   * draft of the history in which a filter waits for it is as if it had
   * been read when the filter's column was chosen. No step of undo.
   */
  | { type: "card-read"; card: FilterCard }
  /**
   * Wires a filter to a card, or unwires it (`target` null): in place of
   * the wire to `from`, or of every wire it has there.
   */
  | {
      type: "wire";
      parameterId: string;
      cardId: string;
      from?: ParameterTarget;
      target: ParameterTarget | null;
    }
  | { type: "move-parameter"; id: string; to: number }
  | { type: "remove-parameter"; id: string }
  | { type: "rename"; name: string; merge?: string }
  /**
   * The description typed on the page; or, with the name and the collection,
   * what a dashboard not made yet starts with, chosen together and undone
   * together.
   */
  | {
      type: "describe";
      name?: string;
      description: string | null;
      creatingIn?: string;
      merge?: string;
    }
  | { type: "undo" }
  | { type: "redo" }
  /**
   * Saved: what the server returned becomes the dashboard as saved. `sent`
   * is the draft that was saved; changes made since it was sent are carried
   * onto what was saved, and stay unsaved.
   */
  | { type: "saved"; dashboard: DashboardRead; sent?: DashboardDraft }
  /**
   * Someone else saved first: their dashboard with these changes on top of
   * it, and every step of undo and redo carried over the same way, so undo
   * takes back only this person's changes.
   */
  | { type: "rebase"; dashboard: DashboardRead }
  /** Puts the draft back to the dashboard as saved, or as someone else saved it. */
  | { type: "discard"; dashboard?: DashboardRead };

/** How many steps undo keeps. */
const HISTORY_LIMIT = 100;

export function initialEditor(dashboard: DashboardRead): EditorState {
  const draft = draftOf(dashboard);
  return {
    saved: draft,
    revision: dashboard.revision,
    past: [],
    present: draft,
    future: [],
    merging: null,
    packed: packedDraft(draft),
    replaced: [],
    fromDraft: null,
  };
}

/**
 * The editor on the changes kept while a question was built for the
 * dashboard (`stash.ts`): the draft at the revision it was made on, put on
 * a newer save by the same merge as a conflict (`rebase`), which says
 * what of theirs it replaced; or, when the person is to choose (`rebase`
 * false), left on its revision. Undo goes back to the dashboard as it was.
 */
export function restoredEditor(
  kept: {
    revision: number;
    base: DashboardDraft;
    draft: DashboardDraft;
    fromDraft?: string | undefined;
  },
  read: DashboardRead,
  rebase = true,
): EditorState {
  const restored: EditorState = {
    saved: kept.base,
    revision: kept.revision,
    past: [kept.base],
    present: kept.draft,
    future: [],
    merging: null,
    packed: packedDraft(kept.base),
    replaced: [],
    fromDraft: kept.fromDraft ?? null,
  };
  return rebase && read.revision > kept.revision
    ? editorReducer(restored, { type: "rebase", dashboard: read })
    : restored;
}

/** Whether every tab's cards are packed to the top. */
export function packedDraft(draft: DashboardDraft): boolean {
  return tabGroups(draft.cards).every((cards) => isPacked(cards));
}

function tabGroups(cards: readonly DraftCard[]): DraftCard[][] {
  const byTab = new Map<string | null, DraftCard[]>();
  for (const card of cards) byTab.set(card.tabId, [...(byTab.get(card.tabId) ?? []), card]);
  return [...byTab.values()];
}

/** The draft with its cards packed to the top, tab by tab. */
function pack(draft: DashboardDraft): DashboardDraft {
  const moved = new Map<string, DraftCard>();
  for (const cards of tabGroups(draft.cards))
    for (const card of packUp(cards)) moved.set(card.id, card);
  let changed = false;
  const cards = draft.cards.map((card) => {
    const next = moved.get(card.id) ?? card;
    if (next.y !== card.y) changed = true;
    return next;
  });
  return changed ? { ...draft, cards } : draft;
}

/** Layout changes keep a packed dashboard packed. */
const LAYOUT_ACTIONS = new Set<EditorAction["type"]>([
  "layout",
  "step-card",
  "add-card",
  "duplicate-card",
  "remove-card",
  "remove-tab",
]);

/** The editor's reducer: every action, then a packed dashboard packed again after a layout change. */
export function editorReducer(state: EditorState, action: EditorAction): EditorState {
  const next = reduce(state, action);
  if (!next.packed || next === state || !LAYOUT_ACTIONS.has(action.type)) return next;
  const packedPresent = pack(next.present);
  return packedPresent === next.present ? next : { ...next, present: packedPresent };
}

/** Whether the draft holds changes that are not saved. */
export function isDirty(state: EditorState): boolean {
  return !sameDraft(state.present, state.saved);
}

function step(state: EditorState, present: DashboardDraft, merge?: string): EditorState {
  if (present === state.present) return state;
  if (merge !== undefined && state.merging === merge) {
    return { ...state, present };
  }
  return {
    ...state,
    past: [...state.past, state.present].slice(-HISTORY_LIMIT),
    present,
    future: [],
    merging: merge ?? null,
  };
}

const mapCards = (
  draft: DashboardDraft,
  change: (card: DraftCard) => DraftCard,
): DashboardDraft => ({ ...draft, cards: draft.cards.map(change) });

/** The cards a new card must not overlap: those on its tab. */
const onTab = (draft: DashboardDraft, tabId: string | null) =>
  draft.tabs.length === 0 ? draft.cards : draft.cards.filter((card) => card.tabId === tabId);

function placed(
  draft: DashboardDraft,
  tabId: string | null,
  size: { w: number; h: number },
  at?: "end",
) {
  const cards = onTab(draft, tabId);
  const spot = at === "end" ? endSpot(cards) : firstFreeSpot(cards, size.w, size.h);
  return clampBox({ ...spot, w: size.w, h: size.h });
}

function reduce(state: EditorState, action: EditorAction): EditorState {
  const draft = state.present;
  switch (action.type) {
    case "layout": {
      const boxes = new Map(action.boxes.map((box) => [box.id, clampBox(box)]));
      let changed = false;
      const next = mapCards(draft, (card) => {
        const box = boxes.get(card.id);
        if (!box || (box.x === card.x && box.y === card.y && box.w === card.w && box.h === card.h))
          return card;
        changed = true;
        return { ...card, ...box };
      });
      return changed ? step(state, next) : state;
    }
    case "add-card": {
      const tabId = draft.tabs.length === 0 ? null : (action.tabId ?? draft.tabs[0]?.id ?? null);
      const box = placed(draft, tabId, action.size, action.at);
      const base = { id: action.id, tabId, ...box };
      const card: DraftCard =
        action.card.kind === "question"
          ? {
              ...base,
              kind: "question",
              questionId: action.card.questionId,
              question: action.card.question,
              overrides: {},
              wiring: action.card.wiring ?? [],
            }
          : action.card.kind === "link"
            ? {
                ...base,
                kind: "link",
                url: action.card.url,
                ...(action.card.title ? { title: action.card.title } : {}),
              }
            : { ...base, kind: action.card.kind, text: action.card.text };
      const owned = action.card.kind === "question" ? action.card.owned : undefined;
      const questions = owned
        ? [...draft.questions.filter((question) => question.id !== owned.id), owned]
        : draft.questions;
      return step(state, { ...draft, cards: [...draft.cards, card], questions }, action.merge);
    }
    case "change-card": {
      const next = mapCards(draft, (card) => {
        if (card.id !== action.id) return card;
        const change = action.change;
        if (change.kind === "overrides" && card.kind === "question") {
          return { ...card, overrides: cleanOverrides({ ...card.overrides, ...change.overrides }) };
        }
        if (change.kind === "text" && (card.kind === "text" || card.kind === "heading")) {
          return { ...card, text: change.text };
        }
        if (change.kind === "link" && card.kind === "link") {
          const { title: _title, ...rest } = card;
          return change.title
            ? { ...rest, url: change.url, title: change.title }
            : { ...rest, url: change.url };
        }
        return card;
      });
      return step(
        state,
        next,
        action.merge === undefined ? undefined : `card:${action.id}:${action.merge}`,
      );
    }
    case "replace-question": {
      const next = mapCards(draft, (card) =>
        card.id === action.id && card.kind === "question"
          ? {
              ...card,
              questionId: action.questionId,
              question: action.question,
              wiring: action.wiring,
              // The title was this question's; the next one brings its own.
              overrides: cleanOverrides({ ...card.overrides, title: undefined }),
            }
          : card,
      );
      return step(state, next);
    }
    case "change-owned": {
      const changed = action.question;
      if (!draft.questions.some((question) => question.id === changed.id)) return state;
      return step(state, {
        ...draft,
        questions: draft.questions.map((question) =>
          question.id === changed.id
            ? {
                ...changed,
                ...(question.revision === undefined ? {} : { revision: question.revision }),
              }
            : question,
        ),
        cards: mapCards(draft, (card) =>
          card.kind === "question" && card.questionId === changed.id
            ? { ...card, question: action.shown, wiring: action.wiring.get(card.id) ?? card.wiring }
            : card,
        ).cards,
      });
    }
    case "question-read": {
      const savedOwned = state.saved.questions.find((each) => each.id === action.questionId);
      const read = (each: DashboardDraft): DashboardDraft => {
        const mine = each.questions.find((question) => question.id === action.questionId);
        if (mine && !(savedOwned && sameOwned(mine, savedOwned))) return each;
        return mapCards(each, (card) =>
          card.kind === "question" && card.questionId === action.questionId
            ? { ...card, question: action.question }
            : card,
        );
      };
      return {
        ...state,
        saved: read(state.saved),
        past: state.past.map(read),
        present: read(state.present),
        future: state.future.map(read),
      };
    }
    case "duplicate-card": {
      const card = draft.cards.find((candidate) => candidate.id === action.id);
      if (!card) return state;
      const box = placed(draft, card.tabId, { w: card.w, h: card.h }, action.at);
      const copy: DraftCard = { ...structuredClone(card), id: action.newId, ...box };
      const next = { ...draft, cards: [...draft.cards, copy] };
      // What waits to be wired on the card waits on its copy too.
      const awaited = Object.entries(draft.awaited ?? {}).map(([id, each]) => {
        const waits = each.cards.find((waiting) => waiting.id === card.id);
        const cards = waits ? [...each.cards, { ...waits, id: action.newId }] : each.cards;
        return [id, { ...each, cards }];
      });
      return step(state, draft.awaited ? { ...next, awaited: Object.fromEntries(awaited) } : next);
    }
    case "step-card": {
      const card = draft.cards.find((candidate) => candidate.id === action.id);
      if (!card) return state;
      const tab = onTab(draft, card.tabId);
      const moved = stepInReadingOrder(tab, action.id, action.step, state.packed);
      if (!moved) return state;
      const boxes = new Map(moved.map((each) => [each.id, each]));
      return step(
        state,
        mapCards(draft, (each) => {
          const box = boxes.get(each.id);
          return box ? { ...each, x: box.x, y: box.y, w: box.w, h: box.h } : each;
        }),
      );
    }
    case "remove-card":
      return step(state, { ...draft, cards: draft.cards.filter((card) => card.id !== action.id) });
    case "restore-card": {
      if (draft.cards.some((card) => card.id === action.card.id)) return state;
      const tabId =
        draft.tabs.length === 0
          ? null
          : draft.tabs.some((tab) => tab.id === action.card.tabId)
            ? action.card.tabId
            : (draft.tabs[0]?.id ?? null);
      const others = onTab(draft, tabId);
      const taken = others.some((card) => overlaps(card, action.card));
      const box = taken
        ? placed(draft, tabId, { w: action.card.w, h: action.card.h })
        : { x: action.card.x, y: action.card.y, w: action.card.w, h: action.card.h };
      const cards = [...draft.cards];
      cards.splice(Math.min(action.index, cards.length), 0, { ...action.card, tabId, ...box });
      return step(state, { ...draft, cards });
    }
    case "add-tab": {
      if (draft.tabs.length === 0) {
        // The cards so far go on a first tab, so the new one starts empty.
        const first = { id: newId(), name: action.firstName };
        return step(state, {
          ...draft,
          tabs: [first, { id: action.id, name: action.name }],
          cards: draft.cards.map((card) => ({ ...card, tabId: first.id })),
        });
      }
      return step(state, { ...draft, tabs: [...draft.tabs, { id: action.id, name: action.name }] });
    }
    case "rename-tab": {
      const name = action.name.trim();
      if (name === "") return state;
      return step(state, {
        ...draft,
        tabs: draft.tabs.map((tab) => (tab.id === action.id ? { ...tab, name } : tab)),
      });
    }
    case "move-tab":
      return step(state, { ...draft, tabs: moved(draft.tabs, action.id, action.to) });
    case "remove-tab": {
      const tabs = draft.tabs.filter((tab) => tab.id !== action.id);
      if (tabs.length === draft.tabs.length) return state;
      const leaving = draft.cards.filter((card) => card.tabId === action.id);
      const staying = draft.cards.filter((card) => card.tabId !== action.id);
      if (tabs.length === 0) {
        // The last tab goes, not what is on it: the dashboard is left without tabs.
        return step(state, {
          ...draft,
          tabs: [],
          cards: draft.cards.map((card) => ({ ...card, tabId: null })),
        });
      }
      const destination = action.destination;
      if (destination === null || !tabs.some((tab) => tab.id === destination)) {
        return step(state, { ...draft, tabs, cards: staying });
      }
      // Its cards go under the destination's, keeping their arrangement.
      const top = staying
        .filter((card) => card.tabId === destination)
        .reduce((bottom, card) => Math.max(bottom, card.y + card.h), 0);
      const offset = leaving.reduce(
        (least, card) => Math.min(least, card.y),
        Number.POSITIVE_INFINITY,
      );
      const arriving = leaving.map((card) => ({
        ...card,
        tabId: destination,
        y: top + card.y - (Number.isFinite(offset) ? offset : 0),
      }));
      return step(state, { ...draft, tabs, cards: [...staying, ...arriving] });
    }
    case "add-parameter": {
      const cards = mapCards(draft, (card) => {
        const target = action.wiring.get(card.id);
        if (card.kind !== "question" || !target) return card;
        return { ...card, wiring: [...card.wiring, { parameterId: action.parameter.id, target }] };
      }).cards;
      const parameters = [...draft.parameters, cleanParameter(action.parameter)];
      return step(
        state,
        awaiting({ ...draft, parameters, cards }, action.parameter.id, action.awaited),
      );
    }
    case "change-parameter": {
      const next = changeFilter(draft, action.id, action.change);
      // Accepting a default as it is changes nothing, and is no step of undo.
      if (sameExpr(next.parameters, draft.parameters)) return state;
      return step(
        state,
        next,
        action.merge === undefined ? undefined : `parameter:${action.id}:${action.merge}`,
      );
    }
    case "filter-column": {
      const changed = changeFilter(draft, action.id, action.change);
      const aside = changed.setAside?.[action.id];
      const forgotten =
        aside && !action.keepsList
          ? { setAside: { ...changed.setAside, [action.id]: { ...aside, list: undefined } } }
          : {};
      const wired = mapCards({ ...changed, ...forgotten }, (card) =>
        card.kind !== "question" || action.leaves?.has(card.id)
          ? card
          : rewired(card, action.id, action.wiring.get(card.id) ?? null),
      );
      const next = awaiting(wired, action.id, action.awaited);
      return sameDraft(next, draft) ? state : step(state, next);
    }
    case "card-read": {
      const read = (each: DashboardDraft) => arrived(each, action.card);
      return {
        ...state,
        past: state.past.map(read),
        present: read(state.present),
        future: state.future.map(read),
      };
    }
    case "wire": {
      const next = mapCards(draft, (card) => {
        if (card.id !== action.cardId || card.kind !== "question") return card;
        return rewired(card, action.parameterId, action.target, action.from);
      });
      return sameDraft(next, draft) ? state : step(state, next);
    }
    case "move-parameter":
      return step(state, { ...draft, parameters: moved(draft.parameters, action.id, action.to) });
    case "remove-parameter":
      return step(state, {
        ...draft,
        parameters: draft.parameters.filter((parameter) => parameter.id !== action.id),
        cards: mapCards(draft, (card) =>
          card.kind === "question"
            ? { ...card, wiring: card.wiring.filter((wire) => wire.parameterId !== action.id) }
            : card,
        ).cards,
      });
    case "rename": {
      if (action.name === draft.name) return state;
      return step(
        state,
        { ...draft, name: action.name },
        action.merge === undefined ? undefined : `name:${action.merge}`,
      );
    }
    case "describe": {
      const { name = draft.name, description, creatingIn = draft.creatingIn, merge } = action;
      if (
        name === draft.name &&
        description === draft.description &&
        creatingIn === draft.creatingIn
      )
        return state;
      return step(
        state,
        { ...draft, name, description, ...(creatingIn === undefined ? {} : { creatingIn }) },
        merge === undefined ? undefined : `description:${merge}`,
      );
    }
    case "undo": {
      const previous = state.past[state.past.length - 1];
      if (previous === undefined) return state;
      return {
        ...state,
        past: state.past.slice(0, -1),
        present: previous,
        future: [...state.future, state.present],
        merging: null,
      };
    }
    case "redo": {
      const next = state.future[state.future.length - 1];
      if (next === undefined) return state;
      return {
        ...state,
        past: [...state.past, state.present],
        present: next,
        future: state.future.slice(0, -1),
        merging: null,
      };
    }
    case "saved": {
      const sent = action.sent;
      if (sent === undefined || sameDraft(state.present, sent))
        return initialEditor(action.dashboard);
      // What is left unsaved is the person's own: the save finished the draft.
      const { state: next, replaced } = carriedOnto(state, action.dashboard, sent);
      return { ...next, fromDraft: null, ...(replaced.length > 0 ? { replaced } : {}) };
    }
    case "rebase": {
      const { state: next, replaced } = carriedOnto(state, action.dashboard, state.saved);
      return { ...next, packed: state.packed && packedDraft(next.present), replaced };
    }
    case "discard":
      return action.dashboard
        ? initialEditor(action.dashboard)
        : { ...state, past: [], present: state.saved, future: [], merging: null, fromDraft: null };
  }
}

/**
 * A card with a filter wired to `target` in place of the wire to `from`, or
 * of every wire the filter has there; unwired for null. The new wire stands
 * where the first it replaces did, so a card wired as before is not changed,
 * and never beside another to the same target.
 */
function rewired(
  card: QuestionCard,
  parameterId: string,
  target: ParameterTarget | null,
  from?: ParameterTarget,
): QuestionCard {
  const goes = (wire: CardWiring) =>
    wire.parameterId === parameterId && (from === undefined || sameTarget(wire.target, from));
  const doubles = (wire: CardWiring) =>
    wire.parameterId === parameterId && target !== null && sameTarget(wire.target, target);
  const at = card.wiring.findIndex(goes);
  if (at === -1 && target === null) return card;
  const before = card.wiring.slice(0, at === -1 ? undefined : at);
  const after = at === -1 ? [] : card.wiring.slice(at);
  const stays = (wire: CardWiring) => !goes(wire) && !doubles(wire);
  const wire = target === null ? [] : [{ parameterId, target }];
  return { ...card, wiring: [...before.filter(stays), ...wire, ...after.filter(stays)] };
}

/** The draft with the cards a filter awaits; none takes back what it awaited. */
function awaiting(draft: DashboardDraft, parameterId: string, awaited?: Awaited): DashboardDraft {
  const { awaited: before, ...rest } = draft;
  const { [parameterId]: _own, ...others } = before ?? {};
  const next = awaited?.cards.length ? { ...others, [parameterId]: awaited } : others;
  return Object.keys(next).length > 0 ? { ...rest, awaited: next } : rest;
}

/** The draft with each filter that waits for a card wired there, now that its question is read. */
function arrived(draft: DashboardDraft, read: FilterCard): DashboardDraft {
  return awaitedCards(draft)
    .filter(({ card }) => card.id === read.id && card.questionId === read.question?.id)
    .reduce((next, { parameterId }) => {
      const parameter = draft.parameters.find((each) => each.id === parameterId);
      const awaited = next.awaited?.[parameterId];
      if (!parameter || !awaited) return next;
      const target = targetOn(awaited, read, parameter) ?? null;
      const wired = read.targets
        ? mapCards(next, (card) =>
            card.id === read.id && card.kind === "question"
              ? rewired(card, parameterId, target)
              : card,
          )
        : next;
      const cards = awaited.cards.filter((each) => each.id !== read.id);
      return awaiting(wired, parameterId, { ...awaited, cards });
    }, draft);
}

/** Whether two drafts of one of the dashboard's own questions are the same, whatever revision each was read at. */
function sameOwned(a: OwnedQuestion, b: OwnedQuestion): boolean {
  const { revision: _a, ...left } = a;
  const { revision: _b, ...right } = b;
  return sameExpr(left, right);
}

/** Overrides without the ones put back to the question's own. */
function cleanOverrides(overrides: CardOverrides): CardOverrides {
  const next: CardOverrides = {};
  const title = overrides.title?.trim();
  if (title) next.title = title;
  if (overrides.visualization) next.visualization = overrides.visualization;
  return next;
}

/**
 * The draft with a filter changed. A setting the filter's comparison does
 * not use (choices read from the data, several values) is set aside, and
 * is the filter's again when a comparison uses it, so a comparison changed
 * away and back loses nothing. A list of its own left for another source is
 * set aside too, for the settings to offer when a list is chosen again. A
 * filter of another type takes other values: it keeps its name, its address
 * and whether it must have one, and nothing is set aside of what it asked.
 */
export function changeFilter(
  draft: DashboardDraft,
  id: string,
  change: FilterChange,
): DashboardDraft {
  const { [id]: before, ...setAside } = draft.setAside ?? {};
  const parameters = draft.parameters.map((parameter) => {
    if (parameter.id !== id) return parameter;
    const { name, slug, type, required } = parameter;
    const same = (change.type ?? type) === type;
    const { list: left, ...unasked } = (same && before) || {};
    const whole: Parameter = same
      ? { ...unasked, ...parameter, ...change }
      : { id, name, slug, type, required, ...change };
    const next = cleanParameter(whole);
    const list = same ? (ownList(parameter) ?? left) : undefined;
    const unused: SetAside = {
      ...(whole.values && !next.values ? { values: whole.values } : {}),
      ...(whole.multiple && !next.multiple ? { multiple: true } : {}),
      ...(list && next.values?.source !== "list" ? { list } : {}),
    };
    if (Object.keys(unused).length > 0) setAside[id] = unused;
    return next;
  });
  const { setAside: _setAside, ...rest } = draft;
  return Object.keys(setAside).length > 0
    ? { ...rest, parameters, setAside }
    : { ...rest, parameters };
}

/** A filter's own list; undefined when it has none, or nothing in it to keep. */
function ownList({ values }: Parameter): Parameter["values"] {
  return values?.source === "list" && values.options.length > 0 ? values : undefined;
}

/** A parameter without settings given as nothing. */
function cleanParameter(parameter: Parameter): Parameter {
  const next = controlParameter(parameter);
  if (next.default === undefined || next.default === null) delete next.default;
  if (!next.multiple) delete next.multiple;
  if (!next.required) delete next.required;
  if (next.operator === undefined) delete next.operator;
  if (next.values === undefined) delete next.values;
  return next;
}

/** A list with one entry, by id, moved to an index. */
function moved<T extends { id: string }>(list: readonly T[], id: string, to: number): T[] {
  const from = list.findIndex((entry) => entry.id === id);
  if (from === -1) return [...list];
  const next = [...list];
  const [entry] = next.splice(from, 1);
  if (entry === undefined) return [...list];
  next.splice(Math.min(Math.max(0, to), next.length), 0, entry);
  return next;
}

/**
 * The editor on `dashboard` as saved: every draft of its history, and the
 * present one, with the changes made since `base` put on top of it.
 */
function carriedOnto(
  state: EditorState,
  dashboard: DashboardRead,
  base: DashboardDraft,
): { state: EditorState; replaced: ReplacedThing[] } {
  const saved = draftOf(dashboard);
  const onto = (draft: DashboardDraft) => mergeDrafts(base, draft, saved).draft;
  const present = mergeDrafts(base, state.present, saved);
  return {
    state: {
      ...state,
      saved,
      revision: dashboard.revision,
      past: state.past.map(onto),
      present: present.draft,
      future: state.future.map(onto),
      merging: null,
    },
    replaced: present.replaced,
  };
}

/** The tabs a draft has, for a tab removal's choice of where its cards go. */
export function otherTabs(draft: DashboardDraft, id: string): Tab[] {
  return draft.tabs.filter((tab) => tab.id !== id);
}
