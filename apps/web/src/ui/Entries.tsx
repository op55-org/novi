import "./Entries.css";
import { markBlanks } from "@novi/query";
import { X } from "lucide-react";
import { IconButton } from "./IconButton.tsx";
import { TextArea, TextField, type TextFieldProps } from "./TextField.tsx";

/** One value among entries: its text, and a key that stays its own while others come and go. */
export interface Entry {
  key: string;
  text: string;
}

export interface EntriesProps {
  entries: readonly Entry[];
  /** What is typed in the field and is not an entry yet. */
  typing: string;
  onTyping: (text: string) => void;
  /** Makes what is typed an entry: Enter, with something typed. */
  onAdd: () => void;
  onRemove: (key: string) => void;
  /** Names the list of entries ("Values of team"). */
  listLabel: string;
  /** Names the button that removes an entry, from its text. */
  removeLabel: (text: string) => string;
  /** The field's own properties: its name, placeholder, validity, description. */
  field?: Pick<
    TextFieldProps,
    "placeholder" | "invalid" | "aria-label" | "aria-describedby" | "disabled"
  >;
  /** Preserve line breaks until the caller reads the names on Enter. */
  lines?: boolean;
}

/**
 * Several values of text, each an entry of its own with a field to type
 * the next. A value is kept exactly as typed, so one may hold commas and
 * blanks; blanks at either end are marked so they can be seen. Enter makes
 * what is typed an entry; with nothing typed it is left to the form.
 */
export function Entries({
  entries,
  typing,
  onTyping,
  onAdd,
  onRemove,
  listLabel,
  removeLabel,
  field,
  lines,
}: EntriesProps) {
  const Input = lines ? TextArea : TextField;
  return (
    <div className="ui-entries">
      <EntryList
        entries={entries}
        listLabel={listLabel}
        removeLabel={removeLabel}
        onRemove={onRemove}
      />
      <Input
        rows={lines ? 1 : undefined}
        autoComplete="off"
        spellCheck={false}
        {...field}
        value={typing}
        onChange={(event) => onTyping(event.target.value)}
        onKeyDown={(event) => {
          if (
            event.key !== "Enter" ||
            typing === "" ||
            (lines && event.shiftKey) ||
            event.nativeEvent.isComposing
          )
            return;
          event.preventDefault();
          onAdd();
        }}
      />
    </div>
  );
}

/** The chosen names, including any entered by hand, each removable on its own. */
export function EntryList({
  entries,
  listLabel,
  removeLabel,
  onRemove,
  disabled,
}: Pick<EntriesProps, "entries" | "listLabel" | "removeLabel" | "onRemove"> & {
  disabled?: boolean | undefined;
}) {
  return entries.length > 0 ? (
    <ul className="ui-entries__list" aria-label={listLabel}>
      {entries.map((entry) => (
        <li key={entry.key} className="ui-entry">
          <span className="ui-entry__text">{markBlanks(entry.text)}</span>
          <IconButton
            size="compact"
            disabled={disabled}
            variant="quiet"
            label={removeLabel(entry.text)}
            icon={<X />}
            onClick={() => onRemove(entry.key)}
          />
        </li>
      ))}
    </ul>
  ) : null;
}
