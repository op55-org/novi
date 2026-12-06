import type { StructuredQuery, Visualization } from "@novi/core";
import type { DroppedPart, EditResult } from "@novi/query";
import type { QuestionDraft } from "./draft.ts";

/**
 * The question being edited, with undo and redo. Every change to what it
 * asks is one of `@novi/query`'s edits, applied here to the present draft;
 * the edit's result says what it dropped or why it was refused, which the
 * page shows. Changes of a visualization's settings made one after another
 * (typing a title, dragging a number) are one step.
 */
export interface EditorState {
  /** Earlier drafts, oldest first. */
  past: QuestionDraft[];
  present: QuestionDraft;
  /** Drafts undone, the next one to redo last. */
  future: QuestionDraft[];
  /** What the last change said: the parts it dropped, or why it was refused. */
  notice: EditNotice | null;
  /** Set while consecutive changes of this kind merge into one step. */
  merging: string | null;
}

/** What the page tells the person after a change. */
export type EditNotice =
  | { kind: "dropped"; parts: DroppedPart[] }
  | { kind: "refused"; reason: string };

export type EditorAction =
  /** One of the query library's edits, applied to the present query. */
  | { type: "edit"; edit: (query: StructuredQuery) => EditResult }
  /** The visualization chosen or its settings; `merge` joins it to the step before of the same kind. */
  | { type: "visualization"; visualization: Visualization; merge?: string }
  | { type: "undo" }
  | { type: "redo" }
  /** Another draft becomes the present one (back or forward, a drill), as a step that can be undone. */
  | { type: "replace"; draft: QuestionDraft }
  /** A newer version of the saved question, taken when nothing was unsaved: history starts again. */
  | { type: "reset"; draft: QuestionDraft }
  /** Clears the notice. */
  | { type: "dismiss" };

/** How many steps undo keeps. */
const HISTORY_LIMIT = 100;

export function initialEditor(draft: QuestionDraft): EditorState {
  return { past: [], present: draft, future: [], notice: null, merging: null };
}

function step(state: EditorState, present: QuestionDraft, notice: EditNotice | null): EditorState {
  return {
    past: [...state.past, state.present].slice(-HISTORY_LIMIT),
    present,
    future: [],
    notice,
    merging: null,
  };
}

export function editorReducer(state: EditorState, action: EditorAction): EditorState {
  switch (action.type) {
    case "edit": {
      const result = action.edit(state.present.query);
      if (result.refused !== undefined) {
        return { ...state, notice: { kind: "refused", reason: result.refused }, merging: null };
      }
      if (result.query === state.present.query) return { ...state, merging: null };
      const notice: EditNotice | null =
        result.dropped.length > 0 ? { kind: "dropped", parts: result.dropped } : null;
      return step(state, { ...state.present, query: result.query }, notice);
    }
    case "visualization": {
      const present = { ...state.present, visualization: action.visualization };
      if (action.merge !== undefined && state.merging === action.merge) {
        return { ...state, present, notice: null };
      }
      return { ...step(state, present, null), merging: action.merge ?? null };
    }
    case "undo": {
      const previous = state.past[state.past.length - 1];
      if (previous === undefined) return state;
      return {
        past: state.past.slice(0, -1),
        present: previous,
        future: [...state.future, state.present],
        notice: null,
        merging: null,
      };
    }
    case "redo": {
      const next = state.future[state.future.length - 1];
      if (next === undefined) return state;
      return {
        past: [...state.past, state.present],
        present: next,
        future: state.future.slice(0, -1),
        notice: null,
        merging: null,
      };
    }
    case "replace":
      return step(state, action.draft, null);
    case "reset":
      return initialEditor(action.draft);
    case "dismiss":
      return state.notice === null ? state : { ...state, notice: null };
  }
}
