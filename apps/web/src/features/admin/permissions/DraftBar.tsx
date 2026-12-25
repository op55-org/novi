import { isNoviError } from "@novi/core";
import { useBlocker } from "@tanstack/react-router";
import { type ReactNode, useState } from "react";
import { ConflictDialog, LeaveDialog, useFormSave } from "../../../app/saving.tsx";
import { t } from "../../../i18n/index.ts";
import { Button, Dialog, DialogError, DialogFooter, useToast } from "../../../ui/index.ts";
import { ReviewContext } from "./effects.tsx";

export interface DraftBarProps {
  /**
   * Each change, as a sentence: "Analysts can now build questions on
   * Sales.", with what it does where that is not what it says.
   */
  changes: readonly ReactNode[];
  /** Saves the changes; rejects with the server's refusal. */
  onSave: () => Promise<void>;
  /** Forgets the changes. */
  onDiscard: () => void;
  /** Reads what someone else saved and forgets the changes. */
  onTakeTheirs: () => Promise<void>;
  /** Reads what someone else saved and puts the changes on top of it. */
  onKeepMine: () => Promise<void>;
  /** What the changes are to, for someone leaving: "the permissions on Sales". */
  subject: string;
}

/**
 * The changes held on a permissions screen: how many there are, Discard,
 * and Save, which lists them before they are saved. A save someone else got
 * ahead of offers to keep these changes on top of theirs, or to drop them.
 * Leaving with changes asks first, during a save too.
 */
export function DraftBar({
  changes,
  onSave,
  onDiscard,
  onTakeTheirs,
  onKeepMine,
  subject,
}: DraftBarProps) {
  const toast = useToast();
  const { run, saving, leave } = useFormSave();
  const [reviewing, setReviewing] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const [conflict, setConflict] = useState(false);
  const dirty = changes.length > 0;

  const blocker = useBlocker({
    shouldBlockFn: ({ current, next }) =>
      current.pathname !== next.pathname ||
      JSON.stringify(current.search) !== JSON.stringify(next.search),
    disabled: !dirty,
    enableBeforeUnload: dirty,
    withResolver: true,
  });

  const save = () => {
    setError(null);
    return run(onSave, {
      take: () => setReviewing(false),
      saved: () => toast({ tone: "success", title: t("Saved") }),
      failed: (caught) => {
        if (isNoviError(caught) && caught.code === "conflict") {
          setReviewing(false);
          setConflict(true);
        } else setError(caught);
      },
      left: {
        saved: () => t("Saved {subject}", { subject }),
        failed: t("Novi could not save {subject}", { subject }),
      },
    });
  };

  return (
    <>
      {dirty ? (
        <section className="perm-draft" aria-label={t("Changes not saved")} data-toast-clear="">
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
        <ReviewContext.Provider value={() => setReviewing(false)}>
          <ul className="perm-review">
            {changes.map((change, index) => (
              <li key={index}>{change}</li>
            ))}
          </ul>
        </ReviewContext.Provider>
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
        title={t("Someone else saved these permissions")}
        onClose={() => setConflict(false)}
        onTakeTheirs={onTakeTheirs}
        onKeepMine={onKeepMine}
      />
      <LeaveDialog
        blocker={blocker}
        sent={saving}
        unsaved={dirty}
        lost={t("Your changes to {subject} will be lost.", { subject })}
        onLeave={leave}
      />
    </>
  );
}
