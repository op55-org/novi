import { type Dashboard, dashboardDocumentSchema, type Parameter, type Question } from "@novi/core";
import { controlParameter } from "@novi/query";
import { describe, expect, it } from "vitest";
import { KeptWork } from "../../src/app/keep.ts";
import { awaitedCards, documentOf, draftOf } from "../../src/features/dashboards/document.ts";
import {
  type EditorAction,
  type EditorState,
  editorReducer,
  initialEditor,
  isDirty,
  restoredEditor,
} from "../../src/features/dashboards/editor.ts";
import { dashboardColumns } from "../../src/features/dashboards/filterbar/columns.ts";
import { peekStashedEdit, stashEdit } from "../../src/features/dashboards/stash.ts";
import { cardTargets } from "../../src/features/dashboards/wiring.ts";
import { DATASOURCE } from "../questions/fixtures.tsx";
import {
  columnTarget,
  dashboard,
  id,
  parameter,
  questionCard,
  shown,
  textCard,
} from "./fixtures.ts";

const run = (state: EditorState, ...actions: EditorAction[]) =>
  actions.reduce(editorReducer, state);
const boxOf = (state: EditorState, cardId: string) => {
  const card = state.present.cards.find((each) => each.id === cardId);
  return card ? { x: card.x, y: card.y, w: card.w, h: card.h, tabId: card.tabId } : undefined;
};

/** Two numbers side by side over a chart: packed to the top. */
function shop() {
  const orders = questionCard(shown("Orders"), { x: 0, y: 0, w: 6, h: 4 });
  const revenue = questionCard(shown("Revenue"), { x: 6, y: 0, w: 6, h: 4 });
  const byMonth = questionCard(shown("Orders by month"), { x: 0, y: 4, w: 12, h: 7 });
  const board = dashboard({ cards: [orders, revenue, byMonth] });
  return { board, orders, revenue, byMonth, state: initialEditor(board) };
}

describe("adding a card", () => {
  it("puts each kind in the first free space at its size, and every add is one undo", () => {
    const { state, byMonth } = shop();
    const textId = id();
    const headingId = id();
    const linkId = id();
    const questionId = id();
    const next = run(
      state,
      {
        type: "add-card",
        id: textId,
        tabId: null,
        card: { kind: "text", text: "" },
        size: { w: 12, h: 3 },
      },
      {
        type: "add-card",
        id: headingId,
        tabId: null,
        card: { kind: "heading", text: "" },
        size: { w: 24, h: 1 },
      },
      {
        type: "add-card",
        id: linkId,
        tabId: null,
        card: { kind: "link", url: "https://example.com", title: "Guide" },
        size: { w: 8, h: 2 },
      },
      {
        type: "add-card",
        id: questionId,
        tabId: null,
        card: { kind: "question", questionId: id(), question: shown("Customers") },
        size: { w: 6, h: 4 },
      },
    );
    // The text fits to the right of the numbers; the heading needs a whole row, below the chart.
    expect(boxOf(next, textId)).toEqual({ x: 12, y: 0, w: 12, h: 3, tabId: null });
    expect(boxOf(next, headingId)).toEqual({
      x: 0,
      y: byMonth.y + byMonth.h,
      w: 24,
      h: 1,
      tabId: null,
    });
    expect(boxOf(next, linkId)).toEqual({ x: 12, y: 3, w: 8, h: 2, tabId: null });
    expect(boxOf(next, questionId)).toEqual({ x: 12, y: 5, w: 6, h: 4, tabId: null });
    const link = next.present.cards.find((card) => card.id === linkId);
    expect(link).toMatchObject({ kind: "link", url: "https://example.com", title: "Guide" });
    expect(next.past).toHaveLength(4);
    expect(run(next, { type: "undo" }).present.cards).toHaveLength(6);
  });

  it("puts a card on the tab it is added to, clear of that tab's cards only", () => {
    const first = id();
    const second = id();
    const board = dashboard({
      tabs: [
        { id: first, name: "Sales" },
        { id: second, name: "Stock" },
      ],
      cards: [questionCard(shown("Orders"), { x: 0, y: 0, w: 24, h: 4, tabId: first })],
    });
    const added = id();
    const next = run(initialEditor(board), {
      type: "add-card",
      id: added,
      tabId: second,
      card: { kind: "text", text: "Stock" },
      size: { w: 12, h: 3 },
    });
    expect(boxOf(next, added)).toEqual({ x: 0, y: 0, w: 12, h: 3, tabId: second });
  });
});

