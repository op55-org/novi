import { isNoviError } from "@novi/core";
import { useBlocker } from "@tanstack/react-router";
import { useState } from "react";
import { t } from "../../../i18n/index.ts";
import { Button, ConfirmDialog, Dialog, DialogError, DialogFooter } from "../../../ui/index.ts";

export interface DraftBarProps {
  /** Each change, as a sentence: "Analysts can now build questions on Sales." */
  changes: readonly string[];
  /** Saves the changes; rejects with the server's refusal. */
  onSave: () => Promise<void>;
  /** Forgets the changes. */
  onDiscard: () => void;
  /** Reads what someone else saved and forgets the changes. */
  onTakeTheirs: () => Promise<void>;
  /** Reads what someone else saved and puts the changes on top of it. */
  onKeepMine: () => Promise<void>;
  /** What the changes are to, for leaving without saving: "the permissions on Sales". */
  subject: string;
}

/**
 * The changes held on a permissions screen: how many there are, Discard,
 * and Save, which lists them before they are saved. A save someone else got
 * ahead of offers to keep these changes on top of theirs, or to drop them.
 * Leaving with changes asks first.
 */
export function DraftBar({
  changes,
  onSave,
  onDiscard,
  onTakeTheirs,
  onKeepMine,
  subject,
}: DraftBarProps) {
  const [reviewing, setReviewing] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const [conflict, setConflict] = useState(false);
  const dirty = changes.length > 0;

  const blocker = useBlocker({
    shouldBlockFn: ({ current, next }) =>
      current.pathname !== next.pathname ||
      JSON.stringify(current.search) !== JSON.stringify(next.search),
    disabled: !dirty || saving,
    enableBeforeUnload: dirty,
    withResolver: true,
  });

  const save = async () => {
    setSaving(true);
    setError(null);
    try {
      await onSave();
      setReviewing(false);
    } catch (caught) {
      if (isNoviError(caught) && caught.code === "conflict") {
        setReviewing(false);
        setConflict(true);
      } else {
        setError(caught);
      }
    } finally {
      setSaving(false);
    }
  };

  return (
    <>
      {dirty ? (
        <section className="perm-draft" aria-label={t("Changes not saved")}>
          <span className="perm-draft__count">
            {t("{count} changes not saved", { count: changes.length })}
          </span>
          <Button variant="quiet" onClick={onDiscard}>
            {t("Discard")}
          </Button>
          <Button variant="primary" onClick={() => setReviewing(true)}>
            {t("Save changes")}
          </Button>
        </section>
      ) : null}
      <Dialog
        open={reviewing}
        onOpenChange={(open) => {
          if (saving) return;
          setReviewing(open);
          if (!open) setError(null);
        }}
        title={t("Save {count} changes?", { count: changes.length })}
        size="medium"
      >
        <ul className="perm-review">
          {changes.map((change, index) => (
            <li key={index}>{change}</li>
          ))}
        </ul>
        <DialogError error={error} />
        <DialogFooter>
          <Button onClick={() => setReviewing(false)} disabled={saving}>
            {t("Cancel")}
          </Button>
          <Button variant="primary" loading={saving} onClick={() => void save()}>
            {t("Save changes")}
          </Button>
        </DialogFooter>
      </Dialog>
      <ConflictDialog
        open={conflict}
        onClose={() => setConflict(false)}
        onTakeTheirs={onTakeTheirs}
        onKeepMine={onKeepMine}
      />
      <ConfirmDialog
        open={blocker.status === "blocked"}
        onOpenChange={(open) => {
          if (!open && blocker.status === "blocked") blocker.reset();
        }}
        title={t("Leave without saving?")}
        description={t("Your changes to {subject} will be lost.", { subject })}
        confirmLabel={t("Leave")}
        tone="danger"
        onConfirm={async () => {
          if (blocker.status === "blocked") blocker.proceed();
        }}
      />
    </>
  );
}

function ConflictDialog({
  open,
  onClose,
  onTakeTheirs,
  onKeepMine,
}: {
  open: boolean;
  onClose: () => void;
  onTakeTheirs: () => Promise<void>;
  onKeepMine: () => Promise<void>;
}) {
  const [busy, setBusy] = useState<"theirs" | "mine" | null>(null);
  const [error, setError] = useState<unknown>(null);
  const run = async (which: "theirs" | "mine", action: () => Promise<void>) => {
    setBusy(which);
    setError(null);
    try {
      await action();
      onClose();
    } catch (caught) {
      setError(caught);
    } finally {
      setBusy(null);
    }
  };
  return (
    <Dialog
      open={open}
      onOpenChange={(next) => (next || busy ? undefined : onClose())}
      title={t("Someone else saved these permissions")}
      description={t("Your changes are not saved yet.")}
    >
      <DialogError error={error} />
      <DialogFooter>
        <Button loading={busy === "theirs"} onClick={() => void run("theirs", onTakeTheirs)}>
          {t("Discard my changes")}
        </Button>
        <Button
          variant="primary"
          loading={busy === "mine"}
          onClick={() => void run("mine", onKeepMine)}
        >
          {t("Keep my changes on top of theirs")}
        </Button>
      </DialogFooter>
    </Dialog>
  );
}
