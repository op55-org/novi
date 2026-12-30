import { type GroupSummary, isNoviError, type MissingPlaces, missingFrom } from "@novi/core";
import { type QueryKey, useQueryClient } from "@tanstack/react-query";
import { createContext, useCallback, useContext, useLayoutEffect, useMemo, useState } from "react";
import { keepChangesSince, mayMoveTo } from "../../../app/drafts.ts";
import { useLeaveSignal } from "../../../app/saving.tsx";
import { useLatest } from "../../../ui/refs.ts";
import {
  changesBetween,
  type GrantChange,
  type GrantMap,
  grantMap,
  sameGrant,
  withChanges,
} from "./draft.ts";
import type { Clash, Merged, Side, Versions } from "./merge.ts";

/** Grants as the server holds them, with the revision a replace must name, and every group there is. */
export interface GrantsRead<G> {
  revision: number;
  grants: G[];
  groups: GroupSummary[];
}

/** What a grant is on or to, by a key of its own, with what the page names it by. */
export type Names<N> = ReadonlyMap<string, N>;

interface Held<G, R, N> {
  /** The read the draft was started from, whose revision a save names. */
  from: R;
  held: GrantMap<G>;
  /**
   * What reads before `from` named, while there are changes: one may be on
   * something no later read names, since someone else removed the grant there.
   */
  names: Names<N>;
}

export interface GrantDraftOptions<G, R extends GrantsRead<G>, N> {
  /** The grants as the page last read them; a refetch passes newer ones. */
  initial: R;
  /** Where the page's query keeps them, updated with each answer. */
  queryKey: QueryKey;
  keyOf: (grant: G) => string;
  /** The collection a grant is on, where it is on one. */
  collectionOf?: (grant: G) => string;
  /** What a read names, each by one key: its groups, and what its grants are on. */
  namesIn: (read: R) => Iterable<readonly [string, N]>;
  /** Reads what the server holds now. */
  read: (signal: AbortSignal) => Promise<R>;
  /** Replaces the grants, naming the revision they were started from. */
  replace: (body: { revision: number; grants: G[] }) => Promise<R>;
  /** Puts my changes and theirs together, with what `names` holds of both. */
  merge: (versions: Versions<G>, names: Names<N>) => Merged<G>;
}

/** Someone else's save that the draft met, and what the person is to choose about it. */
export interface GrantConflict<G> {
  clashes: readonly Clash<G>[];
  choices: ReadonlyMap<string, Side>;
  choose: (id: string, side: Side) => void;
  /** Puts the changes together with theirs, on their revision; false while a choice is not made. */
  keepMine: () => boolean;
  /** Forgets the changes. */
  takeTheirs: () => void;
  /** Leaves the draft as it is, on its own revision: saving it asks again. */
  putAside: () => void;
}