describe("moving and resizing", () => {
  it("moves a card, undoes and redoes it, and a new change drops what was undone", () => {
    const { state, byMonth } = shop();
    const moved = run(state, {
      type: "layout",
      boxes: [{ id: byMonth.id, x: 12, y: 0, w: 12, h: 7 }],
    });
    expect(boxOf(moved, byMonth.id)).toMatchObject({ x: 12, y: 0 });
    expect(isDirty(moved)).toBe(true);

    const undone = run(moved, { type: "undo" });
    expect(boxOf(undone, byMonth.id)).toMatchObject({ x: 0, y: 4 });
    expect(isDirty(undone)).toBe(false);
    expect(undone.future).toHaveLength(1);

    const redone = run(undone, { type: "redo" });
    expect(boxOf(redone, byMonth.id)).toMatchObject({ x: 12, y: 0 });

    const other = run(undone, { type: "rename", name: "Shop" });
    expect(other.future).toHaveLength(0);
    expect(run(other, { type: "redo" })).toBe(other);
  });

  it("keeps a box inside the grid", () => {
    const { state, orders } = shop();
    const next = run(state, {
      type: "layout",
      boxes: [{ id: orders.id, x: 30, y: -2, w: 40, h: 0 }],
    });
    expect(boxOf(next, orders.id)).toMatchObject({ x: 0, w: 24, h: 1 });
  });

  it("closes a gap on a dashboard packed to the top", () => {
    const { state, orders, byMonth } = shop();
    const next = run(state, { type: "remove-card", id: orders.id });
    expect(next.packed).toBe(true);
    // The revenue number stays where it is; nothing was under the removed card but the chart, which moves up.
    expect(boxOf(next, byMonth.id)).toMatchObject({ y: 4 });
    const shrunk = run(state, {
      type: "layout",
      boxes: [{ id: orders.id, x: 0, y: 0, w: 6, h: 2 }],
    });
    expect(boxOf(shrunk, byMonth.id)).toMatchObject({ y: 4 });
    const both = run(shrunk, {
      type: "layout",
      boxes: [{ id: byMonth.id, x: 12, y: 8, w: 12, h: 7 }],
    });
    expect(boxOf(both, byMonth.id)).toMatchObject({ x: 12, y: 0 });
  });

  it("leaves the gaps of a dashboard laid out with gaps", () => {
    const top = questionCard(shown("Orders"), { x: 0, y: 0, w: 6, h: 4 });
    const low = questionCard(shown("Revenue"), { x: 0, y: 10, w: 6, h: 4 });
    const state = initialEditor(dashboard({ cards: [top, low] }));
    expect(state.packed).toBe(false);
    const next = run(state, { type: "layout", boxes: [{ id: top.id, x: 6, y: 0, w: 6, h: 4 }] });
    expect(boxOf(next, low.id)).toMatchObject({ y: 10 });
  });
});

describe("changing a card", () => {
  it("merges typing into one step, and a title put back to the question's is no override", () => {
    const { state, orders } = shop();
    const typed = run(
      state,
      {
        type: "change-card",
        id: orders.id,
        change: { kind: "overrides", overrides: { title: "O" } },
        merge: "title",
      },
      {
        type: "change-card",
        id: orders.id,
        change: { kind: "overrides", overrides: { title: "Orders today" } },
        merge: "title",
      },
    );
    expect(typed.past).toHaveLength(1);
    const card = typed.present.cards.find((each) => each.id === orders.id);
    expect(card).toMatchObject({ overrides: { title: "Orders today" } });

    const cleared = run(typed, {
      type: "change-card",
      id: orders.id,
      change: { kind: "overrides", overrides: { title: "  " } },
    });
    expect(cleared.present.cards.find((each) => each.id === orders.id)).toMatchObject({
      overrides: {},
    });
    expect(isDirty(cleared)).toBe(false);
  });

  it("changes a text card's words and a link's address", () => {
    const text = textCard("Before", { x: 0, y: 0, w: 12, h: 3 });
    const linkId = id();
    const state = initialEditor(
      dashboard({
        cards: [
          text,
          {
            id: linkId,
            tabId: null,
            x: 12,
            y: 0,
            w: 8,
            h: 2,
            kind: "link",
            url: "https://a.example",
            title: "A",
          },
        ],
      }),
    );
    const next = run(
      state,
      { type: "change-card", id: text.id, change: { kind: "text", text: "After" } },
      {
        type: "change-card",
        id: linkId,
        change: { kind: "link", url: "https://b.example", title: undefined },
      },
    );
    expect(next.present.cards[0]).toMatchObject({ kind: "text", text: "After" });
    expect(next.present.cards[1]).toEqual({
      id: linkId,
      tabId: null,
      x: 12,
      y: 0,
      w: 8,
      h: 2,
      kind: "link",
      url: "https://b.example",
    });
  });

  it("replaces a question, dropping the old title and keeping only the wiring given", () => {
    const status = parameter("Status", "text");
    const orders = questionCard(
      shown("Orders"),
      { x: 0, y: 0, w: 6, h: 4 },
      { title: "All orders", wiring: [{ parameterId: status.id, target: columnTarget("status") }] },
    );
    const state = initialEditor(dashboard({ parameters: [status], cards: [orders] }));
    const questionId = id();
    const next = run(state, {
      type: "replace-question",
      id: orders.id,
      questionId,
      question: shown("Revenue"),
      wiring: [],
    });
    expect(next.present.cards[0]).toMatchObject({ questionId, overrides: {}, wiring: [] });
  });

  it("duplicates a card into the first free space at its size", () => {
    const { state, byMonth } = shop();
    const copy = id();
    const next = run(state, { type: "duplicate-card", id: byMonth.id, newId: copy });
    expect(boxOf(next, copy)).toEqual({ x: 12, y: 0, w: 12, h: 7, tabId: null });
    expect(next.present.cards.find((card) => card.id === copy)).toMatchObject({
      kind: "question",
      questionId: byMonth.kind === "question" ? byMonth.questionId : "",
    });
  });
});

