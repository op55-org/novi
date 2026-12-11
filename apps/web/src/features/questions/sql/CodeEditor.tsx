import {
  acceptCompletion,
  autocompletion,
  closeBrackets,
  closeBracketsKeymap,
  closeCompletion,
  completionKeymap,
} from "@codemirror/autocomplete";
import { defaultKeymap, history, historyKeymap, indentWithTab } from "@codemirror/commands";
import { SQLDialect, sql } from "@codemirror/lang-sql";
import { bracketMatching, indentOnInput, syntaxHighlighting } from "@codemirror/language";
import { search, searchKeymap } from "@codemirror/search";
import {
  Annotation,
  Compartment,
  EditorSelection,
  EditorState,
  type Extension,
  Prec,
  type Range,
  StateEffect,
  StateField,
  Transaction,
} from "@codemirror/state";
import {
  Decoration,
  type DecorationSet,
  drawSelection,
  EditorView,
  highlightSpecialChars,
  keymap,
  lineNumbers,
  placeholder,
  ViewPlugin,
  type ViewUpdate,
} from "@codemirror/view";
import { classHighlighter } from "@lezer/highlight";
import type { NativeSyntax } from "@novi/core";
import { type RefObject, useEffect, useImperativeHandle, useRef } from "react";
import { styleNonce } from "../../../ui/styleNonce.ts";
import { catalogCompletion } from "./completion.ts";
import type { SqlCatalog } from "./source.ts";
import { clauseBrackets, highlightRules, tagsInText } from "./syntax.ts";

/**
 * The SQL editor: CodeMirror 6, in a chunk of its own that loads when a
 * SQL query is first opened. It highlights SQL as the data source's engine
 * writes it (`syntax.ts`), marks the template's tags as the server reads
 * them, completes the source's tables and fields a part at a time, and
 * marks the place an error names.
 *
 * Under the content security policy: the one `<style>` element CodeMirror
 * adds takes the page's nonce (`EditorView.cspNonce`); its colours are
 * this app's stylesheet (`sql.css`, by `classHighlighter`'s class names),
 * so no text of anyone's reaches a style sheet; it places and sizes
 * through the CSSOM, never a `style` attribute; and it types over a
 * selection itself, where the browser would write one (`typeOverSelection`).
 *
 * Tab indents; Escape and then Tab leaves, as CodeMirror documents, which
 * the editor's description says.
 */

/** What the page may do to the editor. */
export interface EditorHandle {
  /** Puts text where the cursor is (in place of a selection), and focuses the editor. */
  insert(text: string): void;
  /** Focuses the editor with the cursor at `at`, scrolled into view. */
  goTo(at: number): void;
  focus(): void;
  /** The text selected, with where it starts; null when nothing is. */
  selection(): { text: string; from: number } | null;
}

export interface CodeEditorProps {
  /** The text the page holds. When it changes to other text than the editor's (undo, back), the editor takes it. */
  text: string;
  /** Every change the person makes. */
  onText: (text: string) => void;
  /** Whether text is selected, as it changes. */
  onSelected?: ((selected: boolean) => void) | undefined;
  /** Ctrl or Cmd and Enter. */
  onRun: () => void;
  /** Focus leaves the editor's text: at once, before what took it acts. */
  onLeave?: (() => void) | undefined;
  syntax: NativeSyntax;
  catalog: SqlCatalog;
  /** The editor's accessible name. */
  label: string;
  /** The id of what describes it: how to leave it, how to run. */
  describedBy: string;
  placeholder: string;
  readOnly?: boolean;
  /** Places in the text problems name, marked until others are given. */
  problems?: readonly number[] | undefined;
  handle?: RefObject<EditorHandle | null> | undefined;
}

/** Marks a change the page made, which is not the person's to report back. */
const fromPage = Annotation.define<boolean>();

const tagMark = Decoration.mark({ class: "sql-editor__tag" });
const clauseMark = Decoration.mark({ class: "sql-editor__clause" });
const problemMark = Decoration.mark({ class: "sql-editor__problem" });

/** The tags of the text, and its optional clauses' brackets, as the server reads them, marked. */
function tagMarks(syntax: NativeSyntax): Extension {
  const marks = (view: EditorView): DecorationSet => {
    const text = view.state.doc.toString();
    const tags = tagsInText(text, syntax).uses.map(
      (use): Range<Decoration> => tagMark.range(use.start, use.end),
    );
    const brackets = clauseBrackets(text, syntax).map(
      (at): Range<Decoration> => clauseMark.range(at, at + 2),
    );
    return Decoration.set([...tags, ...brackets], true);
  };
  return ViewPlugin.fromClass(
    class {
      decorations: DecorationSet;
      constructor(view: EditorView) {
        this.decorations = marks(view);
      }
      update(update: ViewUpdate) {
        if (update.docChanged) this.decorations = marks(update.view);
      }
    },
    { decorations: (plugin) => plugin.decorations },
  );
}