/** A permissions screen's grants while they are changed, and what can be done with the changes. */
export interface GrantDraft<G, R, N> extends DraftHold {
  held: GrantMap<G>;
  /** What the page shows beside the grants: as last read, or as it was when an editor opened (`hold`). */
  shown: R;
  /** What everything the draft holds is named by, though the latest read may not name it. */
  names: Names<N>;
  changes: GrantChange<G>[];
  /** Those of the changes for a group or a collection that is gone, which the server refuses. */
  gone: GrantChange<G>[];
  /** Holds new grants in place of the current ones. */
  change: (next: GrantMap<G>) => void;
  /** Drops the changes for what is gone, and no other. */
  dropGone: () => void;
  /**
   * Saves what is held, naming the revision the draft started from: a save
   * someone else got ahead of rejects with the server's `conflict`, which
   * `meet` then asks about. Changes made while it was on its way stay changes.
   */
  save: () => Promise<void>;
  /** Forgets the changes; returns what puts them back, on the revision they were started from. */
  discard: () => () => void;
  /** Reads what someone else saved, for the person to choose (`conflict`). */
  meet: () => Promise<void>;
  conflict: GrantConflict<G> | null;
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

const NOTHING_MISSING: MissingPlaces = { groups: [], collections: [] };

/**
 * The grants of a permissions screen as a draft. Without changes it follows
 * what the page reads again in the background, unless an editor holds it;
 * with changes it keeps the read it was started from, so saving over
 * someone else's save meets the server's conflict instead of undoing it;
 * changes discarded and put back do too. What both changed since that read
 * is then the person's to choose (`merge.ts`). Its reads end when the
 * screen goes away; a save sent does not.
 */
export function useGrantDraft<G extends { groupId: string }, R extends GrantsRead<G>, N>({
  initial,
  queryKey,
  keyOf,
  collectionOf,
  namesIn,
  read,
  replace,
  merge,
}: GrantDraftOptions<G, R, N>): GrantDraft<G, R, N> {
  const queryClient = useQueryClient();
  const leaving = useLeaveSignal();
  const grantsOf = (answer: R) => grantMap(answer.grants, keyOf);
  /** `held` on `from`, with the names it may need of reads before: none once nothing is changed. */
  const on = (from: R, held: GrantMap<G>, names: () => Names<N>): Held<G, R, N> => ({
    from,
    held,
    names: changesBetween(grantsOf(from), held).length === 0 ? new Map() : names(),
  });
  const asRead = (from: R): Held<G, R, N> => ({ from, held: grantsOf(from), names: new Map() });
  /** Every name a draft has of what it was started from and before. */
  const namesOf = ({ names, from }: Held<G, R, N>): Names<N> =>
    new Map([...names, ...namesIn(from)]);

  const [state, setState] = useState<Held<G, R, N>>(() => asRead(initial));
  const latest = useLatest(state);
  // Made anew only for another read: `keyOf`, and `namesIn` below, are the page's own functions, always the same.
  const base = useMemo(() => grantsOf(state.from), [state.from]);
  const changes = useMemo(() => changesBetween(base, state.held), [base, state.held]);
  // The editors open now, and what the page had read when the first of them opened.
  const [held, setHeld] = useState<{ editors: number; read: R } | null>(null);
  const newest = useLatest(initial);
  const hold = useCallback(() => {
    setHeld((now) => ({ editors: (now?.editors ?? 0) + 1, read: now?.read ?? newest.current }));
    return () =>
      setHeld((now) => (now && now.editors > 1 ? { ...now, editors: now.editors - 1 } : null));
  }, [newest]);
  if (held === null && changes.length === 0 && mayMoveTo(state.from, initial)) {
    setState(asRead(initial));
  }
  const shown = held?.read ?? initial;
  const names = useMemo(() => new Map([...namesOf(state), ...namesIn(shown)]), [state, shown]);

  // What the server refused a save for, which no read may have told.
  const [missing, setMissing] = useState(NOTHING_MISSING);
  const gone = useMemo(() => {
    const groups = new Set(initial.groups.map((group) => group.id));
    return changes.filter(
      ({ after }) =>
        after !== undefined &&
        (!groups.has(after.groupId) ||
          missing.groups.includes(after.groupId) ||
          (collectionOf !== undefined && missing.collections.includes(collectionOf(after)))),
    );
  }, [changes, initial.groups, missing, collectionOf]);

  // Someone else's save, read as this draft met it.
  const [theirs, setTheirs] = useState<R | null>(null);
  const [choices, setChoices] = useState<ReadonlyMap<string, Side>>(new Map());
  const versions = (met: R): Merged<G> => {
    const groups = new Set(met.groups.map((group) => group.id));
    return merge(
      {
        base,
        mine: state.held,
        theirs: grantsOf(met),
        choices,
        isGone: (groupId) => !groups.has(groupId),
      },
      new Map([...namesOf(state), ...namesIn(met)]),
    );
  };
  const merged = theirs === null ? null : versions(theirs);
  const settle = (next: Held<G, R, N>) => {
    setState(next);
    setTheirs(null);
  };

  return {
    held: state.held,
    shown,
    names,
    hold,
    holding: held !== null,
    changes,
    gone,
    change: (next) => setState((current) => on(current.from, next, () => current.names)),
    dropGone: () =>
      setState((current) => {
        const before = grantsOf(current.from);
        const undone = gone.map(({ key }) => ({
          key,
          before: undefined,
          after: before.get(key),
        }));
        return on(current.from, withChanges(current.held, undone), () => current.names);
      }),
    save: async () => {
      const sent = latest.current;
      const saved = await replace({
        revision: sent.from.revision,
        grants: [...sent.held.values()],
      }).catch((error: unknown) => {
        const refused = missingFrom(isNoviError(error) ? error.details : undefined);
        setMissing((known) => ({
          groups: [...new Set([...known.groups, ...refused.groups])],
          collections: [...new Set([...known.collections, ...refused.collections])],
        }));
        throw error;
      });
      queryClient.setQueryData(queryKey, saved);
      setState((current) => {
        if (current.from.revision < sent.from.revision) {
          // Changes made on an older read were put back meanwhile. The answer knows nothing of what
          // was saved between, so they stay on theirs, what was sent now a part of it.
          const now = withChanges(
            grantsOf(current.from),
            changesBetween(grantsOf(sent.from), sent.held),
          );
          return on({ ...current.from, grants: [...now.values()] }, current.held, () =>
            namesOf(current),
          );
        }
        const held = keepChangesSince(sent.held, current.held, grantsOf(saved), sameGrant);
        return on(saved, held, () => namesOf(current));
      });
    },
    discard: () => {
      const dropped = latest.current;
      setState((current) => asRead(current.from));
      // Put back on the read they were made on: where someone else saved since, a save of them meets
      // the conflict instead of replacing theirs. Changes made since stay, on top of the same read.
      return () =>
        setState((current) => {
          const since = changesBetween(grantsOf(current.from), current.held);
          const put = changesBetween(grantsOf(dropped.from), dropped.held);
          return {
            from: dropped.from,
            held: withChanges(withChanges(grantsOf(dropped.from), since), put),
            names: new Map([...dropped.names, ...(since.length > 0 ? namesOf(current) : [])]),
          };
        });
    },
    meet: async () => {
      const answer = await read(leaving());
      queryClient.setQueryData(queryKey, answer);
      setChoices(new Map());
      setTheirs(answer);
    },
    conflict:
      theirs === null || merged === null
        ? null
        : {
            clashes: merged.clashes,
            choices,
            choose: (id, side) => setChoices((now) => new Map(now).set(id, side)),
            keepMine: () => {
              if (merged.clashes.some(({ id }) => !choices.has(id))) return false;
              settle(on(theirs, merged.held, () => namesOf(state)));
              return true;
            },
            takeTheirs: () => settle(asRead(theirs)),
            putAside: () => setTheirs(null),
          },
  };
}