describe("tabs", () => {
  it("puts the cards so far on a first tab when the second is added", () => {
    const { state } = shop();
    const second = id();
    const next = run(state, { type: "add-tab", id: second, name: "Tab 2", firstName: "Tab 1" });
    expect(next.present.tabs.map((tab) => tab.name)).toEqual(["Tab 1", "Tab 2"]);
    const first = next.present.tabs[0]?.id;
    expect(next.present.cards.every((card) => card.tabId === first)).toBe(true);
  });

  it("renames and reorders tabs, refusing an empty name", () => {
    const a = id();
    const b = id();
    const state = initialEditor(
      dashboard({
        tabs: [
          { id: a, name: "Sales" },
          { id: b, name: "Stock" },
        ],
      }),
    );
    const next = run(
      state,
      { type: "rename-tab", id: a, name: "  Revenue " },
      { type: "move-tab", id: b, to: 0 },
    );
    expect(next.present.tabs).toEqual([
      { id: b, name: "Stock" },
      { id: a, name: "Revenue" },
    ]);
    expect(run(next, { type: "rename-tab", id: a, name: " " })).toBe(next);
  });

  it("moves a removed tab's cards under another's, or removes them with it", () => {
    const a = id();
    const b = id();
    const onA = questionCard(shown("Orders"), { x: 0, y: 2, w: 6, h: 4, tabId: a });
    const onB = questionCard(shown("Revenue"), { x: 0, y: 0, w: 24, h: 5, tabId: b });
    const board = dashboard({
      tabs: [
        { id: a, name: "Sales" },
        { id: b, name: "Stock" },
      ],
      cards: [onA, onB],
    });
    const state = initialEditor(board);

    const moved = run(state, { type: "remove-tab", id: a, destination: b });
    expect(moved.present.tabs.map((tab) => tab.id)).toEqual([b]);
    expect(boxOf(moved, onA.id)).toMatchObject({ tabId: b, y: 5 });

    const removed = run(state, { type: "remove-tab", id: a, destination: null });
    expect(removed.present.cards.map((card) => card.id)).toEqual([onB.id]);

    const last = run(removed, { type: "remove-tab", id: b, destination: null });
    expect(last.present.tabs).toEqual([]);
    expect(boxOf(last, onB.id)).toMatchObject({ tabId: null });
  });
});

