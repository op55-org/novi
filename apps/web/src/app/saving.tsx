import { type ReactNode, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { locale, t } from "../i18n/index.ts";
import { Button, Dialog, DialogError, DialogFooter, type DialogProps } from "../ui/index.ts";

/**
 * What every save in the app holds to. A save runs once at a time for each
 * thing it changes: pressing again, or Enter held down, while it is on its
 * way does nothing. Its requests end when the screen goes away, so nothing
 * is sent after someone chose to leave. And when someone else saved first,
 * the person chooses between their changes and the other ones.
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

/** One try at what a person asked for: one press of Connect, one opening of a dialog. */
export interface Attempt {
  /** Aborted when the attempt ends: give it to requests that only read or check. */
  readonly signal: AbortSignal;
  /** Whether this attempt is still the one in force. */
  current(): boolean;
}

/** The reason an attempt's requests are aborted with when it ends. */
function attemptEnded(): DOMException {
  return new DOMException("The attempt was ended.", "AbortError");
}

/** Attempts at one thing, one at a time (see `useAttempts`). */
export interface Attempts {
  /** Ends the attempt in force, if any, and starts another. */
  start(): Attempt;
  /** Ends the attempt in force: what it asked for was dropped (closed, changed, left). */
  end(): void;
}

/**
 * Attempts at one thing, one at a time. Starting one ends the last; `end`
 * ends the one in force; the screen going away ends it too. An ended
 * attempt's reading requests are stopped, and whatever answers it later
 * must not act on the screen: check `current()` after each wait. A change
 * already sent cannot be taken back by ending; say what it made instead.
 */
export function useAttempts(): Attempts {
  const live = useRef<AbortController | null>(null);
  const end = useCallback(() => {
    const ending = live.current;
    live.current = null;
    ending?.abort(attemptEnded());
  }, []);
  useEffect(() => end, [end]);
  const start = useCallback((): Attempt => {
    end();
    const controller = new AbortController();
    live.current = controller;
    return { signal: controller.signal, current: () => live.current === controller };
  }, [end]);
  return useMemo(() => ({ start, end }), [start, end]);
}

/** What happens with a submission's answer. */
export interface SubmitHandlers<T> {
  /**
   * What follows the answer while the person still waits: reading again
   * what it changed. Whether the dialog or form is still open is decided
   * after it, so closing during it counts as leaving; if it fails, or is
   * not done a few seconds after the submission was sent, the answer stands
   * all the same.
   */
  settle?: (result: T) => Promise<void>;
  /**
   * The answer, while the dialog or form that asked is still open: it
   * closes, navigates, or tells. It waits for nothing, so nothing can come
   * between knowing the person is still there and acting.
   */
  done: (result: T) => void;
  /**
   * The answer after the person closed or left what asked: whatever it made
   * must not act on the screen; say in a line what was made, with a way to it.
   */
  doneAfterLeaving?: (result: T) => void;
}

/**
 * How long a submission is waited for before the person has a way on, in
 * milliseconds from when it was sent: a server that never answers must not
 * keep them in a dialog that holds. With no answer by then it is `late`;
 * with one, the reads that follow it are left to arrive by themselves.
 */
export const ANSWER_WAIT_MS = 4000;

/** A dialog's or form's submissions (see `useSubmit`). */
export interface Submit {
  /**
   * Runs `work` unless a submission of this opening is on its way, which
   * pressing again or holding Enter would otherwise start twice.
   */
  run: <T>(work: (attempt: Attempt) => Promise<T>, handlers: SubmitHandlers<T>) => Promise<void>;
  /** Whether a submission is on its way. */
  busy: boolean;
  /**
   * Whether that submission has had no answer for `ANSWER_WAIT_MS`. It may
   * have been done and may be yet, so a dialog that holds says so with a
   * way to look, can be closed, and may send it again: `end` first, which
   * leaves the answer of the one before to `doneAfterLeaving`. Until then
   * it is the one in force, and its answer is taken when it comes.
   */
  late: boolean;
  /** Why the last submission failed, while it is the one shown. */
  error: unknown;
  /** Ends this opening: what is on its way is disowned, and its error forgotten. */
  end: () => void;
}

/**
 * What a dialog that holds says once its answer is late (`Dialog`'s
 * `late`), where closing it shows what it changes.
 */
export const lateLine = (submit: Submit): string | null =>
  submit.late
    ? t(
        "There is no answer yet. It may have been done, so close this and look before you try again.",
      )
    : null;

/**
 * The submissions of one dialog or form, for each time it is opened: one at
 * a time, each acting on what was sent. Closing ends the opening (call
 * `end`), as does the screen going away; an answer that comes later does
 * not close, navigate, or show an error, and when the server made
 * something, `doneAfterLeaving` says so.
 */
export function useSubmit(): Submit {
  const attempts = useAttempts();
  const live = useRef<Attempt | null>(null);
  const [busy, setBusy] = useState(false);
  const [late, setLate] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const end = useCallback(() => {
    attempts.end();
    live.current = null;
    setBusy(false);
    setLate(false);
    setError(null);
  }, [attempts]);
  const run = useCallback(
    async <T,>(work: (attempt: Attempt) => Promise<T>, handlers: SubmitHandlers<T>) => {
      if (live.current?.current()) return;
      const attempt = attempts.start();
      live.current = attempt;
      setBusy(true);
      setError(null);
      let answered = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const waited = new Promise<void>((resolve) => {
        timer = setTimeout(() => {
          if (!answered && attempt.current()) setLate(true);
          resolve();
        }, ANSWER_WAIT_MS);
      });
      try {
        const result = await work(attempt);
        answered = true;
        if (attempt.current() && handlers.settle) {
          await Promise.race([handlers.settle(result).catch(() => {}), waited]);
        }
        if (!attempt.current()) {
          handlers.doneAfterLeaving?.(result);
          return;
        }
        handlers.done(result);
      } catch (caught) {
        if (attempt.current() && !isAbort(caught)) setError(caught);
      } finally {
        clearTimeout(timer);
        if (attempt.current()) {
          live.current = null;
          setBusy(false);
          setLate(false);
        }
      }
    },
    [attempts],
  );
  return { run, busy, late, error, end };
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

/** Saves of one thing that go in turn (see `useInTurn`). */
export interface InTurn {
  /**
   * Sends a change of the thing that was asked for at revision `from`,
   * once every change of it asked for before this one has answered.
   * `send` is given the revision to send: `from`, or, when the page's own
   * saves have since replaced `from`, the revision the last of them made.
   * It resolves with what the server answered, which says the revision the
   * change made; `run` resolves or rejects as `send` does.
   */
  run: <T extends { revision: number }>(
    from: number,
    send: (revision: number) => Promise<T>,
  ) => Promise<T>;
}

/**
 * Saves of one thing (a question, a dashboard) that go in turn, whatever
 * sends them: a rename, Save changes, a move. Each starts once the one
 * before it has answered, and one asked for from a revision that the
 * page's own earlier save has since replaced goes on top of that save. The
 * page knows which revisions its own saves made, and only those: a save
 * someone else got ahead of is still refused with `conflict`. What each
 * save sends is what it was asked to send. A save still waiting for its
 * turn when the screen goes away is never sent: its `run` rejects as a
 * request ended on purpose (`isAbort`). One already sent cannot be taken
 * back.
 */
export function useInTurn(): InTurn {
  // The last save asked for, settled or not: the next waits for it.
  const last = useRef<Promise<unknown>>(Promise.resolve());
  // Each revision a save of this page's was sent from, and the revision that save made.
  const made = useRef(new Map<number, number>());
  const gone = useRef(false);
  useEffect(() => {
    gone.current = false;
    return () => {
      gone.current = true;
    };
  }, []);
  const run = useCallback(
    <T extends { revision: number }>(from: number, send: (revision: number) => Promise<T>) => {
      const turn = last.current.then(async () => {
        if (gone.current) throw leftTheScreen();
        let revision = from;
        for (let next = made.current.get(revision); next !== undefined && next > revision; ) {
          revision = next;
          next = made.current.get(revision);
        }
        const answer = await send(revision);
        made.current.set(revision, answer.revision);
        return answer;
      });
      last.current = turn.catch(() => undefined);
      return turn;
    },
    [],
  );
  return useMemo(() => ({ run }), [run]);
}

/** The revision an edit made in place started from (`useEditBase`). */
export interface EditBase {
  /** The edit begins: it is on the revision shown now, unless it already has a base. */
  begin(): void;
  /** The revision to send the edit from: its base, or the one shown when it has none. */
  from(): number;
  /** The person's choice in a conflict put the edit on `revision`. */
  moveTo(revision: number): void;
  /** The edit ended: saved, dropped, or given up for someone else's. */
  end(): void;
}

/**
 * The base of an edit made in place, such as a name typed where it is
 * shown: the revision shown when the edit began, kept through every
 * background read of a newer one, so that saving it meets the server's
 * conflict instead of overwriting someone else's change. Only the person's
 * choice in a conflict moves it, and the page's own saves, which
 * `useInTurn` follows from it. `kept` is the base of an edit that was
 * submitted before the page was loaded again.
 */
export function useEditBase(shown: number, kept?: number): EditBase {
  const base = useRef<number | null>(kept ?? null);
  const latest = useRef(shown);
  latest.current = shown;
  return useMemo(
    () => ({
      begin: () => {
        if (base.current === null) base.current = latest.current;
      },
      from: () => base.current ?? latest.current,
      moveTo: (revision) => {
        base.current = revision;
      },
      end: () => {
        base.current = null;
      },
    }),
    [],
  );
}

/**
 * One thing someone else changed, by the label the screen shows it under;
 * where both are short text (a name, a description's first line), the
 * person's value and theirs (`shortValues`).
 */
export interface ConflictChange {
  label: string;
  values?: { yours: string; theirs: string } | undefined;
}

/** How long a value shown in a conflict may be, in characters, before it is cut. */
const SHORT = 80;

/** A value as a conflict shows it, where it is text, a number, or nothing; otherwise null. */
function shortText(value: unknown): string | null {
  if (value === null || value === undefined) return "";
  if (typeof value === "number") return String(value);
  if (typeof value !== "string") return null;
  const line = value.trim().split("\n", 1)[0]?.trim() ?? "";
  return line.length > SHORT ? `${line.slice(0, SHORT - 1).trimEnd()}…` : line;
}

/**
 * The person's value and theirs as a conflict shows them, where both are
 * text, numbers, or nothing: each one's first line, cut at `SHORT`
 * characters. Anything else (a list, a yes or no, a query) is not shown,
 * and the row is its label alone. Never pass a secret.
 */
export function shortValues(
  yours: unknown,
  theirs: unknown,
): { yours: string; theirs: string } | undefined {
  const mine = shortText(yours);
  const other = shortText(theirs);
  return mine === null || other === null ? undefined : { yours: mine, theirs: other };
}

/** Someone else saved first: what to ask the person, and what each choice does. */
export interface Conflict {
  /** "Someone else saved these permissions". */
  title: string;
  /** What they changed, where the screen can tell: labels, or rows with both values. */
  changed?: readonly (string | ConflictChange)[] | undefined;
  /**
   * What the person changed, in words for a sentence ("the name", "how it
   * is drawn"), where the screen can tell: said before they choose, so they
   * know what discarding drops.
   */
  mine?: readonly string[] | undefined;
  /** The choice is put aside unmade: back to what was being saved. */
  onClose: () => void;
  onTakeTheirs: () => Promise<void> | void;
  onKeepMine: () => Promise<void> | void;
}

/** The person's choice in a conflict: one at a time, with its own progress and error. */
function useConflictChoice(conflict: Conflict | null) {
  const once = useOneAtATime<"choice">();
  const [busy, setBusy] = useState<"theirs" | "mine" | null>(null);
  const [error, setError] = useState<unknown>(null);
  const choose = (which: "theirs" | "mine") =>
    void once.run("choice", async () => {
      if (!conflict) return;
      setBusy(which);
      setError(null);
      try {
        await (which === "theirs" ? conflict.onTakeTheirs() : conflict.onKeepMine());
        conflict.onClose();
      } catch (caught) {
        if (!isAbort(caught)) setError(caught);
      } finally {
        setBusy(null);
      }
    });
  return { busy, error, choose };
}

/** The line under the choice's title: what of the person's is not saved. */
function unsavedLine(mine: readonly string[] | undefined): string {
  if (!mine || mine.length === 0) return t("Your changes are not saved yet.");
  const things = new Intl.ListFormat(locale(), { type: "conjunction" }).format(mine);
  return t("Your changes to {things} are not saved yet.", { things });
}

/** What they changed, each with both values where they are short text; why a choice failed; and the two ways on. */
function ConflictChoice({
  changed,
  choice,
}: {
  changed: readonly (string | ConflictChange)[] | undefined;
  choice: ReturnType<typeof useConflictChoice>;
}) {
  return (
    <>
      {changed && changed.length > 0 ? (
        <ul className="app-conflict__changed" aria-label={t("What they changed")}>
          {changed.map((each) => {
            const { label, values } =
              typeof each === "string" ? { label: each, values: undefined } : each;
            return (
              <li key={label}>
                {label}
                {values ? (
                  <dl className="app-conflict__values">
                    <dt>{t("Yours")}</dt>
                    <dd>{values.yours === "" ? t("Empty") : values.yours}</dd>
                    <dt>{t("Theirs")}</dt>
                    <dd>{values.theirs === "" ? t("Empty") : values.theirs}</dd>
                  </dl>
                ) : null}
              </li>
            );
          })}
        </ul>
      ) : null}
      <DialogError error={choice.error} />
      <DialogFooter>
        <Button loading={choice.busy === "theirs"} onClick={() => choice.choose("theirs")}>
          {t("Discard my changes")}
        </Button>
        {/* Focus starts on the choice that loses nothing: Enter alone never discards. */}
        <Button
          variant="primary"
          loading={choice.busy === "mine"}
          onClick={() => choice.choose("mine")}
          autoFocus
        >
          {t("Keep my changes on top of theirs")}
        </Button>
      </DialogFooter>
    </>
  );
}

/**
 * Asked when someone else saved what is being changed on a page first:
 * drop these changes and take theirs, or put these changes on top of
 * theirs (to look over and save again). What is saved from a dialog asks
 * in that dialog instead (`SavingDialog`).
 */
export function ConflictDialog({ open, ...conflict }: Conflict & { open: boolean }) {
  const choice = useConflictChoice(conflict);
  return (
    <Dialog
      open={open}
      onOpenChange={(next) => (next ? undefined : conflict.onClose())}
      title={conflict.title}
      description={unsavedLine(conflict.mine)}
      held={choice.busy !== null}
    >
      <ConflictChoice changed={conflict.changed} choice={choice} />
    </Dialog>
  );
}

/**
 * A dialog that saves with a revision. When someone else saved first
 * (`conflict`), the choice takes the dialog's place: one frame, its title,
 * what they changed, and the two ways on, with nothing of the form beneath
 * it. Putting the choice aside brings the form back as it was.
 */
export function SavingDialog({
  conflict,
  children,
  ...props
}: Omit<DialogProps, "children"> & { conflict: Conflict | null; children: ReactNode }) {
  const choice = useConflictChoice(conflict);
  if (conflict === null) return <Dialog {...props}>{children}</Dialog>;
  return (
    <Dialog
      {...props}
      onOpenChange={(next) => (next ? undefined : conflict.onClose())}
      title={conflict.title}
      description={unsavedLine(conflict.mine)}
      held={choice.busy !== null}
    >
      <ConflictChoice changed={conflict.changed} choice={choice} />
    </Dialog>
  );
}
