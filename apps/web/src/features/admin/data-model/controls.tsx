import { CircleAlert, RotateCcw } from "lucide-react";
import { useId, useState } from "react";
import { t } from "../../../i18n/index.ts";
import { Button, InlineTextField, LinkButton, Spinner } from "../../../ui/index.ts";
import { type PendingSave, useModelSaves } from "./saves.tsx";

/**
 * The controls of the data model screen: text edited in place, the mark of
 * an administrator's edit with its way back to what sync found, and the
 * message of a save that failed. What is not saved yet, and why, comes
 * from the source's saves (`saves.tsx`), not from the control.
 */

export interface InlineTextProps {
  /** What is saved. */
  value: string;
  /** The change of this text not saved yet, if any. */
  pending: PendingSave | undefined;
  /** Names the control for assistive technology: "Display name of Created at". */
  label: string;
  /** Saves the text. */
  onSave: (text: string) => void;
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

/** The text a change not saved yet shows, or the saved text. */
function textOf(value: string, pending: PendingSave | undefined): string {
  if (!pending?.value) return value;
  const shown = pending.value.shown;
  return typeof shown === "string" ? shown : "";
}

/**
 * Text that reads as text and is edited where it is: Enter or leaving it
 * saves, Escape puts back what it showed and saves nothing. A save that
 * fails keeps what was typed and says why, under it, with Retry.
 */
export function InlineText({
  value,
  pending,
  label,
  onSave,
  multiline = false,
  requiredMessage,
  placeholder,
  look = "text",
  describedBy,
  maxLength,
}: InlineTextProps) {
  const [draft, setDraft] = useState<string | null>(null);
  const [refused, setRefused] = useState<string | null>(null);
  const errorId = useId();
  const shown = textOf(value, pending);
  const failed = pending?.status === "failed";
  const busy = pending !== undefined && !failed;

  const save = (typed: string) => {
    setDraft(null);
    const text = typed.trim();
    if (text === shown.trim() && !failed) {
      setRefused(null);
      return;
    }
    if (text === "" && requiredMessage) {
      setDraft(typed);
      setRefused(requiredMessage);
      return;
    }
    setRefused(null);
    onSave(text);
  };

  const invalid = refused !== null || failed;
  return (
    <div className="dm-inline" data-look={look}>
      <div className="dm-inline__control">
        <InlineTextField
          value={draft ?? shown}
          aria-label={label}
          aria-describedby={
            [invalid ? errorId : null, describedBy].filter(Boolean).join(" ") || undefined
          }
          invalid={invalid}
          aria-busy={busy || undefined}
          placeholder={placeholder}
          maxLength={maxLength}
          multiline={multiline}
          autoComplete={multiline ? undefined : "off"}
          spellCheck={multiline ? undefined : look === "text"}
          onChange={setDraft}
          onSave={save}
          onDrop={() => {
            setDraft(null);
            setRefused(null);
          }}
        />
        {busy ? <Spinner className="dm-inline__busy" label={t("Saving")} /> : null}
      </div>
      {refused ? (
        <p className="dm-error" id={errorId} role="alert">
          <CircleAlert aria-hidden />
          <span>{refused}</span>
        </p>
      ) : (
        <SaveError save={pending} id={errorId} />
      )}
    </div>
  );
}

export interface EditedMarkProps {
  edited: boolean;
  /** What was edited, for the button's label: "Display name of Created at". */
  what: string;
  /** Whether a change of this property is on its way. */
  busy?: boolean;
  onPutBack: () => void;
}

/**
 * Says that an administrator changed this value, which sync then leaves
 * alone, and puts it back to what sync found. A putting back that fails
 * says so where the property's other failures do.
 */
export function EditedMark({ edited, what, busy = false, onPutBack }: EditedMarkProps) {
  if (!edited) return null;
  return (
    <span className="dm-edited">
      <span className="dm-edited__mark">
        <span className="dm-edited__dot" aria-hidden />
        {t("Edited")}
      </span>
      <LinkButton
        className="dm-edited__back"
        onClick={onPutBack}
        disabled={busy}
        aria-label={t("Put back what sync found for {what}", { what })}
      >
        <RotateCcw aria-hidden />
        {t("Put back")}
      </LinkButton>
    </span>
  );
}

/** Why a change was not saved, with a way to try again or keep what was saved. */
export function SaveError({ save, id }: { save: PendingSave | undefined; id?: string }) {
  const saves = useModelSaves();
  if (save?.status !== "failed") return null;
  const error = save.error;
  return (
    <div className="dm-error" role="alert" id={id}>
      <CircleAlert aria-hidden />
      <span>
        {error instanceof Error ? error.message : t("Novi could not save this.")}{" "}
        <Button size="compact" variant="quiet" onClick={() => saves.retry(save)}>
          {t("Try again")}
        </Button>
        <Button size="compact" variant="quiet" onClick={() => saves.discard(save)}>
          {t("Keep what was saved")}
        </Button>
      </span>
    </div>
  );
}