describe("filters", () => {
  it("adds a filter wired to the cards given, wires, unwires, and removes it with its wiring", () => {
    const { state, orders, revenue } = shop();
    const status = parameter("Status", "text", { values: { source: "targets" }, multiple: true });
    const added = run(state, {
      type: "add-parameter",
      parameter: status,
      wiring: new Map([[orders.id, columnTarget("status")]]),
    });
    const wiringOf = (next: EditorState, cardId: string) => {
      const card = next.present.cards.find((each) => each.id === cardId);
      return card?.kind === "question" ? card.wiring : [];
    };
    expect(wiringOf(added, orders.id)).toEqual([
      { parameterId: status.id, target: columnTarget("status") },
    ]);
    expect(wiringOf(added, revenue.id)).toEqual([]);

    const wired = run(added, {
      type: "wire",
      parameterId: status.id,
      cardId: revenue.id,
      target: columnTarget("status", 1),
    });
    expect(wiringOf(wired, revenue.id)).toEqual([
      { parameterId: status.id, target: columnTarget("status", 1) },
    ]);
    // Wiring it again to the same column changes nothing, so it is no step to undo.
    expect(
      run(wired, {
        type: "wire",
        parameterId: status.id,
        cardId: revenue.id,
        target: columnTarget("status", 1),
      }),
    ).toBe(wired);

    const unwired = run(wired, {
      type: "wire",
      parameterId: status.id,
      cardId: orders.id,
      target: null,
    });
    expect(wiringOf(unwired, orders.id)).toEqual([]);

    const removed = run(unwired, { type: "remove-parameter", id: status.id });
    expect(removed.present.parameters).toEqual([]);
    expect(wiringOf(removed, revenue.id)).toEqual([]);
  });

  it("changes settings, leaving out those set to nothing, and reorders filters", () => {
    const status = parameter("Status", "text");
    const channel = parameter("Channel", "text");
    const state = initialEditor(dashboard({ parameters: [status, channel] }));
    const next = run(
      state,
      {
        type: "change-parameter",
        id: status.id,
        change: { required: true, multiple: true, default: ["Paid"] },
      },
      { type: "change-parameter", id: status.id, change: { multiple: false, default: undefined } },
      { type: "move-parameter", id: channel.id, to: 0 },
    );
    expect(next.present.parameters).toEqual([channel, { ...status, required: true }]);
  });

  it("drops the list and multiple selection when changing a number to More than", () => {
    const amount = parameter("Amount", "number", {
      multiple: true,
      values: { source: "targets" },
      default: [2, 3],
    });
    const state = initialEditor(dashboard({ parameters: [amount] }));
    const next = run(state, {
      type: "change-parameter",
      id: amount.id,
      change: { operator: "greater-than", default: undefined },
    });
    const changed = next.present.parameters[0];
    expect(changed?.operator).toBe("greater-than");
    expect(changed?.multiple).toBeUndefined();
    expect(changed?.values).toBeUndefined();
    expect(run(next, { type: "undo" }).present.parameters).toEqual([amount]);
  });

  it("keeps a filter's own list while its choices come from elsewhere, through undo and other changes", () => {
    const values = { source: "list" as const, options: [{ value: "York", label: "York branch" }] };
    const filter = parameter("Area", "text", { values });
    const state = initialEditor(dashboard({ parameters: [filter] }));
    const change = (change: Partial<Parameter>): EditorAction => ({
      type: "change-parameter",
      id: filter.id,
      change,
    });
    const typed = run(state, change({ values: undefined }));
    expect(typed.present.parameters[0]).not.toHaveProperty("values");
    const left = (each: EditorState) => each.present.setAside?.[filter.id]?.list;
    // Another source, another comparison, and a step back and forth: it is still there.
    const elsewhere = run(typed, change({ values: { source: "targets" } }));
    const compared = run(elsewhere, change({ operator: "contains" }));
    const stepped = run(compared, { type: "undo" }, { type: "undo" }, { type: "redo" });
    for (const each of [typed, elsewhere, compared, stepped]) expect(left(each)).toEqual(values);
    expect(JSON.stringify(documentOf(compared.present, 1))).not.toContain("York");
    const back = run(stepped, change({ values: left(stepped) }));
    expect(back.present.parameters).toEqual([filter]);
    expect(isDirty(back)).toBe(false);
    expect(left(back)).toBeUndefined();
    // Kept in the tab, and put on someone else's save, it is there too.
    const keep = new KeptWork();
    const { revision, saved: base, present: draft } = typed;
    const board = dashboard({ parameters: [filter] });
    stashEdit(keep, board.id, { revision, base, draft, tabId: null });
    const kept = peekStashedEdit(keep, board.id);
    if (!kept) throw new Error("The changes are kept.");
    const theirs = { ...board, name: "Theirs", revision: 2 };
    expect(left(restoredEditor(kept, theirs))).toEqual(values);
    // Emptied, there is nothing to come back to.
    const emptied = run(state, change({ values: { source: "list", options: [] } }));
    expect(left(run(emptied, change({ values: undefined })))).toBeUndefined();
  });

  it.each<[string, Parameter, Parameter["operator"]]>([
    [
      "a number's choices from the data, and several",
      parameter("Amount", "number", { multiple: true, values: { source: "targets" } }),
      "greater-than",
    ],
    [
      "a list of its own",
      parameter("Area", "text", {
        values: { source: "list", options: [{ value: "York", label: "York branch" }] },
      }),
      "contains",
    ],
  ])("has %s again once its comparison is changed back", (_name, filter, operator) => {
    const state = initialEditor(dashboard({ parameters: [filter] }));
    const compare = (operator: Parameter["operator"]): EditorAction => ({
      type: "change-parameter",
      id: filter.id,
      change: { operator, default: undefined },
    });
    const away = run(state, compare(operator));
    expect(isDirty(away)).toBe(true);
    // Neither shown nor saved meanwhile, but for a list, which restricts every comparison.
    const [sent] = documentOf(away.present, 1).parameters;
    expect(sent).toEqual(controlParameter({ ...filter, operator }));
    expect(JSON.stringify(documentOf(away.present, 1))).not.toContain("setAside");

    const renamed = run(away, { type: "change-parameter", id: filter.id, change: { name: "Any" } });
    const undone = run(away, { type: "undo" }, { type: "redo" });
    for (const kept of [away, undone]) {
      const back = run(kept, compare(undefined));
      expect(back.present.parameters).toEqual([filter]);
      expect(isDirty(back)).toBe(false);
    }
    expect(run(renamed, compare(undefined)).present.parameters).toEqual([
      { ...filter, name: "Any" },
    ]);
    // A choice made while a setting is used is the one it has.
    const one = run(away, compare(undefined), {
      type: "change-parameter",
      id: filter.id,
      change: { multiple: false },
    });
    expect(
      run(one, compare(operator), compare(undefined)).present.parameters[0],
    ).not.toHaveProperty("multiple");
  });

  it("keeps nothing it asked as it takes another kind of value, there and back", () => {
    const list = { source: "list" as const, options: [{ value: "last-30-day" }] };
    const period = parameter("Created at", "date-range", { required: true, values: list });
    const ask = (type: Parameter["type"]): EditorAction => ({
      type: "change-parameter",
      id: period.id,
      change: { type },
    });
    const { id, name, slug, required } = period;
    const day = run(initialEditor(dashboard({ parameters: [period] })), ask("date"));
    expect(day.present.parameters).toEqual([{ id, name, slug, required, type: "date" }]);
    const back = run(day, ask("date-range"));
    expect(back.present.parameters).toEqual([{ id, name, slug, required, type: "date-range" }]);
    expect(back.present.setAside).toBeUndefined();
  });

  it("has a filter's choices again after a reload and someone else's save", () => {
    const filter = parameter("Area", "text", { values: { source: "targets" } });
    const board = dashboard({ parameters: [filter] });
    const compare = (operator: Parameter["operator"]): EditorAction => ({
      type: "change-parameter",
      id: filter.id,
      change: { operator, default: undefined },
    });
    const away = run(initialEditor(board), compare("contains"));
    const keep = new KeptWork();
    const { revision, saved: base, present: draft } = away;
    stashEdit(keep, board.id, { revision, base, draft, tabId: null });
    const kept = peekStashedEdit(keep, board.id);
    if (!kept) throw new Error("The changes are kept.");
    const theirs = { ...board, name: "Theirs", revision: 2 };
    const back = run(restoredEditor(kept, theirs), compare(undefined));
    expect(back.present.parameters).toEqual([filter]);
    expect(isDirty(back)).toBe(false);
  });

  it("merges typing a filter's name into one step", () => {
    const status = parameter("Status", "text");
    const state = initialEditor(dashboard({ parameters: [status] }));
    const next = run(
      state,
      { type: "change-parameter", id: status.id, change: { name: "S" }, merge: "name" },
      { type: "change-parameter", id: status.id, change: { name: "State" }, merge: "name" },
    );
    expect(next.past).toHaveLength(1);
    expect(next.present.parameters[0]?.name).toBe("State");
  });
});

