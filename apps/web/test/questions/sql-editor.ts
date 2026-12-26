import { EditorSelection } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { screen } from "@testing-library/react";
import { vi } from "vitest";

/** The SQL editor in a test: found on the page, and typed in as a person does. */

/**
 * Keeps happy-dom's `selectionchange` from the editor, for as long as the
 * test's mocks last. happy-dom sends it at once, from inside CodeMirror's
 * own update of the selection, and whether or not it changed; a browser
 * queues one for a change. The tests move the selection through the
 * editor's state, which needs no word from the page's selection.
 */
export function holdSelectionChange(): void {
  const send = document.dispatchEvent.bind(document);
  vi.spyOn(document, "dispatchEvent").mockImplementation((event: Event) =>
    event.type === "selectionchange" ? true : send(event),
  );
}

/** The editor on the page, once it has loaded; named after its language. */
export async function sqlEditor(language = "SQL"): Promise<EditorView> {
  const content = await screen.findByRole("textbox", { name: language }, { timeout: 5000 });
  const view = EditorView.findFromDOM(content);
  if (!view) throw new Error("The SQL editor has no view.");
  return view;
}

/** Types `text` where the cursor is, as a person typing does: in the editor, focused. */
export function type(view: EditorView, text: string): void {
  view.focus();
  const at = view.state.selection.main.head;
  view.dispatch({
    changes: { from: at, insert: text },
    selection: EditorSelection.cursor(at + text.length),
    userEvent: "input.type",
  });
}

/** Replaces `old` in the editor's text with `next`, as a person editing it does. */
export function change(view: EditorView, old: string, next: string): void {
  const from = view.state.doc.toString().indexOf(old);
  if (from < 0) throw new Error(`The editor holds no "${old}".`);
  view.dispatch({
    changes: { from, to: from + old.length, insert: next },
    userEvent: "input.type",
  });
}
