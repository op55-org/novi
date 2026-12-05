import { CircleAlert, RotateCcw } from "lucide-react";
import { type KeyboardEvent, useEffect, useId, useRef, useState } from "react";
import { t } from "../../../i18n/index.ts";
import { Button, LinkButton, Spinner, TextArea, TextField } from "../../../ui/index.ts";

/**
 * The controls of the data model screen: text edited in place, the mark of
 * an administrator's edit with its way back to what sync found, and the
 * message of a save that failed.
 */

export interface InlineTextProps {
  value: string;
  /** Names the control for assistive technology: "Display name of Created at". */
  label: string;
  /** Saves the text; rejects with what went wrong, and the text stays as typed. */
  onSave: (text: string) => Promise<unknown>;
  multiline?: boolean;
  /** Empty text is refused with this message; without it, empty text saves as none. */
  requiredMessage?: string;
  placeholder?: string;
  /** `title` for a table's name, `name` for a field's. */
  look?: "title" | "name" | "text";
  /** Ids of text that describes the control (its database name). */
  describedBy?: string;
  maxLength?: number;
}

/**
 * Text that reads as text and is edited where it is: Enter or leaving it
 * saves, Escape puts it back. A save that fails keeps what was typed and
 * says why, under it.
 */
export function InlineText({
  value,
  label,
  onSave,
  multiline = false,
  requiredMessage,
  placeholder,
  look = "text",
  describedBy,
  maxLength,
}: InlineTextProps) {
  const [draft, setDraft] = useState(value);
  const [editing, setEditing] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const errorId = useId();

  // What the server says wins while nobody is typing here and nothing typed is unsaved.
  useEffect(() => {
    if (!editing && !busy && error === null) setDraft(value);
  }, [value, editing, busy, error]);

  const save = async () => {
    setEditing(false);
    const text = draft.trim();
    if (text === value.trim()) {
      setError(null);
      setDraft(value);
      return;
    }
    if (text === "" && requiredMessage) {
      setError(requiredMessage);
      return;
    }
    setBusy(true);
    setError(null);
    try {
      await onSave(text);
    } catch (caught) {
      setError(
        caught instanceof Error ? caught.message : t("Novi could not save this. Try again."),
      );
    } finally {
      setBusy(false);
    }
  };

  const onKeyDown = (event: KeyboardEvent<HTMLInputElement | HTMLTextAreaElement>) => {
    if (event.key === "Escape") {
      event.preventDefault();
      setDraft(value);
      setError(null);
      setEditing(false);
      (event.target as HTMLElement).blur();
    } else if (event.key === "Enter" && (!multiline || event.metaKey || event.ctrlKey)) {
      event.preventDefault();
      void save();
    }
  };

  const shared = {
    value: draft,
    "aria-label": label,
    "aria-describedby":
      [error ? errorId : null, describedBy].filter(Boolean).join(" ") || undefined,
    invalid: error !== null,
    "aria-busy": busy || undefined,
    placeholder,
    maxLength,
    onFocus: () => setEditing(true),
    onBlur: () => void save(),
    onKeyDown,
  };
  return (
    <div className="dm-inline" data-look={look}>
      <div className="dm-inline__control">
        {multiline ? (
          <TextArea
            {...shared}
            rows={2}
            onChange={(event) => {
              setEditing(true);
              setDraft(event.target.value);
            }}
          />
        ) : (
          <TextField
            {...shared}
            autoComplete="off"
            spellCheck={look === "text"}
            onChange={(event) => {
              setEditing(true);
              setDraft(event.target.value);
            }}
          />
        )}
        {busy ? <Spinner className="dm-inline__busy" label={t("Saving")} /> : null}
      </div>
      {error ? (
        <p className="dm-error" id={errorId} role="alert">
          <CircleAlert aria-hidden />
          <span>{error}</span>
        </p>
      ) : null}
    </div>
  );
}

export interface EditedMarkProps {
  edited: boolean;
  /** What was edited, for the button's label: "Display name of Created at". */
  what: string;
  onPutBack: () => Promise<unknown>;
}

/**
 * Says that an administrator changed this value, which sync then leaves
 * alone, and puts it back to what sync found.
 */
export function EditedMark({ edited, what, onPutBack }: EditedMarkProps) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const mounted = useRef(true);
  useEffect(
    () => () => {
      mounted.current = false;
    },
    [],
  );
  if (!edited) return null;
  const putBack = async () => {
    setBusy(true);
    setError(null);
    try {
      await onPutBack();
    } catch (caught) {
      if (mounted.current) setError(caught instanceof Error ? caught.message : t("Try again."));
    } finally {
      if (mounted.current) setBusy(false);
    }
  };
  return (
    <span className="dm-edited">
      <span className="dm-edited__mark">
        <span className="dm-edited__dot" aria-hidden />
        {t("Edited")}
      </span>
      <LinkButton
        className="dm-edited__back"
        onClick={() => void putBack()}
        disabled={busy}
        aria-label={t("Put back what sync found for {what}", { what })}
      >
        <RotateCcw aria-hidden />
        {t("Put back")}
      </LinkButton>
      {error ? (
        <span className="dm-error" role="alert">
          <CircleAlert aria-hidden />
          {error}
        </span>
      ) : null}
    </span>
  );
}

/** Why a value was not saved, with a way to try again or give it up. */
export function SaveError({
  error,
  onRetry,
  onDiscard,
}: {
  error: unknown;
  onRetry: () => void;
  onDiscard: () => void;
}) {
  if (!error) return null;
  return (
    <div className="dm-error" role="alert">
      <CircleAlert aria-hidden />
      <span>
        {error instanceof Error ? error.message : t("Novi could not save this.")}{" "}
        <Button size="compact" variant="quiet" onClick={onRetry}>
          {t("Try again")}
        </Button>
        <Button size="compact" variant="quiet" onClick={onDiscard}>
          {t("Keep what was saved")}
        </Button>
      </span>
    </div>
  );
}
