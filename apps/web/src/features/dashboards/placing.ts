import { newId } from "@novi/core";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { errorMessage } from "../../ui/index.ts";
import type { KeptChoice, ReturnedQuestion } from "./stash.ts";

/**
 * Putting questions on a dashboard being edited. What a person confirmed
 * (saved questions chosen from the list, one chosen in place of a card's,
 * one built for the dashboard, one a link brought) has to be read before
 * it can be wired and drawn. From the moment it is confirmed it is part of
 * the draft: it waits here until its card is on the dashboard or the
 * person takes it back, a read that fails keeps it to try again, and the
 * page saves nothing while anything waits.
 */

/** What a person confirmed for the dashboard. */
export type Choice =
  | (KeptChoice & {
      /** The page's address names it, and brings it back after a reload. */
      linked?: true;
    })
  /** A question built for the dashboard, or one of its own changed; the tab's store keeps it. */
  | { kind: "own"; returned: ReturnedQuestion; tabId: string | null };

/** Why a question could not be read. `name` is null for one known only by a link. */
export interface Failure {
  name: string | null;
  message: string;
}

/** A choice waiting for its card. */
export interface Waiting {
  id: string;
  choice: Choice;
  /** What could not be read, when it waits for the person: to try again, or to take it back. */
  failures: readonly Failure[] | null;
}

/** What was read of a choice. */
export interface Reading {
  /**
   * Puts what was read in the draft as the draft is now. It is called at
   * once, in the same change of the page as the choice's end, so a page
   * that no longer waits shows the card.
   */
  place: () => void;
  /** The part of the choice that could not be read, which goes on waiting. */
  unread?: { choice: Choice; failures: readonly Failure[] };
}

export interface Placing {
  waiting: readonly Waiting[];
  /** Adds what a person confirmed. Another choice for the same card takes the place of an earlier. */
  confirm(choice: Choice): void;
  retry(id: string): void;
  /** Takes one back: its reads are disowned, and nothing of it is placed. */
  takeBack(id: string): void;
  /** Takes all of them back. */
  end(): void;
}

const waitingFor = (choice: Choice): Waiting => ({ id: newId(), choice, failures: null });

/**
 * The choices that wait, each read once at a time through `read`, which
 * rejects when nothing of a choice could be read. What was taken back, or
 * waited when the page was left, is never placed.
 */
export function usePlacing(
  initial: () => readonly Choice[],
  read: (choice: Choice, signal: AbortSignal) => Promise<Reading>,
): Placing {
  const [waiting, setWaiting] = useState<readonly Waiting[]>(() => initial().map(waitingFor));
  const latestRead = useRef(read);
  latestRead.current = read;
  const reads = useRef(new Map<string, AbortController>());

  useEffect(() => {
    for (const { id, choice, failures } of waiting) {
      if (failures !== null || reads.current.has(id)) continue;
      const controller = new AbortController();
      const { signal } = controller;
      reads.current.set(id, controller);
      void latestRead.current(choice, signal).then(
        ({ place, unread }) => {
          if (signal.aborted) return;
          reads.current.delete(id);
          place();
          setWaiting((now) =>
            now.flatMap((each) =>
              each.id !== id ? [each] : unread ? [{ ...each, ...unread }] : [],
            ),
          );
        },
        (error: unknown) => {
          if (signal.aborted) return;
          reads.current.delete(id);
          const failure = { name: nameOf(choice), message: errorMessage(error) };
          setWaiting((now) =>
            now.map((each) => (each.id === id ? { ...each, failures: [failure] } : each)),
          );
        },
      );
    }
  }, [waiting]);

  const stop = useCallback((id: string) => {
    reads.current.get(id)?.abort(takenBack());
    reads.current.delete(id);
  }, []);
  const end = useCallback(() => {
    for (const id of [...reads.current.keys()]) stop(id);
    setWaiting((now) => (now.length === 0 ? now : []));
  }, [stop]);
  // Leaving the page stops what is being read; what waits is started again if the page is shown again.
  useEffect(
    () => () => {
      for (const id of [...reads.current.keys()]) stop(id);
    },
    [stop],
  );
  const latest = useRef(waiting);
  latest.current = waiting;
  const confirm = useCallback(
    (choice: Choice) => {
      const same = (each: Waiting) =>
        choice.kind === "replace" &&
        each.choice.kind === "replace" &&
        each.choice.cardId === choice.cardId;
      for (const each of latest.current) if (same(each)) stop(each.id);
      setWaiting((now) => [...now.filter((each) => !same(each)), waitingFor(choice)]);
    },
    [stop],
  );
  const retry = useCallback(
    (id: string) =>
      setWaiting((now) =>
        now.map((each) => (each.id === id ? { ...each, failures: null } : each)),
      ),
    [],
  );
  const takeBack = useCallback(
    (id: string) => {
      stop(id);
      setWaiting((now) => now.filter((each) => each.id !== id));
    },
    [stop],
  );
  return useMemo(
    () => ({ waiting, confirm, retry, takeBack, end }),
    [waiting, confirm, retry, takeBack, end],
  );
}

/** The reason a choice's reads are aborted with when it is taken back. */
function takenBack(): DOMException {
  return new DOMException("The choice was taken back.", "AbortError");
}

/** What a choice's question is called; null when it is known only by a link, or is several. */
function nameOf(choice: Choice): string | null {
  switch (choice.kind) {
    case "own":
      return choice.returned.question.name;
    case "replace":
      return choice.question.name;
    case "add":
      return choice.questions.length === 1 ? (choice.questions[0]?.name ?? null) : null;
  }
}

/** Whether a choice is brought back by the address or the tab's store when the page is loaded again. */
export function arrives(choice: Choice): boolean {
  return choice.kind === "own" || choice.linked === true;
}

/** The choices to keep with the dashboard's changes when the page is left: those nothing else brings back. */
export function keptChoices(waiting: readonly Waiting[]): KeptChoice[] {
  return waiting.flatMap(({ choice }) =>
    choice.kind === "own" || choice.linked ? [] : [choice],
  );
}

/** How many questions wait. */
export function questionsIn(waiting: readonly Waiting[]): number {
  return waiting.reduce(
    (count, { choice }) => count + (choice.kind === "add" ? choice.questions.length : 1),
    0,
  );
}
