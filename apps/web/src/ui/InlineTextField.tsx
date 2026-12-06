import { type FocusEvent, type KeyboardEvent, useRef } from "react";
import { TextArea, TextField } from "./TextField.tsx";

export interface InlineTextFieldProps {
  /** What is typed. */
  value: string;
  onChange: (text: string) => void;
  /**
   * Keep `text`: Enter was pressed (with Ctrl or ⌘ when `multiline`), or the
   * field was left. Not called again on leaving when nothing was typed
   * since Enter.
   */
  onSave: (text: string) => void;
  /**
   * Escape: put back what is saved. The field is then left, and leaving it
   * this way saves nothing.
   */
  onDrop: () => void;
  /** Several lines: Enter starts a new line. */
  multiline?: boolean;
  /** Lines shown when `multiline`. */
  rows?: number;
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
 * empty, is the page's to ignore or refuse).
 */
export function InlineTextField({
  value,
  onChange,
  onSave,
  onDrop,
  multiline = false,
  rows = 2,
  size,
  onFocus,
  ...rest
}: InlineTextFieldProps) {
  // Escape leaves the field, and the blur that causes must not save what was dropped.
  const dropping = useRef(false);
  // What Enter last saved, so leaving right after does not save it twice.
  const saved = useRef<string | null>(null);

  const onKeyDown = (event: KeyboardEvent<HTMLInputElement | HTMLTextAreaElement>) => {
    if (event.key === "Escape") {
      event.preventDefault();
      dropping.current = true;
      onDrop();
      event.currentTarget.blur();
    } else if (event.key === "Enter" && (!multiline || event.metaKey || event.ctrlKey)) {
      event.preventDefault();
      saved.current = event.currentTarget.value;
      onSave(event.currentTarget.value);
    }
  };
  const onBlur = (event: FocusEvent<HTMLInputElement | HTMLTextAreaElement>) => {
    const text = event.currentTarget.value;
    if (dropping.current) {
      dropping.current = false;
      return;
    }
    if (saved.current === text) return;
    onSave(text);
  };
  const shared = {
    ...rest,
    value,
    onKeyDown,
    onBlur,
    onFocus: (event: FocusEvent<HTMLInputElement & HTMLTextAreaElement>) => {
      dropping.current = false;
      saved.current = null;
      onFocus?.(event);
    },
  };
  return multiline ? (
    <TextArea {...shared} rows={rows} onChange={(event) => onChange(event.target.value)} />
  ) : (
    <TextField
      {...shared}
      {...(size === undefined ? {} : { size })}
      onChange={(event) => onChange(event.target.value)}
    />
  );
}
