import { type QueryKey, useQueryClient } from "@tanstack/react-query";
import { createContext, useCallback, useContext, useLayoutEffect, useMemo, useState } from "react";
import { keepChangesSince } from "../../../app/drafts.ts";
import { useLeaveSignal } from "../../../app/saving.tsx";
import { useLatest } from "../../../ui/refs.ts";
import {
  changesBetween,
  type GrantChange,
  type GrantMap,
  grantMap,
  rebase,
  sameGrant,
} from "./draft.ts";

/** Grants as the server holds them, with the revision a replace must name. */
export interface GrantsRead<G> {
  revision: number;
  grants: G[];
}

interface Held<G, R> {
  /** The revision the draft was started from, which a save names. */
  revision: number;
  read: GrantMap<G>;
  held: GrantMap<G>;
  /** What was read since the draft last had no changes, oldest first. */
  reads: readonly R[];
}

export interface GrantDraftOptions<G, R extends GrantsRead<G>> {
  /** The grants as the page last read them; a refetch passes newer ones. */
  initial: R;
  /** Where the page's query keeps them, updated with each answer. */
  queryKey: QueryKey;
  keyOf: (grant: G) => string;
  /** Reads what the server holds now. */
  read: (signal: AbortSignal) => Promise<R>;
  /** Replaces the grants, naming the revision they were started from. */
  replace: (body: { revision: number; grants: G[] }) => Promise<R>;
}

/** A permissions screen's grants while they are changed, and what can be done with the changes. */
export interface GrantDraft<G, R> extends DraftHold {
  held: GrantMap<G>;
  /** What the page shows beside the grants: as last read, or as it was when an editor opened (`hold`). */
  shown: R;
  /**
   * The reads that name what the grants held are on, the latest last: one
   * changed here may be on something the latest read no longer names, since
   * someone else removed the grant there.
   */
  reads: readonly R[];
  changes: GrantChange<G>[];
  /** Holds new grants in place of the current ones. */
  change: (next: GrantMap<G>) => void;
  /**
   * Saves what is held, naming the revision the draft started from: a save
   * someone else got ahead of rejects with the server's `conflict`. Changes
   * made while it was on its way stay changes.
   */
  save: () => Promise<void>;
  /** Forgets the changes; returns what puts them back, on the revision they were started from. */
  discard: () => () => void;
  /** Reads what someone else saved and forgets the changes. */
  takeTheirs: () => Promise<void>;
  /** Reads what someone else saved and puts the changes on top of it. */
  keepMine: () => Promise<void>;
}

/** Keeping a draft as it is while an editor of a part of it is open. */
export interface DraftHold {
  /** Until what it returns is called, nothing read in the background changes the draft. */
  hold: () => () => void;
  /** Whether an editor holds it now. */
  holding: boolean;
}

/** The hold of the draft whose parts are edited inside it. */
export const DraftHoldContext = createContext<DraftHold | null>(null);

/**
 * Holds the draft around it for as long as the component is on the page: an
 * editor with something typed in it, not yet a change of the draft.
 */
export function useHoldsDraft(): void {
  const hold = useContext(DraftHoldContext)?.hold;
  useLayoutEffect(() => hold?.(), [hold]);
}

/** `value`, or while the draft around it is held, what it last was where it is gone since. */
export function useWhileHeld<T extends object>(value: T | undefined): T | undefined {
  const holding = useContext(DraftHoldContext)?.holding ?? false;
  const [last, setLast] = useState(value);
  const kept = value === undefined && holding ? last : value;
  if (last !== kept) setLast(kept);
  return kept;
}

/**
 * The grants of a permissions screen as a draft. Without changes it follows
 * what the page reads again in the background, unless an editor holds it;
 * with changes it keeps the revision it was started from, so saving over
 * someone else's save meets the server's conflict instead of undoing it;
 * changes discarded and put back do too. Its reads end when the screen goes
 * away; a save sent does not.
 */
export function useGrantDraft<G, R extends GrantsRead<G>>({
  initial,
  queryKey,
  keyOf,
  read,
  replace,
}: GrantDraftOptions<G, R>): GrantDraft<G, R> {
  const queryClient = useQueryClient();
  const leaving = useLeaveSignal();
  const fromRead = (answer: R): Held<G, R> => {
    const map = grantMap(answer.grants, keyOf);
    return { revision: answer.revision, read: map, held: map, reads: [answer] };
  };
  const [state, setState] = useState<Held<G, R>>(() => fromRead(initial));
  const latest = useLatest(state);
  const changes = useMemo(() => changesBetween(state.read, state.held), [state.read, state.held]);
  // The editors open now, and what the page had read when the first of them opened.
  const [held, setHeld] = useState<{ editors: number; read: R } | null>(null);
  const newest = useLatest(initial);
  const hold = useCallback(() => {
    setHeld((now) => ({ editors: (now?.editors ?? 0) + 1, read: now?.read ?? newest.current }));
    return () =>
      setHeld((now) => (now && now.editors > 1 ? { ...now, editors: now.editors - 1 } : null));
  }, [newest]);
  if (held === null && changes.length === 0 && initial.revision > state.revision) {
    setState(fromRead(initial));
  }
  const shown = held?.read ?? initial;
  const clean = held === null && changes.length === 0;
  const reads = useMemo(
    () => (clean ? [shown] : [...state.reads, shown]),
    [clean, state.reads, shown],
  );

  const readLatest = async () => {
    const answer = await read(leaving());
    queryClient.setQueryData(queryKey, answer);
    return answer;
  };

  /**
   * The revision of the draft once the answer to a request it `asked` is
   * taken: the answer's, unless changes made on an older one were put back
   * meanwhile, which the answer knows nothing of.
   */
  const revisionAfter = (asked: Held<G, R>, current: Held<G, R>, answer: Held<G, R>) =>
    current.revision < asked.revision ? current.revision : answer.revision;

  return {
    held: state.held,
    shown,
    reads,
    hold,
    holding: held !== null,
    changes,
    change: (next) => setState((current) => ({ ...current, held: next })),
    save: async () => {
      const sent = latest.current;
      const saved = await replace({ revision: sent.revision, grants: [...sent.held.values()] });
      queryClient.setQueryData(queryKey, saved);
      setState((current) => {
        const next = fromRead(saved);
        const held = keepChangesSince(sent.held, current.held, next.read, sameGrant);
        const changed = changesBetween(next.read, held).length > 0;
        return {
          ...next,
          reads: changed ? [...current.reads, saved] : next.reads,
          revision: revisionAfter(sent, current, next),
          held,
        };
      });
    },
    discard: () => {
      const { revision, read, held, reads } = latest.current;
      const dropped = changesBetween(read, held);
      setState((current) => ({ ...current, held: current.read }));
      // They go on what is held then, but a save still names the revision they were made on:
      // where someone else saved since, it meets the conflict instead of replacing theirs.
      return () =>
        setState((current) => ({
          revision: Math.min(revision, current.revision),
          read: current.read,
          reads: [...reads, ...current.reads],
          held: rebase(current.held, dropped),
        }));
    },
    takeTheirs: async () => {
      setState(fromRead(await readLatest()));
    },
    keepMine: async () => {
      const asked = latest.current;
      const theirs = fromRead(await readLatest());
      setState((current) => ({
        ...theirs,
        reads: [...current.reads, ...theirs.reads],
        revision: revisionAfter(asked, current, theirs),
        held: rebase(theirs.read, changesBetween(current.read, current.held)),
      }));
    },
  };
}