/**
 * Text typed over a selection, put in by the editor rather than by the
 * browser. Replacing a selection in editable text itself, Chrome writes a
 * `style` attribute to keep the look of what it removed, which the page's
 * policy refuses (`style-src-attr 'none'`). The editor's input handlers
 * (brackets around a selection) see it first, and completion sees typing.
 * Typing at a cursor, and composing text, stay the browser's.
 *
 * What is typed over is what the browser says it will replace. The
 * editor's own selection lags that when a selection is made and typed over
 * in one go, as a tool filling the field in does: the editor hears of a
 * selection a task after it is made.
 */
const typeOverSelection = EditorView.domEventHandlers({
  beforeinput(event, view) {
    const text = event.data;
    if (event.inputType !== "insertText" || text === null || event.isComposing) return false;
    const replaced = replacedByBrowser(event, view);
    const heard = view.state.selection.main;
    if (replaced !== null && (replaced.from !== heard.from || replaced.to !== heard.to))
      view.dispatch({
        selection: EditorSelection.range(replaced.from, replaced.to),
        userEvent: "select",
      });
    const { state } = view;
    if (state.selection.ranges.every((range) => range.empty)) return false;
    event.preventDefault();
    const insert = () =>
      state.update(state.replaceSelection(text), {
        userEvent: "input.type",
        scrollIntoView: true,
      });
    const { from, to } = state.selection.main;
    const handled = state
      .facet(EditorView.inputHandler)
      .some((handler) => handler(view, from, to, text, insert));
    if (!handled) view.dispatch(insert());
    return true;
  },
});

/**
 * The part of the text the browser is about to replace: the range the event
 * names, or, where it names none (Chrome names none for text put in without
 * keys), the document's selection, which is what typing replaces. Null when
 * that is not inside the editor's text.
 */
function replacedByBrowser(
  event: InputEvent,
  view: EditorView,
): { from: number; to: number } | null {
  const named =
    typeof event.getTargetRanges === "function" ? event.getTargetRanges()[0] : undefined;
  const selection = view.dom.ownerDocument.getSelection();
  const ends =
    named !== undefined
      ? {
          startNode: named.startContainer,
          startOffset: named.startOffset,
          endNode: named.endContainer,
          endOffset: named.endOffset,
        }
      : selection !== null && selection.anchorNode !== null && selection.focusNode !== null
        ? {
            startNode: selection.anchorNode,
            startOffset: selection.anchorOffset,
            endNode: selection.focusNode,
            endOffset: selection.focusOffset,
          }
        : null;
  if (ends === null) return null;
  const content = view.contentDOM;
  if (!content.contains(ends.startNode) || !content.contains(ends.endNode)) return null;
  const start = view.posAtDOM(ends.startNode, ends.startOffset);
  const end = view.posAtDOM(ends.endNode, ends.endOffset);
  return { from: Math.min(start, end), to: Math.max(start, end) };
}

const setProblems = StateEffect.define<readonly number[]>();

/**
 * The places problems name: a word's length from each (the character
 * before one at the end of a line), kept in place as the text changes.
 */
const problemField = StateField.define<DecorationSet>({
  create: () => Decoration.none,
  update(marks, transaction) {
    let next = marks.map(transaction.changes);
    for (const effect of transaction.effects) {
      if (!effect.is(setProblems)) continue;
      const doc = transaction.state.doc;
      const ranges: Range<Decoration>[] = [];
      for (const at of effect.value) {
        if (at > doc.length) continue;
        const line = doc.lineAt(at);
        const word = /^[^\s,;()]+/.exec(line.text.slice(at - line.from))?.[0].length ?? 0;
        const end = Math.min(line.to, at + Math.max(word, 1));
        if (end > at) ranges.push(problemMark.range(at, end));
        else if (at > line.from) ranges.push(problemMark.range(at - 1, at));
      }
      next = Decoration.set(ranges, true);
    }
    return next;
  },
  provide: (field) => EditorView.decorations.from(field),
});

/** The language: SQL as the engine writes it, with its tables and fields to complete. */
function language(syntax: NativeSyntax, catalog: SqlCatalog): Extension {
  const dialect = SQLDialect.define(highlightRules(syntax));
  return [
    sql({ dialect, upperCaseKeywords: true }),
    dialect.language.data.of({ autocomplete: catalogCompletion(catalog, syntax) }),
    tagMarks(syntax),
  ];
}

