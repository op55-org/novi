import type { Card, Dashboard } from "@novi/core";
import { describe, expect, it } from "vitest";
import {
  type DashboardDraft,
  documentOf,
  draftOf,
} from "../../src/features/dashboards/document.ts";
import {
  type EditorAction,
  type EditorState,
  editorReducer,
  initialEditor,
  isDirty,
} from "../../src/features/dashboards/editor.ts";
import { mergeDrafts } from "../../src/features/dashboards/merge.ts";
import { columnTarget, dashboard, parameter, questionCard, shown, textCard } from "./fixtures.ts";

/**
 * Someone else saved while I edited, and I keep my changes on top of
 * theirs: what each of us changed survives, property by property; order is
 * a property of a list; a property we both changed is mine and is said;
 * and undo after the merge takes back only my own steps.
 */

const run = (state: EditorState, ...actions: EditorAction[]) =>
  actions.reduce(editorReducer, state);

const status = parameter("Status", "text", { id: "status" });
const channel = parameter("Channel", "text", { id: "channel" });
const TAB_A = "0193b000-0000-7000-8000-0000000f00a1";
const TAB_B = "0193b000-0000-7000-8000-0000000f00a2";
const TAB_C = "0193b000-0000-7000-8000-0000000f00a3";
const ORDERS = "0193b000-0000-7000-8000-0000000f0001";
const REVENUE = "0193b000-0000-7000-8000-0000000f0002";
const NOTE = "0193b000-0000-7000-8000-0000000f0003";
const TOP = "0193b000-0000-7000-8000-0000000f0004";
const LINK = "0193b000-0000-7000-8000-0000000f0005";

/** A dashboard of three tabs, laid out with a gap so nothing is packed up after a move. */
function board(): Dashboard {
  const cards: Card[] = [
    questionCard(
      shown("Orders"),
      { x: 0, y: 0, w: 6, h: 4, tabId: TAB_A },
      { id: ORDERS, wiring: [{ parameterId: status.id, target: columnTarget("status") }] },
    ),
    questionCard(shown("Revenue"), { x: 6, y: 0, w: 6, h: 4, tabId: TAB_A }, { id: REVENUE }),
    textCard("Hello", { x: 0, y: 10, w: 12, h: 3, tabId: TAB_A }, NOTE),
    {
      id: TOP,
      tabId: TAB_A,
      x: 12,
      y: 0,
      w: 12,
      h: 1,
      kind: "heading",
      text: "Top",
    },
    {
      id: LINK,
      tabId: TAB_B,
      x: 0,
      y: 0,
      w: 8,
      h: 2,
      kind: "link",
      url: "https://example.com/",
      title: "Example",
    },
  ];
  return dashboard({
    parameters: [status, channel],
    tabs: [
      { id: TAB_A, name: "Sales" },
      { id: TAB_B, name: "Finance" },
      { id: TAB_C, name: "People" },
    ],
    cards,
  });
}

/** Their save: the dashboard as their editor left it, at the next revision. */
function saved(base: Dashboard, draft: DashboardDraft): Dashboard {
  return {
    ...base,
    revision: base.revision + 1,
    name: draft.name,
    description: draft.description,
    parameters: draft.parameters,
    tabs: draft.tabs,
    cards: draft.cards as Card[],
  };
}

/** My editor and theirs from one board; `keep` puts mine on top of theirs. */
function both(mine: EditorAction[], theirs: EditorAction[]) {
  const base = board();
  const my = run(initialEditor(base), ...mine);
  const their = run(initialEditor(base), ...theirs);
  const merged = run(my, { type: "rebase", dashboard: saved(base, their.present) });
  return { base, my, their, merged };
}

const card = (draft: DashboardDraft, id: string) => draft.cards.find((each) => each.id === id);

