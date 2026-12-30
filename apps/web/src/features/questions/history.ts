import type { NativeQuery, StructuredQuery, Visualization } from "@novi/core";
import type { DroppedPart, EditContext, EditResult } from "@novi/query";
import { keepFieldChangesSince } from "../../app/drafts.ts";
import type { QuestionDraft } from "./draft.ts";

/**
 * The question being edited, with undo and redo. Every change to what a
 * built question asks is one of `@novi/query`'s edits, applied here to the
 * present draft; the edit's result says what it dropped or why it was
 * refused, which the page shows. A question written in SQL changes by its
 * text and its tags' settings. Changes made one after another of one kind
 * (typing a title, dragging a number, writing SQL) are one step.
 *
 * Each step is a whole draft, with the revision it was started from: an
 * edit keeps the present's revision, and undo, redo, back, and forward
 * bring back a draft with its own. Only the person's own save or rename
 * moves a draft to a newer revision (`carried`).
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

/**
 * One of the query library's edits, made on the query as it is when the
 * edit is applied, told whether that is untouched since it opened.
 */
export type QuestionEdit = (
  query: StructuredQuery,
  now: Pick<EditContext, "asOpened">,
) => EditResult;

export type EditorAction =
  /** One of the query library's edits, applied to the present query when it is built. */
  | { type: "edit"; edit: QuestionEdit }
  /** SQL written or its tags set; `merge` joins it to the step before of the same kind. */
  | { type: "sql"; query: NativeQuery; merge?: string | undefined }
  /** The visualization chosen or its settings; `merge` joins it to the step before of the same kind. */
  | { type: "visualization"; visualization: Visualization; merge?: string }
  | { type: "undo" }
  | { type: "redo" }
  /** Another draft becomes the present one (back or forward, a drill), as a step that can be undone. */
  | { type: "replace"; draft: QuestionDraft }
  /** A newer version of the saved question, taken when nothing was unsaved: history starts again. */
  | { type: "reset"; draft: QuestionDraft }
  /**
   * The person's own save or rename, sent from revision `from`, made
   * `saved` at its revision: every draft started from `from` is carried
   * onto it, keeping what it changed since `sent` (`app/drafts.ts`). Drafts
   * started from another revision keep theirs. `added` puts into a draft
   * what the save added to what was sent, which is no change the person
   * made: it comes into every draft carried, told the drafts it was reached
   * by from the one sent (`since`, itself the last), so that what a person
   * set and took away again meanwhile stays away.
   */
  | {
      type: "carried";
      from: number;
      sent: QuestionDraft;
      saved: QuestionDraft;
      added?:
        | ((draft: QuestionDraft, since: readonly QuestionDraft[]) => QuestionDraft)
        | undefined;
    }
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
      if (state.present.query.type !== "structured") return state;
      const result = action.edit(state.present.query, { asOpened: state.present.asOpened });
      if (result.refused !== undefined) {
        return { ...state, notice: { kind: "refused", reason: result.refused }, merging: null };
      }
      if (result.query === state.present.query) return { ...state, merging: null };
      const notice: EditNotice | null =
        result.dropped.length > 0 ? { kind: "dropped", parts: result.dropped } : null;
      const { asOpened: _before, ...present } = state.present;
      const asOpened = result.asOpened ? { asOpened: true as const } : {};
      return step(state, { ...present, query: result.query, ...asOpened }, notice);
    }
    case "sql": {
      if (state.present.query.type !== "native") return state;
      const present = { ...state.present, query: action.query };
      if (action.merge !== undefined && state.merging === action.merge) {
        return { ...state, present, notice: null };
      }
      return { ...step(state, present, null), merging: action.merge ?? null };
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
    case "carried": {
      const added = action.added ?? ((draft) => draft);
      const steps = [...state.past, state.present, ...state.future.toReversed()];
      const sent = steps.indexOf(action.sent);
      const started = added(action.sent, [action.sent]);
      const onto = (draft: QuestionDraft): QuestionDraft => {
        if (draft.revision !== action.from) return draft;
        const at = steps.indexOf(draft);
        const since = sent === -1 || at < sent ? [draft] : steps.slice(sent, at + 1);
        return carry(started, added(draft, since), action.saved);
      };
      return {
        ...state,
        past: state.past.map(onto),
        present: onto(state.present),
        future: state.future.map(onto),
        merging: null,
      };
    }
    case "dismiss":
      return state.notice === null ? state : { ...state, notice: null };
  }
}

/**
 * A draft held when a save was answered, on what was saved: what it
 * changed since `sent` was sent, the rest as saved, at the saved revision.
 */
export function carry(
  sent: QuestionDraft,
  held: QuestionDraft,
  saved: QuestionDraft,
): QuestionDraft {
  const content = (draft: QuestionDraft) => ({
    query: draft.query,
    visualization: draft.visualization,
  });
  return {
    ...keepFieldChangesSince(content(sent), content(held), content(saved)),
    revision: saved.revision,
  };
}