describe("saving", () => {
  it("is dirty until saved, and what it saves passes the contract without what it shows of questions", () => {
    const { state, orders } = shop();
    const changed = run(state, { type: "rename", name: "Shop, weekly" });
    expect(isDirty(changed)).toBe(true);
    const document = documentOf(changed.present, changed.revision);
    expect(dashboardDocumentSchema.safeParse(document).success).toBe(true);
    const card = document.cards.find((each) => each.id === orders.id);
    expect(card).not.toHaveProperty("question");
    expect(card).not.toHaveProperty("overrides");
    expect(card).not.toHaveProperty("wiring");

    const savedBoard: Dashboard = {
      ...dashboard(),
      ...documentOf(changed.present, 2),
      cards: changed.present.cards,
    };
    const saved = run(changed, { type: "saved", dashboard: savedBoard });
    expect(isDirty(saved)).toBe(false);
    expect(saved.revision).toBe(2);
    expect(saved.past).toEqual([]);
  });

  it("discards back to the dashboard as saved", () => {
    const { state } = shop();
    const changed = run(state, { type: "rename", name: "Shop, weekly" });
    const discarded = run(changed, { type: "discard" });
    expect(isDirty(discarded)).toBe(false);
    expect(discarded.present.name).toBe("Shop overview");
  });
});

