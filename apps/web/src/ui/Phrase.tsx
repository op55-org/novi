import "./Phrase.css";
import { Plus, Trash2 } from "lucide-react";
import { Popover as Primitive } from "radix-ui";
import { type KeyboardEvent, type ReactNode, useId, useState } from "react";
import { t } from "../i18n/index.ts";
import { Button } from "./Button.tsx";
import { cx } from "./cx.ts";
import { PopoverContent } from "./Popover.tsx";
import { Tooltip } from "./Tooltip.tsx";

export interface SentenceProps {
  /** Text and phrases, in reading order. */
  children: ReactNode;
  /** `display` for a question's own page; `title` where there is less room. */
  size?: "display" | "title";
  /** The element; a heading when the sentence names the page. */
  as?: "p" | "h1" | "h2" | "div";
  className?: string;
}

/**
 * A question written as a sentence: "Sum of Total from Orders by Created at:
 * Month". Connecting words are plain text; the parts are `Phrase`s.
 */
export function Sentence({
  children,
  size = "display",
  as: Element = "p",
  className,
}: SentenceProps) {
  return (
    <Element className={cx("ui-sentence", className)} data-size={size}>
      {children}
    </Element>
  );
}

/** What a phrase's editor is given, to close itself when done. */
export interface PhraseEditorApi {
  close: () => void;
}

export interface PhraseProps {
  /** The part as words: "Sum of Total". */
  children: ReactNode;
  /** What kind of part it is, said to assistive technology and naming its editor: "Measure". */
  kind: string;
  /**
   * Its accessible name. By default its kind and its words ("Measure: Sum
   * of Total"), so it is announced with its role in the sentence.
   */
  label?: string;
  /** Whether the editor ends with Done; editors that apply with a button of their own leave it out. */
  done?: boolean;
  /** Edits this part only; shown in a popover anchored to the phrase. */
  editor: ReactNode | ((api: PhraseEditorApi) => ReactNode);
  /** Removes this part. Offered in the editor, and on Delete or Backspace. */
  onRemove?: () => void;
  /** A part not chosen yet: shown as a quieter slot. */
  placeholder?: boolean;
  /** The id of text that describes the part besides its hint, such as what is wrong with it. */
  describedBy?: string | undefined;
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  className?: string;
  /** Shows a state without the pointer or the keyboard, for the component gallery. */
  "data-force"?: "hover" | "focus";
}

/**
 * One editable part of the question sentence. It reads as text (it wraps
 * across lines like the words around it) under a mimosa line, and opens its
 * editor when clicked or activated from the keyboard (Enter or Space).
 * Escape closes the editor and returns focus here.
 */
export function Phrase({
  children,
  kind,
  label,
  done = true,
  editor,
  onRemove,
  placeholder = false,
  describedBy,
  open: controlled,
  onOpenChange,
  className,
  "data-force": force,
}: PhraseProps) {
  const [uncontrolled, setUncontrolled] = useState(false);
  const open = controlled ?? uncontrolled;
  const setOpen = (next: boolean) => {
    if (controlled === undefined) setUncontrolled(next);
    onOpenChange?.(next);
  };
  const hintId = useId();

  const onKeyDown = (event: KeyboardEvent<HTMLSpanElement>) => {
    if (event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      setOpen(!open);
    } else if ((event.key === "Delete" || event.key === "Backspace") && onRemove) {
      event.preventDefault();
      onRemove();
    }
  };

  const api: PhraseEditorApi = { close: () => setOpen(false) };

  return (
    <Primitive.Root open={open} onOpenChange={setOpen}>
      <Primitive.Trigger asChild>
        {/* biome-ignore lint/a11y/useSemanticElements: a button cannot break across lines, and a phrase must wrap like text. */}
        <span
          role="button"
          tabIndex={0}
          className={cx("ui-phrase", className)}
          data-placeholder={placeholder ? "" : undefined}
          data-force={force}
          aria-label={
            label ??
            (typeof children === "string"
              ? t("{kind}: {text}", { kind, text: children })
              : undefined)
          }
          aria-describedby={describedBy ? `${describedBy} ${hintId}` : hintId}
          aria-keyshortcuts={onRemove ? "Delete" : undefined}
          onKeyDown={onKeyDown}
        >
          {children}
        </span>
      </Primitive.Trigger>
      <span id={hintId} hidden>
        {onRemove
          ? t("{kind}. Press Enter to change it, Delete to remove it.", { kind })
          : t("{kind}. Press Enter to change it.", { kind })}
      </span>
      <PopoverContent className="ui-phrase__editor" aria-label={kind}>
        {typeof editor === "function" ? editor(api) : editor}
        <div className="ui-phrase__editor-footer">
          {onRemove ? (
            <Button
              variant="quiet"
              size="compact"
              icon={<Trash2 />}
              onClick={() => {
                setOpen(false);
                onRemove();
              }}
            >
              {t("Remove")}
            </Button>
          ) : null}
          {done ? (
            <Button variant="primary" size="compact" onClick={() => setOpen(false)}>
              {t("Done")}
            </Button>
          ) : null}
        </div>
      </PopoverContent>
    </Primitive.Root>
  );
}

export interface PhraseAddProps {
  /** What it adds, as an action: "Add a filter". Read by assistive technology and shown as a tooltip. */
  label: string;
  /** Words shown beside the plus ("add"); without them it is the plus alone. */
  children?: ReactNode;
  /** Chooses what to add; shown in a popover. */
  editor: ReactNode | ((api: PhraseEditorApi) => ReactNode);
  /** The editor's accessible name; the label by default. */
  title?: string;
  className?: string;
}

/** The `+` where the sentence's grammar allows another part: a measure, a grouping, a filter. */
export function PhraseAdd({ label, children, editor, title, className }: PhraseAddProps) {
  const [open, setOpen] = useState(false);
  const button = (
    <button
      type="button"
      className={cx("ui-phrase-add", className)}
      aria-label={label}
      aria-haspopup="dialog"
    >
      <Plus aria-hidden />
      {children}
    </button>
  );
  return (
    <Primitive.Root open={open} onOpenChange={setOpen}>
      {children ? (
        <Primitive.Trigger asChild>{button}</Primitive.Trigger>
      ) : (
        <Tooltip content={label}>
          <Primitive.Trigger asChild>{button}</Primitive.Trigger>
        </Tooltip>
      )}
      <PopoverContent className="ui-phrase__editor" aria-label={title ?? label}>
        {typeof editor === "function" ? editor({ close: () => setOpen(false) }) : editor}
      </PopoverContent>
    </Primitive.Root>
  );
}
