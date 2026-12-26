import { call, col, lit, type StructuredQuery } from "@novi/core";
import {
  addAggregation,
  addBreakout,
  addFilter,
  addOrderBy,
  type EditContext,
  removePart,
  replacePart,
  setLimit,
  setSource,
  sortByColumns,
} from "@novi/query";
import { describe, expect, it } from "vitest";
import { KeptWork } from "../../src/app/keep.ts";
import {
  draftAddress,
  draftOf,
  openedDraft,
  type QuestionDraft,
  readDraftAddress,
  readDraftDocument,
  sameContent,
  sameDraft,
} from "../../src/features/questions/draft.ts";
import {
  type EditorAction,
  type EditorState,
  editorReducer,
  initialEditor,
  type QuestionEdit,
} from "../../src/features/questions/history.ts";
import { metadata, ordersQuery } from "./fixtures.tsx";

const context: EditContext = { metadata: metadata.provider };
/** A draft's query, which these steps keep built. */
const builtQuery = (draft: QuestionDraft): StructuredQuery => {
  if (draft.query.type !== "structured") throw new Error("The draft is not a built question.");
  return draft.query;
};
const run = (state: EditorState, ...actions: EditorAction[]) =>
  actions.reduce(editorReducer, state);
const edit = (change: QuestionEdit): EditorAction => ({ type: "edit", edit: change });

const sumOfTotal = edit((query) => addAggregation(query, 0, call("sum", [col("total")]), context));
const byMonth = edit((query) =>
  addBreakout(query, 0, call("time-bucket", [col("created_at")], { unit: "month" }), context),
);
const completed = edit((query) =>
  addFilter(query, 0, call("=", [col("status"), lit("Completed")]), context),
);

describe("a question untouched since it opened", () => {
  const opening = { largeTablePeriod: { amount: 30, unit: "day" as const } };
  const customers = edit((query, now) =>
    setSource(
      query,
      { type: "table", schema: null, table: "customers" },
      { ...context, ...now, opening },
    ),
  );
  const start = () => initialEditor(openedDraft({ ...ordersQuery(), stages: [{}] }));
  const untouched = (state: EditorState) => state.present.asOpened === true;

  it("is so until what it asks is edited, and again when that is undone", () => {
    const edited = run(
      start(),
      edit((query) => setLimit(query, 0, 10)),
    );
    expect(untouched(edited)).toBe(false);
    // Taking the limit away again makes the same question, and it is the person's.
    const same = run(
      edited,
      edit((query) => setLimit(query, 0, undefined)),
    );
    expect(sameContent(same.present, start().present)).toBe(true);
    expect(untouched(same)).toBe(false);
    expect(sameDraft(same.present, start().present)).toBe(false);
    expect(untouched(run(edited, { type: "undo" }))).toBe(true);
    expect(untouched(run(edited, { type: "undo" }, { type: "redo" }))).toBe(false);
  });

  it("is so whatever it is drawn as, and on the next data as on the first", () => {
    const drawn = run(start(), {
      type: "visualization",
      visualization: { type: "line", settings: {} },
    });
    expect(untouched(drawn)).toBe(true);
    const next = run(drawn, customers);
    expect(untouched(next)).toBe(true);
    expect(next.present.visualization.type).toBe("line");
    // Other data for what the person made leaves it theirs.
    expect(untouched(run(start(), sumOfTotal, customers))).toBe(false);
  });

  it("is not a saved question that looks the same", () => {
    const saved = initialEditor({ ...draftOf({ ...ordersQuery(), stages: [{}] }), revision: 1 });
    expect(untouched(run(saved, customers))).toBe(false);
  });
});