describe("someone else saved first", () => {
  it("puts my changes on top of theirs, losing neither", () => {
    const status = parameter("Status", "text");
    const channel = parameter("Channel", "text");
    const orders = questionCard(shown("Orders"), { x: 0, y: 0, w: 6, h: 4 });
    const revenue = questionCard(shown("Revenue"), { x: 6, y: 0, w: 6, h: 4 });
    const base = dashboard({ parameters: [status, channel], cards: [orders, revenue] });

    // Mine: renamed, a text added where theirs will put a card, Revenue wired to Channel.
    const text = id();
    const mine = run(
      initialEditor(base),
      { type: "rename", name: "Shop, weekly" },
      {
        type: "add-card",
        id: text,
        tabId: null,
        card: { kind: "text", text: "Notes" },
        size: { w: 12, h: 3 },
      },
      {
        type: "wire",
        parameterId: channel.id,
        cardId: revenue.id,
        target: columnTarget("channel"),
      },
    );
    expect(boxOf(mine, text)).toMatchObject({ x: 12, y: 0 });

    // Theirs: removed Orders and the Channel filter, added a card where my text is.
    const theirCard = questionCard(shown("Customers"), { x: 12, y: 0, w: 12, h: 7 });
    const theirs: Dashboard = {
      ...base,
      revision: 2,
      name: "Shop overview (theirs)",
      parameters: [status],
      cards: [revenue, theirCard],
    };
    const merged = run(mine, { type: "rebase", dashboard: theirs });

    expect(merged.revision).toBe(2);
    expect(merged.present.name).toBe("Shop, weekly");
    // Channel stays: my new wire uses it; the person is told their removal was replaced.
    expect(merged.present.parameters.map((each) => each.id)).toEqual([status.id, channel.id]);
    const ids = (state: EditorState) => state.present.cards.map((card) => card.id).sort();
    expect(ids(merged)).toEqual([revenue.id, theirCard.id, text].sort());
    const mergedRevenue = merged.present.cards.find((card) => card.id === revenue.id);
    expect(mergedRevenue).toMatchObject({ wiring: [{ parameterId: channel.id }] });
    // My text moves below their card.
    expect(boxOf(merged, text)).toMatchObject({ x: 12, y: 7 });
    expect(merged.replaced).toEqual(
      expect.arrayContaining([{ kind: "name" }, { kind: "filter", label: "Channel" }]),
    );
    expect(isDirty(merged)).toBe(true);
    // Undo takes back my last step on top of theirs: their card stays.
    const undone = run(merged, { type: "undo" });
    expect(ids(undone)).toEqual([revenue.id, theirCard.id, text].sort());
    expect(undone.present.name).toBe("Shop, weekly");
  });

  it("discards to theirs", () => {
    const { board, state } = shop();
    const changed = run(state, { type: "rename", name: "Mine" });
    const theirs: Dashboard = { ...board, revision: 3, name: "Theirs" };
    const discarded = run(changed, { type: "discard", dashboard: theirs });
    expect(discarded.present.name).toBe("Theirs");
    expect(discarded.revision).toBe(3);
    expect(isDirty(discarded)).toBe(false);
  });
});

describe("the dashboard's own questions", () => {
  const query = (limit?: number) => ({
    type: "structured" as const,
    version: 1 as const,
    datasourceId: "0193b000-0000-7000-8000-0000000000d1",
    source: { type: "table" as const, schema: null, table: "orders" },
    stages: [limit === undefined ? {} : { limit }],
  });
  const owned = (questionId: string, revision?: number) => ({
    id: questionId,
    name: "Weekly",
    description: null,
    query: query(),
    visualization: { type: "auto", settings: {} },
    ...(revision === undefined ? {} : { revision }),
  });

  it("adds one with its card in one step, and saves it while a card shows it", () => {
    const { state } = shop();
    const questionId = id();
    const cardId = id();
    const added = run(state, {
      type: "add-card",
      id: cardId,
      tabId: null,
      card: {
        kind: "question",
        questionId,
        question: shown("Weekly"),
        owned: owned(questionId),
      },
      size: { w: 6, h: 4 },
    });
    expect(added.present.questions).toEqual([owned(questionId)]);
    expect(documentOf(added.present, 1).questions).toEqual([owned(questionId)]);
    expect(isDirty(added)).toBe(true);
    const undone = run(added, { type: "undo" });
    expect(undone.present.questions).toEqual([]);

    // Its card removed, it is kept for Undo but not saved.
    const removed = run(added, { type: "remove-card", id: cardId });
    expect(removed.present.questions).toHaveLength(1);
    expect(documentOf(removed.present, 1).questions).toEqual([]);
    expect(isDirty(removed)).toBe(false);
  });

  it("changes one on every card that shows it, at the revision it was read, with the wiring given", () => {
    const questionId = id();
    const wired = questionCard(
      shown("Weekly"),
      { x: 0, y: 0, w: 6, h: 4 },
      { questionId, wiring: [{ parameterId: "status", target: columnTarget("status") }] },
    );
    const again = questionCard(shown("Weekly"), { x: 6, y: 0, w: 6, h: 4 }, { questionId });
    const board = dashboard({
      parameters: [parameter("Status", "text", { id: "status" })],
      cards: [wired, again],
      questions: [owned(questionId, 4)],
    });
    const changed = run(initialEditor(board), {
      type: "change-owned",
      question: { ...owned(questionId), name: "Every week", query: query(10) },
      shown: shown("Every week"),
      wiring: new Map([
        [wired.id, []],
        [again.id, []],
      ]),
    });
    expect(changed.present.questions).toEqual([
      { ...owned(questionId, 4), name: "Every week", query: query(10) },
    ]);
    for (const card of changed.present.cards) {
      expect(card).toMatchObject({ question: { name: "Every week" }, wiring: [] });
    }
    expect(run(changed, { type: "undo" }).present).toEqual(initialEditor(board).present);
  });

  it("read anew, reaches the cards where the person did not change it, and leaves their change", () => {
    const questionId = id();
    const card = questionCard(shown("Weekly"), { x: 0, y: 0, w: 6, h: 4 }, { questionId });
    const board = dashboard({ cards: [card], questions: [owned(questionId, 4)] });
    const read = { ...shown("Weekly, as saved by someone else"), revision: 5 };

    // Untouched: the card follows, in what is saved too, and nothing becomes unsaved.
    const untouched = run(initialEditor(board), {
      type: "question-read",
      questionId,
      question: read,
    });
    expect(untouched.present.cards[0]).toMatchObject({ question: read });
    expect(untouched.saved.cards[0]).toMatchObject({ question: read });
    expect(isDirty(untouched)).toBe(false);

    // Changed by the person: their question stays on its card; undo goes back to the one read.
    const changed = run(
      initialEditor(board),
      {
        type: "change-owned",
        question: { ...owned(questionId), name: "Every week", query: query(10) },
        shown: shown("Every week"),
        wiring: new Map([[card.id, []]]),
      },
      { type: "question-read", questionId, question: read },
    );
    expect(changed.present.cards[0]).toMatchObject({ question: { name: "Every week" } });
    expect(changed.saved.cards[0]).toMatchObject({ question: read });
    expect(run(changed, { type: "undo" }).present.cards[0]).toMatchObject({ question: read });
  });
});

