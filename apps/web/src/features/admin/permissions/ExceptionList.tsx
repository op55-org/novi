import type { GroupSummary } from "@novi/core";
import {
  type ReactNode,
  type RefObject,
  type SyntheticEvent,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { t } from "../../../i18n/index.ts";
import { Button, EmptyState, LoadMore, matches, PART, useShownPart } from "../../../ui/index.ts";
import { SearchField } from "../people/PeoplePage.tsx";
import type { WantedGrant } from "./effects.tsx";

/** What a search finds in a group's exceptions, by their keys. */
interface Found<G> {
  search: string;
  /** The list it was looked for in. */
  exceptions: readonly G[];
  /** Those whose place it names, listed first, and those that say it otherwise. */
  named: ReadonlySet<string>;
  other: ReadonlySet<string>;
  /** Those it found before the grants changed, and finds no longer. */
  past: ReadonlySet<string>;
}

const NOTHING_FOUND = {
  named: new Set<string>(),
  other: new Set<string>(),
  past: new Set<string>(),
};

/** What an exception's row says, to search it by: its place, and everything with it. */
export interface ExceptionWords {
  place: string;
  all: string;
}

/**
 * A group's exceptions, a part at a time: a group may have one on each of
 * thousands of tables or collections. A list longer than one part has a
 * search over all of them, by what their rows say now. One it found that no
 * longer says it stays only while its change is not saved, or the keyboard
 * is in it. `wanted` is drawn wherever it is, by a search for its place
 * where it is not drawn.
 */
export function ExceptionList<G>({
  group,
  exceptions,
  keyOf,
  wordsOf,
  counted,
  unmatched,
  changed,
  wanted,
  children,
}: {
  group: GroupSummary;
  /** In the list's order; the same array until the grants or their names change. */
  exceptions: readonly G[];
  keyOf: (grant: G) => string;
  wordsOf: (grant: G) => ExceptionWords;
  /** How many there are, and how many of them a search `found`. */
  counted: (total: number, found?: number) => string;
  /** That a search matches none. */
  unmatched: (search: string) => string;
  /** The keys of the grants with a change not saved yet. */
  changed: ReadonlySet<string>;
  wanted: WantedGrant | null;
  /** A row, which calls `onVisit` when the keyboard or a press comes into it or into what it opened. */
  children: (grant: G, index: number, onVisit: (event: SyntheticEvent) => void) => ReactNode;
}) {
  const box = useRef<HTMLDivElement>(null);
  const [state, setState] = useState<Found<G>>(() => ({
    search: "",
    exceptions,
    ...NOTHING_FOUND,
  }));
  // Once here the search stays, so clearing it in a list grown short leaves the keyboard in it.
  const [long, setLong] = useState(false);
  if (exceptions.length > PART && !long) setLong(true);
  const [editing, held] = useRowInUse(long);
  const find = (search: string, before?: Found<G>): Found<G> => {
    const named = new Set<string>();
    const other = new Set<string>();
    if (search.trim() !== "") {
      for (const grant of exceptions) {
        const words = wordsOf(grant);
        if (matches(words.place, search)) named.add(keyOf(grant));
        else if (matches(words.all, search)) other.add(keyOf(grant));
      }
    }
    const past = new Set(before ? [...before.named, ...before.other, ...before.past] : []);
    for (const key of [...named, ...other]) past.delete(key);
    return { search, exceptions, named, other, past };
  };
  /** The rows of what was found, as the grants are now. */
  const rowsOf = ({ search, named, other, past }: Found<G>): readonly G[] => {
    if (search.trim() === "") return exceptions;
    const kept = (key: string) => past.has(key) && (changed.has(key) || key === editing);
    return [
      ...exceptions.filter((grant) => named.has(keyOf(grant))),
      ...exceptions.filter((grant) => other.has(keyOf(grant)) || kept(keyOf(grant))),
    ];
  };

  let found = state;
  if (state.exceptions !== exceptions) {
    found = find(state.search, state);
    setState(found);
  }
  const rows = useMemo(() => rowsOf(found), [found, exceptions, changed, editing]);
  const part = useShownPart(rows, found.search);
  // The row in use stays drawn where others came before it meanwhile.
  const behind = rows.slice(part.shown.length).find((grant) => keyOf(grant) === editing);
  const drawn = behind ? [...part.shown, behind] : part.shown;
  const [went, setWent] = useState<WantedGrant | null>(null);
  if (wanted !== went) {
    setWent(wanted);
    const at = (list: readonly G[]) => list.findIndex((grant) => keyOf(grant) === wanted?.target);
    const grant = exceptions[at(exceptions)];
    if (grant && at(part.shown) === -1) {
      const next = find(wordsOf(grant).place);
      setState(next);
      part.reach(at(rowsOf(next)), next.search);
    }
  }
  const total = exceptions.length;
  return (
    <div className="perm-differs" ref={box}>
      {long ? (
        <SearchField
          value={found.search}
          onChange={(search) => setState(find(search))}
          label={t("Search {group}'s different access", { group: group.name })}
          count={found.search.trim() === "" ? counted(total) : counted(total, rows.length)}
        />
      ) : null}
      {rows.length === 0 ? (
        <EmptyState
          title={unmatched(found.search.trim())}
          action={
            <Button
              onClick={() => {
                setState(find(""));
                // The button goes with the words, and would take the focus with it.
                box.current?.querySelector("input")?.focus();
              }}
            >
              {t("Clear the search")}
            </Button>
          }
          size="compact"
        />
      ) : (
        <ul
          className="perm-exceptions"
          aria-label={t("Where {group}'s access differs", { group: group.name })}
        >
          {drawn.map((grant, index) => children(grant, index, held(keyOf(grant))))}
        </ul>
      )}
      {total > PART ? (
        <LoadMore
          hasMore={part.hasMore}
          onMore={part.more}
          onlyPressed
          status={
            rows.length > PART
              ? t("Showing {count} of {total}", { count: drawn.length, total: rows.length })
              : undefined
          }
        />
      ) : null}
    </div>
  );
}

/**
 * The key of the row the keyboard is in, or in something the row opened,
 * and what each row is given to say so. It is kept while the window itself
 * has no focus, so what is being typed there is not lost, and until the
 * keyboard or a press is elsewhere on the page. Only a list that is `long`
 * is drawn again for it: every row of a short one is drawn whatever is
 * done, but the one in use is known when the list grows long.
 */
function useRowInUse(
  long: boolean,
): [string | null, (key: string) => (event: SyntheticEvent) => void] {
  const used = useRef<string | null>(null);
  const [key, setKey] = useState<string | null>(null);
  const [wasLong, setWasLong] = useState(long);
  if (long !== wasLong) {
    setWasLong(long);
    setKey(used.current);
  }
  const inRow = useRef<Event | null>(null);
  useEffect(() => {
    // Rows hear it first: what a row opened is outside it in the page, not in React.
    const moved = (event: Event) => {
      if (inRow.current === event) return;
      used.current = null;
      setKey(null);
    };
    document.addEventListener("focusin", moved);
    document.addEventListener("pointerdown", moved);
    return () => {
      document.removeEventListener("focusin", moved);
      document.removeEventListener("pointerdown", moved);
    };
  }, []);
  return [
    key,
    (row) => (event) => {
      inRow.current = event.nativeEvent;
      used.current = row;
      if (long) setKey(row);
    },
  ];
}

/**
 * Where the keyboard goes when a row is taken away with the button it was
 * on: the row that took its place, else the list's search, else what the
 * group's own line offers. `item` holds the group; `removed` is told the
 * row's place in the list before `exceptions` change.
 */
export function useAfterRemoval(exceptions: readonly unknown[]): {
  item: RefObject<HTMLLIElement | null>;
  removed: (index: number) => void;
} {
  const item = useRef<HTMLLIElement>(null);
  const removed = useRef<number | null>(null);
  useEffect(() => {
    if (removed.current === null || !item.current) return;
    const at = removed.current;
    removed.current = null;
    const left = item.current.querySelectorAll<HTMLElement>(".perm-exception__head > .ui-button");
    const next =
      left[Math.min(at, left.length - 1)] ??
      item.current.querySelector<HTMLElement>(".perm-differs input") ??
      item.current.querySelector<HTMLElement>(".perm-group__actions button");
    next?.focus();
  }, [exceptions]);
  return {
    item,
    removed: (index) => {
      removed.current = index;
    },
  };
}