describe("keeping my changes on top of theirs", () => {
  it("keeps every column a filter is wired to on one card", () => {
    const wires = [columnTarget("status"), columnTarget("channel")].map((target) => ({
      parameterId: status.id,
      target,
    }));
    const base = board();
    base.cards = base.cards.map((each) =>
      each.id === ORDERS && each.kind === "question" ? { ...each, wiring: wires } : each,
    );
    const mine = run(initialEditor(base), {
      type: "wire",
      parameterId: status.id,
      cardId: ORDERS,
      from: columnTarget("channel"),
      target: columnTarget("region"),
    });
    const theirs = run(initialEditor(base), { type: "rename", name: "Theirs" });
    const { present } = run(mine, { type: "rebase", dashboard: saved(base, theirs.present) });
    expect(present.name).toBe("Theirs");
    expect(card(present, ORDERS)).toMatchObject({
      wiring: [wires[0], { parameterId: status.id, target: columnTarget("region") }],
    });
  });

  it("keeps my order of the tabs when only I reordered them, and theirs when only they did", () => {
    const mineMoved = both(
      [{ type: "move-tab", id: TAB_C, to: 0 }],
      [{ type: "add-tab", id: "0193b000-0000-7000-8000-0000000f00a4", name: "Ops", firstName: "" }],
    );
    // Their new tab follows the one it followed in theirs.
    expect(mineMoved.merged.present.tabs.map((tab) => tab.name)).toEqual([
      "People",
      "Ops",
      "Sales",
      "Finance",
    ]);

    const theirsMoved = both(
      [{ type: "add-tab", id: "0193b000-0000-7000-8000-0000000f00a5", name: "Ops", firstName: "" }],
      [{ type: "move-tab", id: TAB_A, to: 2 }],
    );
    expect(theirsMoved.merged.present.tabs.map((tab) => tab.name)).toEqual([
      "Finance",
      "People",
      "Ops",
      "Sales",
    ]);
  });

  it("puts their new entries after the neighbour they followed in my order", () => {
    const { merged } = both(
      [{ type: "move-tab", id: TAB_A, to: 2 }],
      [
        {
          type: "add-tab",
          id: "0193b000-0000-7000-8000-0000000f00a6",
          name: "After sales",
          firstName: "",
        },
        { type: "move-tab", id: "0193b000-0000-7000-8000-0000000f00a6", to: 1 },
      ],
    );
    expect(merged.present.tabs.map((tab) => tab.name)).toEqual([
      "Finance",
      "People",
      "Sales",
      "After sales",
    ]);
  });

  it("keeps mine where we both changed one thing, and says which of theirs it replaced", () => {
    const { merged } = both(
      [
        { type: "rename", name: "Mine" },
        { type: "change-card", id: NOTE, change: { kind: "text", text: "Mine" } },
        { type: "move-tab", id: TAB_C, to: 0 },
      ],
      [
        { type: "rename", name: "Theirs" },
        { type: "change-card", id: NOTE, change: { kind: "text", text: "Theirs" } },
        { type: "change-parameter", id: status.id, change: { name: "State" } },
        { type: "move-tab", id: TAB_B, to: 0 },
      ],
    );
    expect(merged.present.name).toBe("Mine");
    expect(card(merged.present, NOTE)).toMatchObject({ text: "Mine" });
    expect(merged.present.parameters.find((each) => each.id === status.id)?.name).toBe("State");
    expect(merged.present.tabs.map((tab) => tab.name)).toEqual(["People", "Sales", "Finance"]);
    expect(merged.replaced).toHaveLength(3);
    expect(merged.replaced).toEqual(
      expect.arrayContaining([
        { kind: "card", label: "Mine" },
        { kind: "order", of: "tabs" },
        { kind: "name" },
      ]),
    );
  });

  it("keeps a filter they removed that my new wire uses, and says so", () => {
    const { merged } = both(
      [
        {
          type: "wire",
          parameterId: channel.id,
          cardId: REVENUE,
          target: columnTarget("channel"),
        },
      ],
      [{ type: "remove-parameter", id: channel.id }],
    );
    expect(merged.present.parameters.map((each) => each.id)).toEqual([status.id, channel.id]);
    expect(card(merged.present, REVENUE)).toMatchObject({
      wiring: [{ parameterId: channel.id }],
    });
    expect(merged.replaced).toEqual([{ kind: "filter", label: "Channel" }]);
  });

  it("undoes only my own steps after the merge, never theirs", () => {
    const { merged, their } = both(
      [
        { type: "rename", name: "Mine" },
        { type: "layout", boxes: [{ id: NOTE, x: 12, y: 20, w: 12, h: 3 }] },
      ],
      [{ type: "change-card", id: NOTE, change: { kind: "text", text: "Theirs" } }],
    );
    const once = run(merged, { type: "undo" });
    expect(card(once.present, NOTE)).toMatchObject({ x: 0, y: 10, text: "Theirs" });
    expect(once.present.name).toBe("Mine");
    const twice = run(once, { type: "undo" });
    expect(documentOf(twice.present, 1)).toEqual(documentOf(their.present, 1));
    // Nothing of mine is left to save, and their save is the one the next save builds on.
    expect(isDirty(twice)).toBe(false);
    expect(twice.revision).toBe(2);
    const back = run(twice, { type: "redo" }, { type: "redo" });
    expect(back.present.name).toBe("Mine");
    expect(card(back.present, NOTE)).toMatchObject({ x: 12, y: 20, text: "Theirs" });
  });
});