describe("what a new dashboard starts with", () => {
  const [here, there] = [id(), id()];
  const unmade = () => {
    const read = { ...dashboard({ name: "Shop", description: "Ours" }), revision: 0 };
    const state = initialEditor(read);
    return { ...state, present: { ...state.present, creatingIn: here } };
  };

  it("changes the name, description and collection in one step, and nothing when they are the same", () => {
    const state = unmade();
    const start = { name: "Shop", description: "Ours", creatingIn: here };
    expect(run(state, { type: "describe", ...start })).toBe(state);
    const chosen = { name: "Shop, weekly", description: null, creatingIn: there };
    const next = run(state, { type: "describe", ...chosen });
    expect(next.present).toMatchObject(chosen);
    expect(next.past).toHaveLength(1);
    const undone = run(next, { type: "undo" });
    expect(undone.present).toMatchObject(start);
    expect(run(undone, { type: "redo" }).present).toMatchObject(chosen);
    const moved = run(state, { type: "describe", ...start, creatingIn: there });
    expect(moved.present).toMatchObject({ ...start, creatingIn: there });
    expect(run(moved, { type: "undo" }).present).toMatchObject(start);
  });

  it("is where it was made once saved, and no change of the dashboard there is", () => {
    const state = unmade();
    const sent = state.present;
    const made = { ...dashboard({ name: "Shop", description: "Ours" }), revision: 1 };
    const typed = run(state, { type: "rename", name: "Shop, weekly" });
    const next = run(typed, { type: "saved", dashboard: made, sent });
    expect(next.present.name).toBe("Shop, weekly");
    for (const draft of [next.present, next.saved, ...next.past])
      expect(draft).not.toHaveProperty("creatingIn");
    expect(isDirty(run(next, { type: "undo" }))).toBe(false);
  });
});

describe("the agent's draft changes were opened from", () => {
  const DRAFT = "0193b000-0000-7000-8000-0000000a9004";
  const opened = () => {
    const { board } = shop();
    const drafted = { ...draftOf(board), name: "Shop, as drafted" };
    return {
      board,
      drafted,
      state: restoredEditor(
        { revision: board.revision, base: draftOf(board), draft: drafted, fromDraft: DRAFT },
        board,
      ),
    };
  };

  it("stays through edits, undo, and someone else's save the changes are put on", () => {
    const { board, state } = opened();
    expect(state.fromDraft).toBe(DRAFT);
    const theirs: Dashboard = { ...board, revision: 2, description: "Theirs" };
    const next = run(
      state,
      { type: "rename", name: "Shop, mine" },
      { type: "undo" },
      { type: "rebase", dashboard: theirs },
    );
    expect(next.fromDraft).toBe(DRAFT);
  });

  it("goes once the changes are saved, or dropped", () => {
    const { board, drafted, state } = opened();
    const saved: Dashboard = { ...board, revision: 2, name: drafted.name };
    expect(run(state, { type: "saved", dashboard: saved, sent: drafted }).fromDraft).toBeNull();
    // Saved while more changes were made: what is left is the person's own.
    const more = run(state, { type: "rename", name: "Shop, more" });
    const left = run(more, { type: "saved", dashboard: saved, sent: drafted });
    expect(isDirty(left)).toBe(true);
    expect(left.fromDraft).toBeNull();
    expect(run(state, { type: "discard" }).fromDraft).toBeNull();
    expect(run(state, { type: "discard", dashboard: board }).fromDraft).toBeNull();
  });
});

