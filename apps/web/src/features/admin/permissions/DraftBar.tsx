import { isNoviError } from "@novi/core";
import { type ReactNode, useRef, useState } from "react";
import { ConflictDialog, LeaveDialog, useFormSave, useLeaving } from "../../../app/saving.tsx";
import { t } from "../../../i18n/index.ts";
import { Button, Dialog, DialogError, DialogFooter, Notice, useToast } from "../../../ui/index.ts";
import { Clashes, type ClashWords } from "./Clashes.tsx";
import { ReviewContext } from "./effects.tsx";
import type { GrantConflict } from "./useGrantDraft.ts";

export interface DraftBarProps<G> {
  /**
   * Each change that can be saved, as a sentence: "Analysts can now build
   * questions on Sales.", with what it does where that is not what it says,
   * and what a row policy was and becomes.
   */
  changes: readonly ReactNode[];
  /** Each change for something that is gone, with what is: none is saved while these are held. */
  gone: readonly ReactNode[];
  /** Forgets those alone. */
  onDropGone: () => void;
  /** Saves the changes; rejects with the server's refusal. */
  onSave: () => Promise<void>;
  /** Forgets the changes. */
  onDiscard: () => void;
  /** Reads what someone else saved first; `conflict` is then what to choose. */
  onConflict: () => Promise<void>;
  conflict: GrantConflict<G> | null;
  words: ClashWords<G>;
  /** What the changes are to, for someone leaving: "the permissions on Sales". */
  subject: string;
}

/**
 * The changes held on a permissions screen: how many there are, Discard,
 * and Save, which lists them before they are saved. A save someone else got
 * ahead of offers to put these changes together with theirs, once the
 * person chose between what both changed, or to drop them. Leaving with
 * changes asks first, during a save too.
 */
export function DraftBar<G extends { groupId: string }>({
  changes,
  gone,
  onDropGone,
  onSave,
  onDiscard,
  onConflict,
  conflict,
  words,
  subject,
}: DraftBarProps<G>) {
  const toast = useToast();
  const { run, saving, leave } = useFormSave();
  const [reviewing, setReviewing] = useState(false);
  const [error, setError] = useState<unknown>(null);
  // Whether the person went on before every clash was chosen.
  const [tried, setTried] = useState(false);
  const clashes = useRef<HTMLDivElement>(null);
  const count = changes.length + gone.length;
  const dirty = count > 0;

  const leaving = useLeaving({
    unsaved: dirty,
    sent: saving,
    leaves: ({ current, next }) =>
      current.pathname !== next.pathname ||
      JSON.stringify(current.search) !== JSON.stringify(next.search),
  });

  const save = () => {
    setError(null);
    return run(onSave, {
      take: () => setReviewing(false),
      saved: () => toast({ tone: "success", title: t("Saved") }),
      failed: async (caught, signal) => {
        if (isNoviError(caught) && caught.code === "conflict") {
          setTried(false);
          // Not read, what they saved cannot be asked about: the refusal is said, and saving asks again.
          const met = await onConflict().then(
            () => true,
            () => false,
          );
          if (signal.aborted) return;
          if (met) return setReviewing(false);
        }
        setError(caught);
      },
      left: {
        saved: () => t("Saved {subject}", { subject }),
        failed: t("Novi could not save {subject}", { subject }),
      },
    });
  };

  const keepMine = () => {
    if (conflict?.keepMine()) return true;
    setTried(true);
    const open = [...(clashes.current?.querySelectorAll("fieldset") ?? [])].find(
      (each) => !each.querySelector("input:checked"),
    );
    open?.querySelector("input")?.focus();
    return false;
  };

  return (
    <>
      {dirty ? (
        <section className="perm-draft" aria-label={t("Changes not saved")} data-toast-clear="">
          <span className="perm-draft__count">{t("{count} changes not saved", { count })}</span>
          {gone.length > 0 ? (
            <span className="perm-draft__gone">
              {t("{count} of them cannot be saved", { count: gone.length })}
            </span>
          ) : null}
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
          setReviewing(open);
          if (!open) setError(null);
        }}
        held={saving}
        title={
          changes.length > 0
            ? t("Save {count} changes?", { count: changes.length })
            : t("Nothing to save")
        }
        size="medium"
      >
        <ReviewContext.Provider value={() => setReviewing(false)}>
          {changes.length > 0 ? (
            <ul className="perm-review">
              {changes.map((change, index) => (
                <li key={index}>{change}</li>
              ))}
            </ul>
          ) : null}
        </ReviewContext.Provider>
        {gone.length > 0 ? (
          <Notice
            role="alert"
            className="perm-gone"
            action={
              <Button
                onClick={() => {
                  onDropGone();
                  setError(null);
                  if (changes.length === 0) setReviewing(false);
                }}
                disabled={saving}
              >
                {t("Drop {count} changes", { count: gone.length })}
              </Button>
            }
          >
            {gone.map((change, index) => (
              <span key={index} className="perm-gone__change">
                {change}
              </span>
            ))}
          </Notice>
        ) : (
          <DialogError error={error} />
        )}
        <DialogFooter>
          <Button onClick={() => setReviewing(false)} disabled={saving}>
            {t("Cancel")}
          </Button>
          <Button
            variant="primary"
            loading={saving}
            disabled={gone.length > 0}
            onClick={() => void save()}
          >
            {t("Save changes")}
          </Button>
        </DialogFooter>
      </Dialog>
      <ConflictDialog
        open={conflict !== null}
        title={t("Someone else saved these permissions")}
        onClose={() => conflict?.putAside()}
        onTakeTheirs={() => conflict?.takeTheirs()}
        onKeepMine={keepMine}
        choices={
          conflict && conflict.clashes.length > 0 ? (
            <Clashes conflict={conflict} words={words} tried={tried} ref={clashes} />
          ) : null
        }
      />
      <LeaveDialog
        {...leaving}
        lost={t("Your changes to {subject} will be lost.", { subject })}
        onLeave={leave}
      />
    </>
  );
}