/**
 * Edits that each change named properties of the board, and read them
 * back. Two edits whose properties differ are what the property below
 * pairs.
 */
interface Edit {
  name: string;
  action: EditorAction;
  touches: string[];
  read: (draft: DashboardDraft) => unknown;
}

const NEW_TEXT = "0193b000-0000-7000-8000-0000000f0099";
const NEW_FILTER = "region";
const cardKeys = (id: string) => [`place:${id}`, `size:${id}`, `content:${id}`, `card:${id}`];
const box = (draft: DashboardDraft, id: string) => {
  const found = card(draft, id);
  return found ? { tabId: found.tabId, x: found.x, y: found.y } : null;
};

function edits(): Edit[] {
  const list: Edit[] = [
    {
      name: "rename the dashboard",
      action: { type: "rename", name: "Renamed" },
      touches: ["name"],
      read: (draft) => draft.name,
    },
    {
      name: "add a filter",
      action: {
        type: "add-parameter",
        parameter: parameter("Region", "text", { id: NEW_FILTER }),
        wiring: new Map(),
      },
      touches: ["filter:region"],
      read: (draft) => draft.parameters.some((each) => each.id === NEW_FILTER),
    },
    {
      name: "add a text",
      action: {
        type: "add-card",
        id: NEW_TEXT,
        tabId: TAB_C,
        card: { kind: "text", text: "New" },
        size: { w: 6, h: 2 },
      },
      touches: [`card:${NEW_TEXT}`],
      read: (draft) => card(draft, NEW_TEXT) !== undefined,
    },
    {
      name: "move a tab",
      action: { type: "move-tab", id: TAB_B, to: 0 },
      touches: ["order:tabs"],
      read: (draft) =>
        draft.tabs.map((tab) => tab.id).filter((id) => [TAB_A, TAB_B, TAB_C].includes(id)),
    },
    {
      name: "move a filter",
      action: { type: "move-parameter", id: channel.id, to: 0 },
      touches: ["order:filters"],
      read: (draft) =>
        draft.parameters
          .map((each) => each.id)
          .filter((id) => id === status.id || id === channel.id),
    },
    {
      name: "rename a tab",
      action: { type: "rename-tab", id: TAB_B, name: "Money" },
      touches: [`tab:${TAB_B}`],
      read: (draft) => draft.tabs.find((tab) => tab.id === TAB_B)?.name,
    },
    {
      name: "rename a filter",
      action: { type: "change-parameter", id: status.id, change: { name: "State" } },
      touches: ["filter-name:status"],
      read: (draft) => draft.parameters.find((each) => each.id === status.id)?.name,
    },
    {
      name: "change a filter's condition",
      action: { type: "change-parameter", id: status.id, change: { operator: "contains" } },
      touches: ["filter-operator:status"],
      read: (draft) => draft.parameters.find((each) => each.id === status.id)?.operator,
    },
    {
      name: "remove a filter",
      action: { type: "remove-parameter", id: channel.id },
      touches: ["filter:channel", "order:filters", "wire:channel"],
      read: (draft) => draft.parameters.some((each) => each.id === channel.id),
    },
    {
      name: "wire a card",
      action: {
        type: "wire",
        parameterId: channel.id,
        cardId: ORDERS,
        target: columnTarget("channel"),
      },
      touches: [`wire:${ORDERS}:channel`, "wire:channel"],
      read: (draft) => {
        const found = card(draft, ORDERS);
        return found?.kind === "question"
          ? found.wiring.find((wire) => wire.parameterId === channel.id)
          : null;
      },
    },
    {
      name: "unwire a card",
      action: { type: "wire", parameterId: status.id, cardId: ORDERS, target: null },
      touches: [`wire:${ORDERS}:status`],
      read: (draft) => {
        const found = card(draft, ORDERS);
        return found?.kind === "question"
          ? found.wiring.some((wire) => wire.parameterId === status.id)
          : null;
      },
    },
    {
      name: "change a title",
      action: {
        type: "change-card",
        id: REVENUE,
        change: { kind: "overrides", overrides: { title: "Money in" } },
      },
      touches: [`title:${REVENUE}`],
      read: (draft) => {
        const found = card(draft, REVENUE);
        return found?.kind === "question" ? found.overrides.title : null;
      },
    },
    {
      name: "change a drawing",
      action: {
        type: "change-card",
        id: REVENUE,
        change: { kind: "overrides", overrides: { visualization: { type: "line", settings: {} } } },
      },
      touches: [`drawing:${REVENUE}`],
      read: (draft) => {
        const found = card(draft, REVENUE);
        return found?.kind === "question" ? found.overrides.visualization : null;
      },
    },
    {
      name: "change a heading",
      action: { type: "change-card", id: TOP, change: { kind: "text", text: "Summary" } },
      touches: [`content:${TOP}`],
      read: (draft) => {
        const found = card(draft, TOP);
        return found?.kind === "heading" ? found.text : null;
      },
    },
    {
      name: "change a link",
      action: {
        type: "change-card",
        id: LINK,
        change: { kind: "link", url: "https://example.org/", title: "Other" },
      },
      touches: [`content:${LINK}`],
      read: (draft) => {
        const found = card(draft, LINK);
        return found?.kind === "link" ? [found.url, found.title] : null;
      },
    },
    {
      name: "remove a card",
      action: { type: "remove-card", id: LINK },
      touches: cardKeys(LINK),
      read: (draft) => card(draft, LINK) !== undefined,
    },
  ];
  // Moving and resizing each card, far from the others so nothing overlaps.
  [ORDERS, REVENUE, NOTE, TOP].forEach((id, index) => {
    const start = card(initialEditor(board()).present, id);
    if (!start) return;
    list.push(
      {
        name: `move ${id}`,
        action: {
          type: "layout",
          boxes: [{ id, x: 0, y: 100 + index * 20, w: start.w, h: start.h }],
        },
        touches: [`place:${id}`],
        read: (draft) => box(draft, id),
      },
      {
        name: `resize ${id}`,
        action: {
          type: "layout",
          boxes: [{ id, x: start.x, y: start.y, w: start.w, h: start.h + 1 }],
        },
        touches: [`size:${id}`],
        read: (draft) => {
          const found = card(draft, id);
          return found ? [found.w, found.h] : null;
        },
      },
    );
    list.push({
      name: `text of ${id}`,
      action: { type: "change-card", id, change: { kind: "text", text: `New ${index}` } },
      touches: [`content:${id}`],
      read: (draft) => {
        const found = card(draft, id);
        return found?.kind === "text" || found?.kind === "heading" ? found.text : null;
      },
    });
  });
  return list;
}