describe("a filter's column chosen before every question is read", () => {
  const { board, orders, revenue } = shop();
  if (orders.kind !== "question" || revenue.kind !== "question") throw new Error("Not questions.");
  const choice = (question: Question["query"]) => cardTargets({ query: question }, undefined);
  const tagged = (column: string): Question["query"] => ({
    type: "native",
    version: 1,
    language: "sql",
    datasourceId: DATASOURCE,
    text: "select 1 where {{it}}",
    tags: [
      {
        name: "it",
        type: "text",
        kind: "field-filter",
        field: { schema: null, table: "orders", column },
      },
    ],
  });
  const target = { type: "tag" as const, name: "it" };
  /** A card's question as it is read; without targets, it could not be. */
  const readAs = (card: typeof orders, column?: string): EditorAction => ({
    type: "card-read",
    card: {
      id: card.id,
      wiring: [],
      question: { id: card.questionId, name: "Read" },
      ...(column ? { targets: choice(tagged(column)) } : { failure: "Try again." }),
    },
  });
  const columnOf = (column: string) => {
    const [found] = dashboardColumns([
      { id: "x", wiring: [], question: { id: "x", name: "X" }, targets: choice(tagged(column)) },
    ]);
    if (!found) throw new Error("There is no column.");
    return found.is;
  };
  const cardOf = ({ id, questionId }: typeof orders) => ({ id, questionId });
  const channel = parameter("Channel", "text");
  const region = parameter("Region", "text");
  const add = (filter: Parameter, column: string): EditorAction => ({
    type: "add-parameter",
    parameter: filter,
    wiring: new Map(),
    awaited: { is: columnOf(column), cards: [cardOf(orders), cardOf(revenue)] },
  });
  const wires = (state: EditorState, card = orders) => {
    const found = state.present.cards.find((each) => each.id === card.id);
    return found?.kind === "question" ? found.wiring.map((wire) => wire.parameterId) : [];
  };
  const waits = (state: EditorState) => awaitedCards(state.present).length;
  const undo: EditorAction = { type: "undo" };

  it("is wired in the step that chose it, whatever was edited since, however many wait", () => {
    const chosen = run(initialEditor(board), add(channel, "channel"), add(region, "channel"));
    const renamed = run(chosen, { type: "rename", name: "Shop, weekly" });
    expect(waits(renamed)).toBe(4);
    const read = run(renamed, readAs(orders, "channel"));
    expect([wires(read), waits(read)]).toEqual([[channel.id, region.id], 2]);
    const back = run(read, undo);
    expect(back.present.name).toBe(board.name);
    expect(wires(back)).toEqual([channel.id, region.id]);
    expect(wires(run(back, undo))).toEqual([channel.id]);
    const none = run(back, undo, undo);
    expect([wires(none), waits(none)]).toEqual([[], 0]);
    // One that was undone as the question came is wired as it is done again.
    const later = run(chosen, undo, readAs(orders, "channel"), { type: "redo" });
    expect([wires(later), waits(later)]).toEqual([[channel.id, region.id], 2]);
  });

  it("waits no more for what cannot be read, was taken off, or shows another question", () => {
    const chosen = run(initialEditor(board), add(channel, "channel"), readAs(revenue, "channel"));
    const failed = run(chosen, readAs(orders));
    expect([wires(failed), waits(failed)]).toEqual([[], 0]);
    expect(waits(run(chosen, { type: "remove-card", id: orders.id }))).toBe(0);
    expect(waits(run(chosen, { type: "remove-parameter", id: channel.id }))).toBe(0);
    const replaced = run(chosen, {
      type: "replace-question",
      id: orders.id,
      questionId: revenue.questionId,
      question: shown("Revenue"),
      wiring: [],
    });
    expect(waits(replaced)).toBe(0);
  });

  it("takes the column it is on by then, and wires a copy of the card too", () => {
    const chosen = run(initialEditor(board), add(channel, "channel"));
    const move = (awaited: string[]): EditorAction => ({
      type: "filter-column",
      id: channel.id,
      change: {},
      wiring: new Map([[revenue.id, target]]),
      keepsList: true,
      awaited: { is: columnOf("region"), cards: awaited.map(() => cardOf(orders)) },
    });
    // On another column that waits for nothing, what was awaited never comes.
    expect(wires(run(chosen, move([]), readAs(orders, "channel")))).toEqual([]);
    expect(wires(run(chosen, move(["orders"]), readAs(orders, "channel")))).toEqual([]);
    expect(wires(run(chosen, move(["orders"]), readAs(orders, "region")))).toEqual([channel.id]);
    const copied = run(chosen, { type: "duplicate-card", id: orders.id, newId: "copy" });
    const copy = { ...orders, id: "copy" };
    expect(wires(run(copied, readAs(copy, "channel")), copy)).toEqual([channel.id]);
  });

  it("goes on waiting after a reload and someone else's save", () => {
    const {
      present: draft,
      saved: base,
      revision,
    } = run(initialEditor(board), add(channel, "channel"));
    const keep = new KeptWork();
    stashEdit(keep, board.id, { revision, base, draft, tabId: null });
    const kept = peekStashedEdit(keep, board.id);
    if (!kept) throw new Error("Nothing was kept.");
    const again = restoredEditor(kept, { ...board, revision: 2, name: "Theirs" });
    expect(waits(again)).toBe(2);
    expect(wires(run(again, readAs(orders, "channel")))).toEqual([channel.id]);
  });
});
