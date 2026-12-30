import "./InlineTextField.css";
import {
  type FocusEvent,
  type KeyboardEvent,
  type ReactNode,
  useEffect,
  useId,
  useRef,
  useState,
} from "react";
import { t } from "../i18n/index.ts";
import { LinkButton } from "./Link.tsx";
import { useDrawn } from "./refs.ts";
import { errorMessage } from "./States.tsx";
import { TextArea, TextField } from "./TextField.tsx";

export interface InlineTextFieldProps {
  /** What is typed. */
  value: string;
  onChange: (text: string) => void;
  /**
   * Keep `text`: Enter was pressed (with Ctrl or ⌘ when `multiline`), or the
   * field was left. Not called again on leaving when nothing was typed
   * since Enter.
   *
   * Return the save's promise when the page sends one. Until it settles,
   * the field is a save on its way: Enter, leaving it, and Retry do
   * nothing, decided at the press. When it fails, the field keeps what was
   * typed (the page must not put the saved text back) and says why under
   * it, with Retry; the page says nothing more. Returning nothing says
   * there is nothing to save (the text is the saved one again), and a
   * failure still shown goes.
   */
  // biome-ignore lint/suspicious/noConfusingVoidType: a page whose saves the field need not wait for returns nothing at all.
  onSave: (text: string) => void | Promise<unknown>;
  /**
   * Escape: put back what is saved. The field is then left, and leaving it
   * this way saves nothing.
   */
  onDrop: () => void;
  /**
   * Whether what is typed differs from what is saved, as the page compares
   * them. Once it does not, there is nothing left to save: a failure still
   * shown goes at once, with the keyboard still in the field. A page that
   * does not say has it go when the field is left.
   */
  changed?: boolean;
  /**
   * Text submitted before the page was loaded again and not saved yet: the
   * field sends it once when it appears, as Enter would, and shows its
   * progress and failure as any save's.
   */
  resend?: string | undefined;
  /** Several lines: Enter starts a new line. */
  multiline?: boolean;
  /**
   * One line of text that takes as many to show as it needs, such as a
   * long title: Enter saves, and it holds no line breaks.
   */
  wraps?: boolean;
  /** Lines shown when `multiline`. */
  rows?: number;
  /**
   * What the field is drawn in, such as the heading it edits; its failure
   * is said after it, not inside it.
   */
  frame?: (field: ReactNode) => ReactNode;
  className?: string;
  id?: string;
  "aria-label"?: string;
  "aria-describedby"?: string;
  "aria-busy"?: boolean;
  invalid?: boolean;
  placeholder?: string;
  maxLength?: number;
  readOnly?: boolean;
  disabled?: boolean;
  /** The size of a one-line field. */
  size?: "default" | "compact";
  spellCheck?: boolean;
  autoComplete?: string;
  onFocus?: (event: FocusEvent<HTMLInputElement | HTMLTextAreaElement>) => void;
}

/**
 * Text that reads as text and is edited where it is, such as a title.
 * Enter or leaving the field saves; Escape puts back what is saved and
 * leaves the field without saving. The page keeps what is typed and
 * decides what saving it means (a text the same as the saved one, or
 * empty, is the page's to ignore or refuse). One save at a time: while
 * the save the page returned is on its way, nothing sends another.
 */
export function InlineTextField({
  value,
  onChange,
  onSave,
  onDrop,
  changed = true,
  resend,
  multiline = false,
  wraps = false,
  rows = 2,
  size,
  frame,
  onFocus,
  ...rest
}: InlineTextFieldProps) {
  // Escape leaves the field, and the blur that causes must not save what was dropped.
  const dropping = useRef(false);
  // What Enter last saved, so leaving right after does not save it twice.
  const saved = useRef<string | null>(null);
  // A save on its way, decided at the press: a second press before the page draws again sends nothing.
  const sending = useRef(false);
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<{ text: string; error: unknown } | null>(null);
  if (!changed && failure !== null) setFailure(null);
  const live = useDrawn();
  const errorId = useId();

  const save = (text: string) => {
    if (sending.current) return;
    const answer = onSave(text);
    if (!(answer instanceof Promise)) {
      setFailure(null);
      return;
    }
    sending.current = true;
    setBusy(true);
    setFailure(null);
    answer.then(
      () => {
        if (live.current) setFailure(null);
      },
      (error: unknown) => {
        if (live.current) setFailure({ text, error });
      },
    );
    void answer
      .catch(() => undefined)
      .finally(() => {
        sending.current = false;
        if (live.current) setBusy(false);
      });
  };

  const resent = useRef(false);
  useEffect(() => {
    if (resend === undefined || resent.current) return;
    resent.current = true;
    save(resend);
  }, []);

  const onKeyDown = (event: KeyboardEvent<HTMLInputElement | HTMLTextAreaElement>) => {
    if (event.key === "Escape") {
      event.preventDefault();
      // Nothing is being edited while a save is on its way: Escape only leaves.
      if (!sending.current) {
        dropping.current = true;
        setFailure(null);
        onDrop();
      } else dropping.current = true;
      event.currentTarget.blur();
    } else if (event.key === "Enter" && (!multiline || event.metaKey || event.ctrlKey)) {
      event.preventDefault();
      if (sending.current) return;
      saved.current = event.currentTarget.value;
      save(event.currentTarget.value);
    }
  };
  const onBlur = (event: FocusEvent<HTMLInputElement | HTMLTextAreaElement>) => {
    const text = event.currentTarget.value;
    if (dropping.current) {
      dropping.current = false;
      return;
    }
    if (sending.current || saved.current === text) return;
    save(text);
  };
  const failed = failure !== null;
  const shared = {
    ...rest,
    value,
    readOnly: rest.readOnly || busy,
    invalid: rest.invalid || failed,
    "aria-busy": rest["aria-busy"] || busy || undefined,
    "aria-describedby":
      [failed ? errorId : null, rest["aria-describedby"]].filter(Boolean).join(" ") || undefined,
    onKeyDown,
    onBlur,
    onFocus: (event: FocusEvent<HTMLInputElement & HTMLTextAreaElement>) => {
      dropping.current = false;
      saved.current = null;
      onFocus?.(event);
    },
  };
  const field = multiline ? (
    <TextArea {...shared} rows={rows} onChange={(event) => onChange(event.target.value)} />
  ) : wraps ? (
    // As tall as its text, whose copy under it takes the room.
    <span className="ui-inline-wraps" data-text={value}>
      <TextArea
        {...shared}
        rows={1}
        onChange={(event) => onChange(event.target.value.replace(/\s*[\r\n]+\s*/g, " "))}
      />
    </span>
  ) : (
    <TextField
      {...shared}
      {...(size === undefined ? {} : { size })}
      onChange={(event) => onChange(event.target.value)}
    />
  );
  return (
    <>
      {frame ? frame(field) : field}
      {failure ? (
        <span className="ui-inline-field__error" id={errorId} role="alert">
          <span>{errorMessage(failure.error)}</span>
          <LinkButton onClick={() => save(failure.text)}>{t("Retry")}</LinkButton>
        </span>
      ) : null}
    </>
  );
}
