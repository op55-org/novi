import { useCallback, useEffect, useRef, useState } from "react";
import { t } from "../../../i18n/index.ts";
import { Button, Dialog, DialogError, DialogFooter } from "../../../ui/index.ts";

/**
 * What every save on the people, groups, permissions, and settings screens
 * holds to. A save runs once at a time for each thing it changes: pressing
 * again, or Enter held down, while it is on its way does nothing. Its
 * requests end when the screen goes away, so nothing is sent after someone
 * chose to leave. And when someone else saved first, the person chooses
 * between their changes and the other ones.
 */

/** The reason requests are aborted with when their screen goes away. */
function leftTheScreen(): DOMException {
  return new DOMException("The screen was left.", "AbortError");
}

/**
 * A signal for a screen's requests, aborted when the screen goes away. Read
 * it when a request starts (in an event, after the screen has mounted).
 */
export function useLeaveSignal(): () => AbortSignal {
  const controller = useRef<AbortController | null>(null);
  useEffect(() => {
    const made = new AbortController();
    controller.current = made;
    return () => made.abort(leftTheScreen());
  }, []);
  return useCallback(() => {
    controller.current ??= new AbortController();
    return controller.current.signal;
  }, []);
}

/** Whether an error is a request ended on purpose (the screen went away), not a failure. */
export function isAbort(error: unknown): boolean {
  return (
    typeof error === "object" && error !== null && "name" in error && error.name === "AbortError"
  );
}

/** Saves kept to one at a time for each thing. */
export interface OneAtATime<K> {
  /**
   * Runs `work` unless a save for `key` is on its way. Resolves with what
   * `work` resolved with, or with undefined when it did not run; rejects
   * with what it rejected with.
   */
  run: <T>(key: K, work: () => Promise<T>) => Promise<T | undefined>;
  /** Whether a save for `key` is on its way. */
  isPending: (key: K) => boolean;
}

/** Saves that run one at a time for each thing, by a key that names the thing. */
export function useOneAtATime<K = string>(): OneAtATime<K> {
  // The ref decides at once, before the screen draws again; the state draws it.
  const running = useRef(new Set<K>());
  const [pending, setPending] = useState<ReadonlySet<K>>(() => new Set());
  const run = useCallback(async <T,>(key: K, work: () => Promise<T>) => {
    if (running.current.has(key)) return undefined;
    running.current.add(key);
    setPending(new Set(running.current));
    try {
      return await work();
    } finally {
      running.current.delete(key);
      setPending(new Set(running.current));
    }
  }, []);
  const isPending = useCallback((key: K) => pending.has(key), [pending]);
  return { run, isPending };
}

/**
 * Asked when someone else saved what is being changed here first: drop
 * these changes and take theirs, or put these changes on top of theirs
 * (to look over and save again).
 */
export function ConflictDialog({
  open,
  title,
  onClose,
  onTakeTheirs,
  onKeepMine,
}: {
  open: boolean;
  /** "Someone else saved these permissions". */
  title: string;
  onClose: () => void;
  onTakeTheirs: () => Promise<void> | void;
  onKeepMine: () => Promise<void> | void;
}) {
  const once = useOneAtATime<"choice">();
  const [busy, setBusy] = useState<"theirs" | "mine" | null>(null);
  const [error, setError] = useState<unknown>(null);
  const choose = (which: "theirs" | "mine", action: () => Promise<void> | void) =>
    void once.run("choice", async () => {
      setBusy(which);
      setError(null);
      try {
        await action();
        onClose();
      } catch (caught) {
        if (!isAbort(caught)) setError(caught);
      } finally {
        setBusy(null);
      }
    });
  return (
    <Dialog
      open={open}
      onOpenChange={(next) => (next || busy ? undefined : onClose())}
      title={title}
      description={t("Your changes are not saved yet.")}
    >
      <DialogError error={error} />
      <DialogFooter>
        <Button loading={busy === "theirs"} onClick={() => choose("theirs", onTakeTheirs)}>
          {t("Discard my changes")}
        </Button>
        <Button
          variant="primary"
          loading={busy === "mine"}
          onClick={() => choose("mine", onKeepMine)}
        >
          {t("Keep my changes on top of theirs")}
        </Button>
      </DialogFooter>
    </Dialog>
  );
}
