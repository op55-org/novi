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
import {
  decodeDraft,
  draftOf,
  encodeDraft,
  type QuestionDraft,
  sameDraft,
} from "../../src/features/questions/draft.ts";
import {
  type EditorAction,
  type EditorState,
  editorReducer,
  initialEditor,
} from "../../src/features/questions/history.ts";
import { metadata, ordersQuery } from "./fixtures.tsx";

const context: EditContext = { metadata: metadata.provider };
const run = (state: EditorState, ...actions: EditorAction[]) =>
  actions.reduce(editorReducer, state);
const edit = (change: (query: StructuredQuery) => ReturnType<typeof addFilter>): EditorAction => ({
  type: "edit",
  edit: change,
});

const sumOfTotal = edit((query) => addAggregation(query, 0, call("sum", [col("total")]), context));
const byMonth = edit((query) =>
  addBreakout(query, 0, call("time-bucket", [col("created_at")], { unit: "month" }), context),
);
const completed = edit((query) =>
  addFilter(query, 0, call("=", [col("status"), lit("Completed")]), context),
);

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
    const stage = state.present.query.stages[0];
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
    expect(undone.present.query.stages[0]?.breakouts).toBeUndefined();
    expect(undone.future).toHaveLength(2);
    const redone = run(undone, { type: "redo" });
    expect(redone.present.query.stages[0]?.breakouts).toHaveLength(1);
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
    expect(run(state, { type: "undo" }).present.query.stages[0]?.filters).toHaveLength(1);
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
    expect(run(state, { type: "undo" }).present.query.stages[0]?.aggregations).toHaveLength(1);
  });
});

describe("an unsaved question in the address", () => {
  it("comes back whole from its text", () => {
    const draft = run(initialEditor(draftOf(ordersQuery())), sumOfTotal, byMonth, completed, {
      type: "visualization",
      visualization: { type: "line", settings: { title: "Revenue — “gross”" } },
    }).present;
    const text = encodeDraft(draft);
    expect(text).toMatch(/^[A-Za-z0-9_-]+$/);
    const read = decodeDraft(text);
    expect("error" in read).toBe(false);
    expect(sameDraft(read as QuestionDraft, draft)).toBe(true);
  });

  it("refuses text cut short, and a draft of a version it does not know", () => {
    const text = encodeDraft(draftOf(ordersQuery()));
    expect(decodeDraft(text.slice(0, text.length - 7))).toHaveProperty("error");
    expect(decodeDraft("not a question")).toHaveProperty("error");
    const future = btoa(JSON.stringify({ version: 2, ...draftOf(ordersQuery()) }))
      .replace(/\+/g, "-")
      .replace(/\//g, "_")
      .replace(/=+$/, "");
    const refused = decodeDraft(future);
    expect("error" in refused && refused.error).toContain("another version of Novi");
  });

  it("refuses a query the schema does not accept", () => {
    const bad = btoa(
      JSON.stringify({
        version: 1,
        query: { type: "structured" },
        visualization: { type: "auto", settings: {} },
      }),
    );
    expect(decodeDraft(bad)).toHaveProperty("error");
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
    expect(sameDraft(decodeDraft(encodeDraft(saved)) as QuestionDraft, saved)).toBe(true);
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
