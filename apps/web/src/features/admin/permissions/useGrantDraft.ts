import { type QueryKey, useQueryClient } from "@tanstack/react-query";
import { useMemo, useState } from "react";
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

interface Held<G> {
  /** The revision the draft was started from, which a save names. */
  revision: number;
  read: GrantMap<G>;
  held: GrantMap<G>;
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
export interface GrantDraft<G> {
  held: GrantMap<G>;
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

/**
 * The grants of a permissions screen as a draft. Without changes it follows
 * what the page reads again in the background; with changes it keeps the
 * revision it was started from, so saving over someone else's save meets
 * the server's conflict instead of undoing it; changes discarded and put
 * back do too. Its reads end when the screen goes away; a save sent does
 * not.
 */
export function useGrantDraft<G, R extends GrantsRead<G>>({
  initial,
  queryKey,
  keyOf,
  read,
  replace,
}: GrantDraftOptions<G, R>): GrantDraft<G> {
  const queryClient = useQueryClient();
  const leaving = useLeaveSignal();
  const fromRead = (answer: R): Held<G> => {
    const map = grantMap(answer.grants, keyOf);
    return { revision: answer.revision, read: map, held: map };
  };
  const [state, setState] = useState<Held<G>>(() => fromRead(initial));
  const latest = useLatest(state);
  const changes = useMemo(() => changesBetween(state.read, state.held), [state.read, state.held]);
  if (changes.length === 0 && initial.revision > state.revision) {
    setState(fromRead(initial));
  }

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
  const revisionAfter = (asked: Held<G>, current: Held<G>, answer: Held<G>) =>
    current.revision < asked.revision ? current.revision : answer.revision;

  return {
    held: state.held,
    changes,
    change: (next) => setState((current) => ({ ...current, held: next })),
    save: async () => {
      const sent = latest.current;
      const saved = await replace({ revision: sent.revision, grants: [...sent.held.values()] });
      queryClient.setQueryData(queryKey, saved);
      setState((current) => {
        const next = fromRead(saved);
        return {
          ...next,
          revision: revisionAfter(sent, current, next),
          held: keepChangesSince(sent.held, current.held, next.read, sameGrant),
        };
      });
    },
    discard: () => {
      const { revision, read, held } = latest.current;
      const dropped = changesBetween(read, held);
      setState((current) => ({ ...current, held: current.read }));
      // They go on what is held then, but a save still names the revision they were made on:
      // where someone else saved since, it meets the conflict instead of replacing theirs.
      return () =>
        setState((current) => ({
          revision: Math.min(revision, current.revision),
          read: current.read,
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
        revision: revisionAfter(asked, current, theirs),
        held: rebase(theirs.read, changesBetween(current.read, current.held)),
      }));
    },
  };
}