/** Whether two edits change different properties: none they touch is the same, nor one inside the other. */
function apart(a: Edit, b: Edit): boolean {
  return a.touches.every((one) =>
    b.touches.every(
      (other) => one !== other && !one.startsWith(`${other}:`) && !other.startsWith(`${one}:`),
    ),
  );
}

/** A repeatable choice of numbers, so a failure can be run again. */
function random(seed: number) {
  let state = seed;
  return (below: number) => {
    state = (state * 1103515245 + 12345) % 2 ** 31;
    return state % below;
  };
}

describe("merging, for any edits", () => {
  it("keeps both of any two edits to different properties", () => {
    const list = edits();
    let pairs = 0;
    for (const mine of list) {
      for (const theirs of list) {
        if (!apart(mine, theirs)) continue;
        pairs += 1;
        const { my, their, merged } = both([mine.action], [theirs.action]);
        const label = `mine: ${mine.name}; theirs: ${theirs.name}`;
        expect(mine.read(merged.present), label).toEqual(mine.read(my.present));
        expect(theirs.read(merged.present), label).toEqual(theirs.read(their.present));
        expect(merged.replaced, label).toEqual([]);
      }
    }
    expect(pairs).toBeGreaterThan(300);
  });

  it("never drops a change of theirs from a save after any number of undos", () => {
    const list = edits();
    for (let seed = 1; seed <= 60; seed++) {
      const pick = random(seed);
      const mine: Edit[] = [];
      const theirs: Edit[] = [];
      for (let tries = 0; tries < 50 && (mine.length < 3 || theirs.length < 3); tries++) {
        const edit = list[pick(list.length)];
        if (!edit || [...mine, ...theirs].some((other) => !apart(edit, other))) continue;
        if (mine.length < 3) mine.push(edit);
        else theirs.push(edit);
      }
      const { base, merged, their } = both(
        mine.map((edit) => edit.action),
        theirs.map((edit) => edit.action),
      );
      const start = initialEditor(base);
      let state = merged;
      for (let undone = 0; undone <= mine.length; undone++) {
        const label = `seed ${seed}, ${undone} undone: mine ${mine.map((e) => e.name).join(", ")}; theirs ${theirs.map((e) => e.name).join(", ")}`;
        for (const edit of theirs) {
          expect(edit.read(state.present), label).toEqual(edit.read(their.present));
        }
        mine.forEach((edit, index) => {
          const kept = index < mine.length - undone;
          const expected = kept
            ? edit.read(run(start, ...mine.map((each) => each.action)).present)
            : edit.read(start.present);
          expect(edit.read(state.present), `${label}; ${edit.name}`).toEqual(expected);
        });
        state = run(state, { type: "undo" });
      }
    }
  });
});

