import { isNoviError } from "@novi/core";
import { type QueryKey, useQueryClient } from "@tanstack/react-query";
import { type Dispatch, type SetStateAction, useState } from "react";
import { keepFieldChangesSince } from "./drafts.ts";
import { LeaveGuard } from "./LeaveGuard.tsx";
import { ConflictDialog, isAbort, useLeaveSignal, useOneAtATime } from "./saving.tsx";

/** What a form over one saved thing is made of. */
export interface SavedFormOptions<Read extends { revision: number }, Draft extends object> {
  /** The thing as the page last read it; a background read passes a newer one. */
  read: Read;
  /** Where the page's query keeps it, updated with each answer. */
  queryKey: QueryKey;
  /** The thing as the form starts from it. */
  fields: (read: Read) => Draft;
  /** Whether the draft holds something `base` does not. */
  changed: (base: Read, draft: Draft) => boolean;
  /** A draft started from `from`, moved onto a newer read: what it changed stays changed. */
  rebase: (from: Read, draft: Draft, next: Read) => Draft;
  /** Sends what `draft` changes in `from`, naming `from`'s revision. */
  send: (from: Read, draft: Draft, signal: AbortSignal) => Promise<Read>;
  /** Reads the thing as the server holds it now. */
  readAgain: (signal: AbortSignal) => Promise<Read>;
  /** What follows a save: a toast, what else shows the thing. */
  onSaved: (next: Read, from: Read) => void;
  /** What follows every answer to a save, a refusal included, while the screen is open. */
  onAnswered?: () => void;
}

/** A form over one saved thing, while it is changed. */
export interface SavedForm<Read, Draft> {
  /** The read the draft was started from. */
  base: Read;
  draft: Draft;
  setDraft: Dispatch<SetStateAction<Draft>>;
  /** Whether the draft holds something not saved. */
  dirty: boolean;
  saving: boolean;
  /** Why the last save failed; null once another is sent, or it is cleared. */
  error: unknown;
  clearError: () => void;
  /** Saves the draft as it is now, unless a save is on its way. */
  save: () => void;
  /** What someone else saved first, while the person chooses whose changes to keep. */
  theirs: Read | null;
  /** The choice made, or put aside. */
  settle: (choice: "theirs" | "mine" | "neither") => void;
}

/**
 * A form over one saved thing that carries a revision. While it holds
 * changes it keeps the read it was started from, and saving names that
 * read's revision: when someone else changed the thing since, the server
 * refuses, and the person chooses whose changes to keep. Without changes
 * it follows newer reads. One save at a time; what is saved is what was
 * sent, so a change made while it was on its way stays a change; leaving
 * the screen ends a save not answered yet. Draw `SavedFormDialogs` with it.
 */
export function useSavedForm<Read extends { revision: number }, Draft extends object>({
  read,
  queryKey,
  fields,
  changed,
  rebase,
  send,
  readAgain,
  onSaved,
  onAnswered,
}: SavedFormOptions<Read, Draft>): SavedForm<Read, Draft> {
  const queryClient = useQueryClient();
  const leaving = useLeaveSignal();
  const once = useOneAtATime<"save">();
  const saving = once.isPending("save");
  const [base, setBase] = useState(read);
  const [draft, setDraft] = useState(() => fields(read));
  const [error, setError] = useState<unknown>(null);
  const [theirs, setTheirs] = useState<Read | null>(null);
  const dirty = changed(base, draft);

  const moveTo = (next: Read) => {
    setBase(next);
    setDraft((current) => rebase(base, current, next));
  };
  if (!dirty && !saving && read !== base) moveTo(read);

  /** Puts an answer in the page's cache and gives the cached copy, which the page then reads. */
  const cache = (answer: Read): Read => queryClient.setQueryData<Read>(queryKey, answer) ?? answer;

  const save = () =>
    void once.run("save", async () => {
      setError(null);
      const signal = leaving();
      try {
        const now = cache(await send(base, draft, signal));
        setBase(now);
        // What was sent is saved; what changed since it was sent stays a change.
        setDraft((current) => keepFieldChangesSince(draft, current, fields(now)));
        onSaved(now, base);
      } catch (caught) {
        if (isAbort(caught)) return;
        // A conflict is someone else's save when the thing is at a newer revision now;
        // otherwise it is about this change (an email in use, the last administrator).
        if (isNoviError(caught) && caught.code === "conflict") {
          const now = await readAgain(signal).catch(() => null);
          if (signal.aborted) return;
          if (now && now.revision !== base.revision) {
            setTheirs(cache(now));
            return;
          }
        }
        setError(caught);
      } finally {
        if (!signal.aborted) onAnswered?.();
      }
    });

  return {
    base,
    draft,
    setDraft,
    dirty,
    saving,
    error,
    clearError: () => setError(null),
    save,
    theirs,
    settle: (choice) => {
      if (choice === "neither") setTheirs(null);
      else if (theirs && choice === "mine") moveTo(theirs);
      else if (theirs) {
        setBase(theirs);
        setDraft(fields(theirs));
      }
    },
  };
}

/** The two questions of a form over a saved thing: whose changes to keep, and whether to leave. */
export function SavedFormDialogs<Read, Draft>({
  form,
  conflict,
  leaving,
}: {
  form: Pick<SavedForm<Read, Draft>, "theirs" | "settle" | "dirty">;
  /** Says that someone else saved first: "Someone else changed the settings". */
  conflict: string;
  /** What leaving loses: "Your changes to the settings will be lost." */
  leaving: string;
}) {
  return (
    <>
      <ConflictDialog
        open={form.theirs !== null}
        title={conflict}
        onClose={() => form.settle("neither")}
        onTakeTheirs={() => form.settle("theirs")}
        onKeepMine={() => form.settle("mine")}
      />
      <LeaveGuard unsaved={() => form.dirty} description={leaving} />
    </>
  );
}