export default function CodeEditor({
  text,
  onText,
  onSelected,
  onRun,
  onLeave,
  syntax,
  catalog,
  label,
  describedBy,
  placeholder: hint,
  readOnly = false,
  problems,
  handle,
}: CodeEditorProps) {
  const parent = useRef<HTMLDivElement>(null);
  const view = useRef<EditorView | null>(null);
  // What the editor last told the page, so the page's echo of it is not taken back.
  const reported = useRef(text);
  const latest = useRef({ onText, onSelected, onRun, onLeave });
  latest.current = { onText, onSelected, onRun, onLeave };
  const languages = useRef(new Compartment());
  const editable = useRef(new Compartment());
  const described = useRef(new Compartment());

  useEffect(() => {
    const host = parent.current;
    if (!host) return;
    let selected = false;
    const editor = new EditorView({
      parent: host,
      state: EditorState.create({
        doc: text,
        extensions: [
          EditorView.cspNonce.of(styleNonce() ?? ""),
          lineNumbers(),
          highlightSpecialChars(),
          history(),
          drawSelection(),
          indentOnInput(),
          bracketMatching(),
          closeBrackets(),
          autocompletion({ icons: false }),
          search({ top: true }),
          syntaxHighlighting(classHighlighter),
          EditorView.lineWrapping,
          placeholder(hint),
          problemField,
          typeOverSelection,
          languages.current.of(language(syntax, catalog)),
          editable.current.of([
            EditorState.readOnly.of(readOnly),
            EditorView.editable.of(!readOnly),
          ]),
          described.current.of(
            EditorView.contentAttributes.of({
              "aria-label": label,
              "aria-describedby": describedBy,
            }),
          ),
          Prec.highest(
            keymap.of([
              {
                key: "Mod-Enter",
                run: (editor) => {
                  closeCompletion(editor);
                  latest.current.onRun();
                  return true;
                },
              },
            ]),
          ),
          keymap.of([
            ...closeBracketsKeymap,
            ...defaultKeymap,
            ...searchKeymap,
            ...historyKeymap,
            ...completionKeymap,
            // Tab takes the completion offered, as the formula field's does; otherwise it indents.
            { key: "Tab", run: acceptCompletion },
            indentWithTab,
          ]),
          EditorView.domEventHandlers({
            blur: (event, editor) => {
              // A completion still reading the catalog would open after focus left, over the
              // page; CodeMirror closes only one already open.
              const to = event.relatedTarget;
              if (!(to instanceof Node && editor.dom.contains(to))) closeCompletion(editor);
              latest.current.onLeave?.();
              return false;
            },
          }),
          EditorView.updateListener.of((update) => {
            if (
              update.docChanged &&
              !update.transactions.some((transaction) => transaction.annotation(fromPage))
            ) {
              const next = update.state.doc.toString();
              reported.current = next;
              latest.current.onText(next);
            }
            if (update.selectionSet || update.docChanged) {
              const now = !update.state.selection.main.empty;
              if (now !== selected) {
                selected = now;
                latest.current.onSelected?.(now);
              }
            }
          }),
        ],
      }),
    });
    view.current = editor;
    return () => {
      editor.destroy();
      view.current = null;
    };
    // The editor is made once; what changes later is given to it below.
  }, []);

  // The page's text, when it is not what the editor holds or last reported: undo, back, forward.
  useEffect(() => {
    const editor = view.current;
    if (!editor || text === reported.current) return;
    reported.current = text;
    if (text === editor.state.doc.toString()) return;
    editor.dispatch({
      changes: { from: 0, to: editor.state.doc.length, insert: text },
      // The page's own step (its undo, back, forward) is not one of the editor's to undo.
      annotations: [fromPage.of(true), Transaction.addToHistory.of(false)],
    });
  }, [text]);

  useEffect(() => {
    view.current?.dispatch({
      effects: languages.current.reconfigure(language(syntax, catalog)),
    });
  }, [syntax, catalog]);

  useEffect(() => {
    view.current?.dispatch({
      effects: [
        editable.current.reconfigure([
          EditorState.readOnly.of(readOnly),
          EditorView.editable.of(!readOnly),
        ]),
        described.current.reconfigure(
          EditorView.contentAttributes.of({ "aria-label": label, "aria-describedby": describedBy }),
        ),
      ],
    });
  }, [readOnly, label, describedBy]);

  const places = (problems ?? []).join(",");
  useEffect(() => {
    view.current?.dispatch({ effects: setProblems.of(problems ?? []) });
  }, [places]);

  useImperativeHandle(
    handle,
    () => ({
      insert(inserted) {
        const editor = view.current;
        if (!editor) return;
        editor.dispatch(editor.state.replaceSelection(inserted), { scrollIntoView: true });
        editor.focus();
      },
      goTo(at) {
        const editor = view.current;
        if (!editor) return;
        const place = Math.min(at, editor.state.doc.length);
        editor.dispatch({
          selection: EditorSelection.cursor(place),
          effects: EditorView.scrollIntoView(place, { y: "center" }),
        });
        editor.focus();
      },
      focus() {
        view.current?.focus();
      },
      selection() {
        const editor = view.current;
        const range = editor?.state.selection.main;
        if (!editor || !range || range.empty) return null;
        return { text: editor.state.sliceDoc(range.from, range.to), from: range.from };
      },
    }),
    [],
  );

  return <div className="sql-editor__code" ref={parent} />;
}