describe("the dashboard's own questions, merged", () => {
  const OWNED = "0193b000-0000-7000-8000-0000000f0101";
  const query = (table: string) => ({
    type: "structured" as const,
    version: 1 as const,
    datasourceId: "0193b000-0000-7000-8000-0000000000d1",
    source: { type: "table" as const, schema: null, table },
    stages: [{}],
  });
  const base = draftOf(
    dashboard({
      cards: [questionCard(shown("Weekly"), { x: 0, y: 0, w: 6, h: 4 }, { questionId: OWNED })],
      questions: [
        {
          id: OWNED,
          name: "Weekly",
          description: null,
          query: query("orders"),
          visualization: { type: "auto", settings: {} },
          revision: 2,
        },
      ],
    }),
  );
  const withQuestion = (change: Partial<DashboardDraft["questions"][number]>): DashboardDraft => ({
    ...base,
    questions: base.questions.map((question) => ({ ...question, ...change })),
  });

  it("keeps each of our changes to one question, at the revision theirs has", () => {
    const merged = mergeDrafts(
      base,
      withQuestion({ name: "Mine" }),
      withQuestion({ query: query("customers"), revision: 3 }),
    );
    expect(merged.draft.questions).toEqual([
      { ...base.questions[0], name: "Mine", query: query("customers"), revision: 3 },
    ]);
    expect(merged.replaced).toEqual([]);
  });

  it("keeps mine where we both changed one property, and says so", () => {
    const merged = mergeDrafts(
      base,
      withQuestion({ name: "Mine" }),
      withQuestion({ name: "Theirs", revision: 3 }),
    );
    expect(merged.draft.questions[0]).toMatchObject({ name: "Mine", revision: 3 });
    expect(merged.replaced).toEqual([{ kind: "card", label: "Mine" }]);
  });

  it("takes a card and its own question as one thing, for every pairing of our edits, as the save reads it", () => {
    type Edit = "untouched" | "card" | "question" | "removed";
    const EDITS: Edit[] = ["untouched", "card", "question", "removed"];
    const NEW_CARD = "0193b000-0000-7000-8000-0000000f0201";
    const NEW_QUESTION = "0193b000-0000-7000-8000-0000000f0202";
    const [card] = base.cards;
    const [question] = base.questions;
    if (card?.kind !== "question" || !question) throw new Error("The board has no card.");
    /** What one side did: mine and theirs change other properties, so only a removal conflicts. */
    const edited = (edit: Edit, side: "mine" | "theirs"): DashboardDraft => {
      switch (edit) {
        case "untouched":
          return base;
        case "card":
          return {
            ...base,
            cards: [
              side === "mine" ? { ...card, overrides: { title: "My weekly" } } : { ...card, x: 6 },
            ],
          };
        case "question":
          return {
            ...base,
            questions: [
              side === "mine"
                ? { ...question, query: { ...query("orders"), stages: [{ limit: 10 }] } }
                : { ...question, name: "Their weekly", revision: 3 },
            ],
          };
        case "removed":
          // My draft keeps the question for Undo; their save put it in the trash.
          return side === "mine" ? { ...base, cards: [] } : { ...base, cards: [], questions: [] };
      }
    };
    /** A side that also added a card with a question of its own. */
    const adding = (draft: DashboardDraft): DashboardDraft => ({
      ...draft,
      cards: [
        ...draft.cards,
        { ...card, id: NEW_CARD, questionId: NEW_QUESTION, y: 8, overrides: {}, wiring: [] },
      ],
      questions: [...draft.questions, { ...question, id: NEW_QUESTION, name: "New" }],
    });

    for (const mine of EDITS) {
      for (const theirs of EDITS) {
        for (const adder of ["nobody", "mine", "theirs"] as const) {
          const name = `mine ${mine}, theirs ${theirs}, added by ${adder}`;
          const myDraft = adder === "mine" ? adding(edited(mine, "mine")) : edited(mine, "mine");
          const theirDraft =
            adder === "theirs" ? adding(edited(theirs, "theirs")) : edited(theirs, "theirs");
          const merged = mergeDrafts(base, myDraft, theirDraft);
          const saved = documentOf(merged.draft, 9);
          const savedCard = saved.cards.find((each) => each.id === card.id);
          const savedQuestion = saved.questions?.find((each) => each.id === OWNED);

          // Kept whole or gone whole: never a card without its question, nor the other way.
          expect.soft(savedQuestion !== undefined, name).toBe(savedCard !== undefined);
          // A removal against a change is one conflict about one thing: mine wins, and it is said.
          const removal = mine === "removed" || theirs === "removed";
          const changed =
            (mine !== "untouched" && mine !== "removed") ||
            (theirs !== "untouched" && theirs !== "removed");
          const kept =
            mine === "removed" ? false : theirs === "removed" ? mine !== "untouched" : true;
          expect.soft(savedCard !== undefined, name).toBe(kept);
          const said = removal && changed && !(mine === "removed" && theirs === "removed");
          expect
            .soft(merged.replaced, name)
            .toEqual(said ? [{ kind: "card", label: expect.any(String) }] : []);

          if (savedCard?.kind === "question" && savedQuestion) {
            // Each of our changes is in what is saved: mine, and theirs unless they removed it.
            expect(savedCard.overrides?.title, name).toBe(
              mine === "card" ? "My weekly" : undefined,
            );
            expect(savedCard.x, name).toBe(theirs === "card" ? 6 : 0);
            expect(
              savedQuestion.query.type === "structured" && savedQuestion.query.stages,
              name,
            ).toEqual(mine === "question" ? [{ limit: 10 }] : [{}]);
            expect(savedQuestion.name, name).toBe(
              theirs === "question" ? "Their weekly" : "Weekly",
            );
          }
          // A card added on either side is saved with its question.
          const added = adder !== "nobody";
          expect(
            saved.cards.some((each) => each.id === NEW_CARD),
            name,
          ).toBe(added);
          expect(saved.questions?.some((each) => each.id === NEW_QUESTION) ?? false, name).toBe(
            added,
          );
        }
      }
    }
  });

  it("drops one they took off the dashboard, unless my card still shows it", () => {
    const theirs: DashboardDraft = { ...base, cards: [], questions: [] };
    expect(mergeDrafts(base, base, theirs).draft.questions).toEqual([]);
    const moved = {
      ...base,
      cards: base.cards.map((each) => ({ ...each, x: 6 })),
    };
    const kept = mergeDrafts(base, moved, theirs);
    expect(kept.draft.cards).toHaveLength(1);
    expect(kept.draft.questions.map((question) => question.id)).toEqual([OWNED]);
  });
});