describe("the editor's reducer", () => {
  it("applies every kind of edit to the present query, one step each", () => {
    const edits: EditorAction[] = [
      sumOfTotal,
      byMonth,
      completed,
      edit((query) => addOrderBy(query, 0, { type: "output", name: "sum_total" }, "desc", context)),
      edit((query) => setLimit(query, 0, 10)),
      edit((query) =>
        replacePart(
          query,
          { stage: 0, clause: "aggregations", index: 0 },
          { name: "sum_total", expr: call("avg", [col("total")]) },
          context,
        ),
      ),
      edit((query) => removePart(query, { stage: 0, clause: "filters", index: 0 }, context)),
      edit((query) =>
        sortByColumns(query, [{ column: "created_at_month", direction: "asc" }], context),
      ),
    ];
    let state = initialEditor(draftOf(ordersQuery()));
    edits.forEach((action, index) => {
      const before = state.present;
      state = editorReducer(state, action);
      expect(state.present).not.toBe(before);
      expect(state.past).toHaveLength(index + 1);
      expect(state.future).toEqual([]);
    });
    const stage = builtQuery(state.present).stages[0];
    expect(stage?.aggregations?.[0]?.expr).toEqual(call("avg", [col("total")]));
    expect(stage?.filters).toBeUndefined();
    expect(stage?.limit).toBe(10);
    expect(stage?.orderBy).toEqual([
      { by: { type: "output", name: "created_at_month" }, direction: "asc" },
    ]);
  });

  it("undoes and redoes each step, and a new edit clears what was undone", () => {
    const start = initialEditor(draftOf(ordersQuery()));
    const built = run(start, sumOfTotal, byMonth, completed);
    const undone = run(built, { type: "undo" }, { type: "undo" });
    expect(builtQuery(undone.present).stages[0]?.breakouts).toBeUndefined();
    expect(undone.future).toHaveLength(2);
    const redone = run(undone, { type: "redo" });
    expect(builtQuery(redone.present).stages[0]?.breakouts).toHaveLength(1);
    expect(run(redone, { type: "redo" }).present).toEqual(built.present);
    // Undo past the start, or redo past the end, changes nothing.
    expect(run(start, { type: "undo" })).toBe(start);
    expect(run(built, { type: "redo" })).toBe(built);
    // Editing after undoing starts a new line of history.
    const branched = run(undone, completed);
    expect(branched.future).toEqual([]);
  });

  it("says why an edit was refused, and keeps the question", () => {
    const state = run(
      initialEditor(draftOf(ordersQuery())),
      edit((query) => removePart(query, { stage: 0, clause: "filters", index: 3 }, context)),
    );
    expect(state.present.query).toEqual(ordersQuery());
    expect(state.past).toEqual([]);
    expect(state.notice).toEqual({
      kind: "refused",
      reason: "That part is no longer in the question.",
    });
  });

  it("lists what an edit dropped, and undo brings it back", () => {
    const state = run(
      initialEditor(draftOf(ordersQuery())),
      edit((query) => addFilter(query, 0, call("=", [col("status"), lit("Completed")]), context)),
      edit((query) =>
        setSource(query, { type: "table", schema: null, table: "customers" }, context),
      ),
    );
    expect(state.notice?.kind).toBe("dropped");
    expect(state.notice?.kind === "dropped" && state.notice.parts[0]?.displayName).toBe(
      "Status is Completed",
    );
    expect(builtQuery(run(state, { type: "undo" }).present).stages[0]?.filters).toHaveLength(1);
  });

  it("makes changes of a visualization's settings in a row one step", () => {
    let state = initialEditor(draftOf(ordersQuery()));
    state = run(
      state,
      { type: "visualization", visualization: { type: "bar", settings: {} } },
      {
        type: "visualization",
        visualization: { type: "bar", settings: { title: "R" } },
        merge: "settings",
      },
      {
        type: "visualization",
        visualization: { type: "bar", settings: { title: "Re" } },
        merge: "settings",
      },
      {
        type: "visualization",
        visualization: { type: "bar", settings: { title: "Rev" } },
        merge: "settings",
      },
    );
    expect(state.past).toHaveLength(2);
    expect(state.present.visualization.settings).toEqual({ title: "Rev" });
    expect(run(state, { type: "undo" }).present.visualization).toEqual({
      type: "bar",
      settings: {},
    });
  });

  it("takes a draft from elsewhere (back, forward, a drill) as a step that can be undone", () => {
    const other: QuestionDraft = draftOf({
      ...ordersQuery(),
      source: { type: "table", schema: null, table: "customers" },
    });
    const state = run(initialEditor(draftOf(ordersQuery())), sumOfTotal, {
      type: "replace",
      draft: other,
    });
    expect(state.present).toBe(other);
    expect(builtQuery(run(state, { type: "undo" }).present).stages[0]?.aggregations).toHaveLength(
      1,
    );
  });
});

describe("an unsaved question kept in the tab", () => {
  const keep = () => {
    sessionStorage.clear();
    const store = new KeptWork();
    store.claim("01a24000-0000-7000-8000-000000000001");
    return store;
  };

  it("comes back whole, with the revision it was started from", () => {
    const draft = {
      ...run(initialEditor(draftOf(ordersQuery())), sumOfTotal, byMonth, completed, {
        type: "visualization",
        visualization: { type: "line", settings: { title: "Revenue — “gross”" } },
      }).present,
      revision: 3,
    };
    const store = keep();
    const read = readDraftAddress(store, draftAddress(store, draft));
    expect(read.kind === "draft" && sameDraft(read.draft, draft)).toBe(true);
  });

  it("refuses a draft of a version it does not know, and one the schema does not accept", () => {
    expect(readDraftDocument({ version: 2, ...draftOf(ordersQuery()) })).toHaveProperty("error");
    const refused = readDraftDocument({ version: 2, ...draftOf(ordersQuery()) });
    expect("error" in refused && refused.error).toContain("another version of Novi");
    expect(
      readDraftDocument({
        version: 1,
        query: { type: "structured" },
        visualization: { type: "auto", settings: {} },
      }),
    ).toHaveProperty("error");
    expect(readDraftDocument("not a question")).toHaveProperty("error");
  });

  it("keeps whether it is untouched since it opened, under an address of its own", () => {
    const store = keep();
    const start = openedDraft(ordersQuery());
    const address = draftAddress(store, start);
    const read = readDraftAddress(store, address);
    expect(read.kind === "draft" && read.draft.asOpened).toBe(true);
    // What a person made that asks the same is another draft.
    const made = draftAddress(store, draftOf(ordersQuery()));
    expect(made).not.toBe(address);
    const theirs = readDraftAddress(store, made);
    expect(theirs.kind === "draft" && theirs.draft.asOpened).toBeUndefined();
    expect(
      readDraftDocument({ version: 1, ...draftOf(ordersQuery()), asOpened: "yes" }),
    ).toHaveProperty("error");
  });

  it("keeps the name and place an agent proposed, apart from what it asks", () => {
    const proposed = { name: "Orders, as an agent named them", collectionId: null };
    const draft: QuestionDraft = { ...draftOf(ordersQuery()), proposed };
    const store = keep();
    const read = readDraftAddress(store, draftAddress(store, draft));
    expect(read.kind === "draft" && read.draft.proposed).toEqual(proposed);
    // What it is proposed to be called is not part of what it asks.
    expect(sameContent(draft, draftOf(ordersQuery()))).toBe(true);
    for (const broken of [
      { name: "" },
      { name: 3, collectionId: null },
      { name: "x", collectionId: "no" },
    ]) {
      expect(
        readDraftDocument({ version: 1, ...draftOf(ordersQuery()), proposed: broken }),
      ).toHaveProperty("error");
    }
  });

  it("keeps the agent's draft it was opened from, apart from what it asks, and refuses one that is not an id", () => {
    const fromDraft = "0193b000-0000-7000-8000-0000000a9003";
    const draft: QuestionDraft = { ...draftOf(ordersQuery()), fromDraft };
    const store = keep();
    const read = readDraftAddress(store, draftAddress(store, draft));
    expect(read.kind === "draft" && read.draft.fromDraft).toBe(fromDraft);
    expect(sameContent(draft, draftOf(ordersQuery()))).toBe(true);
    expect(
      readDraftDocument({ version: 1, ...draftOf(ordersQuery()), fromDraft: "not an id" }),
    ).toHaveProperty("error");
  });
});

describe("a draft and its revision", () => {
  const at = (revision: number) => ({ ...draftOf(ordersQuery()), revision });

  it("go together through edits, undo, redo, and back and forward", () => {
    const other = { ...draftOf({ ...ordersQuery(), stages: [{ limit: 5 }] }), revision: 3 };
    const state = run(initialEditor(at(2)), sumOfTotal, { type: "replace", draft: other });
    expect(state.present.revision).toBe(3);
    const undone = run(state, { type: "undo" });
    expect(undone.present.revision).toBe(2);
    expect(run(undone, { type: "redo" }).present).toEqual(other);
    expect(run(state, completed).present.revision).toBe(3);
  });

  it("move to the person's own save, with what changed since it was sent, and no other", () => {
    const sent = run(initialEditor(at(2)), sumOfTotal).present;
    // Sent at 2; then a filter was added, and a draft of revision 1 came back and was undone.
    const state = run(
      initialEditor(at(2)),
      sumOfTotal,
      completed,
      { type: "replace", draft: at(1) },
      { type: "undo" },
    );
    const saved = { ...sent, revision: 3 };
    const after = run(state, { type: "carried", from: 2, sent, saved });
    expect(after.present.revision).toBe(3);
    expect(sameExprOfQuery(after.present, sent)).toBe(false);
    expect(builtQuery(after.present).stages[0]?.filters).toHaveLength(1);
    // The draft started from 1 keeps its revision.
    expect(after.past.some((draft) => draft.revision === 1)).toBe(false);
    expect(after.future.some((draft) => draft.revision === 1)).toBe(true);
    expect(after.past.every((draft) => draft.revision === 3)).toBe(true);
  });
});

describe("unsaved changes to a saved question", () => {
  const saved = run(initialEditor(draftOf(ordersQuery())), sumOfTotal, byMonth).present;

  it("are none when the draft asks and draws the same, whatever order its keys are in", () => {
    const reversed = (value: unknown): unknown =>
      Array.isArray(value)
        ? value.map(reversed)
        : typeof value === "object" && value !== null
          ? Object.fromEntries(
              Object.entries(value)
                .reverse()
                .map(([key, entry]) => [key, reversed(entry)]),
            )
          : value;
    const reordered = reversed(saved) as QuestionDraft;
    expect(Object.keys(reordered.query)).not.toEqual(Object.keys(saved.query));
    expect(sameDraft(reordered, saved)).toBe(true);
    expect(sameContent(reordered, saved)).toBe(true);
  });

  it("are some after an edit, and none again after undoing it", () => {
    const state = run(initialEditor(saved), completed);
    expect(sameDraft(state.present, saved)).toBe(false);
    expect(sameDraft(run(state, { type: "undo" }).present, saved)).toBe(true);
  });

  it("count a change of the chart alone", () => {
    const state = run(initialEditor(saved), {
      type: "visualization",
      visualization: { type: "bar", settings: {} },
    });
    expect(sameExprOfQuery(state.present, saved)).toBe(true);
    expect(sameDraft(state.present, saved)).toBe(false);
  });
});

const sameExprOfQuery = (a: QuestionDraft, b: QuestionDraft) =>
  JSON.stringify(a.query) === JSON.stringify(b.query);
