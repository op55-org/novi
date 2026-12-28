import "./LoadMore.css";
import { isNoviError } from "@novi/core";
import { useEffect, useRef, useState } from "react";
import type { ListParts, PartBoundary } from "../api/parts.ts";
import { t } from "../i18n/index.ts";
import { Button } from "./Button.tsx";
import { cx } from "./cx.ts";
import { listScroller, movedByList } from "./listPlace.ts";
import { useLatest } from "./refs.ts";
import { Skeleton } from "./Skeleton.tsx";
import { ListFailure } from "./States.tsx";

/** A cursor boundary, or a local list already held in full. */
export type LoadMoreProps = { status?: string; className?: string | undefined } & (
  | { boundary: PartBoundary | null }
  | {
      hasMore: boolean;
      onMore: () => void;
      loading?: boolean;
      /** For a list with more of the page under it: scrolling past goes there, and only the button asks. */
      onlyPressed?: boolean;
    }
);
/**
 * The end of a long list, which asks for more as it scrolls into view, so a
 * list of thousands draws a page at a time. A quiet "Show more" button does
 * the same from the keyboard, and where the browser cannot tell what is in
 * view. Every row shown so far stays drawn, so each is reachable by Tab.
 */
export function LoadMore(props: LoadMoreProps) {
  const { status, className } = props;
  const boundary =
    "boundary" in props
      ? props.boundary
      : props.hasMore
        ? { state: props.loading ? "loading" : "ready", ask: props.onMore }
        : null;
  const hasMore = boundary !== null;
  const scrolls = hasMore && !("onlyPressed" in props && props.onlyPressed);
  const loading = boundary?.state === "loading";
  const failed = boundary?.state === "failed";
  const onMore = boundary?.ask;
  const sentinel = useRef<HTMLDivElement>(null);
  const latest = useLatest(boundary);
  const pressed = useRef(false);
  useEffect(() => {
    // Once the last part shows, the button goes; where it had focus, the end
    // of the list keeps it, so the next Tab goes on from there.
    if (hasMore || !pressed.current) return;
    pressed.current = false;
    const active = document.activeElement;
    if (active === null || active === document.body)
      sentinel.current?.focus({ preventScroll: true });
  }, [hasMore]);
  useEffect(() => {
    const element = sentinel.current;
    if (!scrolls || !element || typeof IntersectionObserver === "undefined") return;
    const root = listScroller(element);
    if (!root) return;
    const page = root === document.scrollingElement;
    const events = page ? document : root;
    // A boundary may stay in view as the list grows above the active
    // choice. Only a scroll or an explicit request can read past it.
    const ask = () => {
      if (latest.current?.state === "ready") latest.current.ask();
    };
    const observer = new IntersectionObserver((entries) => {
      if (root.scrollHeight <= root.clientHeight && entries.some((entry) => entry.isIntersecting))
        ask();
    });
    observer.observe(element);
    let previous = root.scrollTop;
    const scroll = () => {
      const moved = previous !== root.scrollTop;
      previous = root.scrollTop;
      if (!moved || movedByList(root)) return;
      const rect = element.getBoundingClientRect();
      const top = page ? 0 : root.getBoundingClientRect().top;
      if (rect.bottom > top && rect.top < top + root.clientHeight) ask();
    };
    events.addEventListener("scroll", scroll);
    return () => {
      events.removeEventListener("scroll", scroll);
      observer.disconnect();
    };
  }, [scrolls]);
  return (
    <div className={cx("ui-load-more", className)} ref={sentinel} tabIndex={-1}>
      {status ? (
        <span className="visually-hidden" role="status">
          {status}
        </span>
      ) : null}
      {hasMore && failed ? (
        <span className="ui-load-more__error" role="alert">
          {t("The rest of the list could not be loaded.")}
        </span>
      ) : null}
      {hasMore ? (
        <Button
          variant="quiet"
          size="compact"
          loading={loading}
          onMouseDown={(event) => {
            if (event.currentTarget.closest('[role="listbox"]')) event.preventDefault();
          }}
          onClick={() => {
            pressed.current = true;
            onMore?.();
          }}
        >
          {failed ? t("Retry") : t("Show more")}
        </Button>
      ) : null}
    </div>
  );
}

/** Items in one part of a list shown a part at a time. */
export const PART = 50;

/**
 * A list shown a part at a time: the first `PART` items, then as many more
 * each time `more` is called. It starts again from the first part when the
 * list itself changes (a new search), so a search never draws everything
 * the last one had shown. Give it the same array until the list changes
 * (memoize it): a new array each render starts it again each render. Where
 * the items are edited in place, give what the list is `of` (its search)
 * too: it starts again only when that changes.
 */
export function useShownPart<T>(
  items: readonly T[],
  of: unknown = items,
): {
  shown: readonly T[];
  hasMore: boolean;
  more: () => void;
  /** Shows as many as reach the item at `index`, of this list or the one it is about to be. */
  reach: (index: number, next?: unknown) => void;
} {
  const [state, setState] = useState({ of, count: PART });
  const count = state.of === of ? state.count : PART;
  if (state.of !== of) setState({ of, count: PART });
  return {
    shown: items.length > count ? items.slice(0, count) : items,
    hasMore: items.length > count,
    more: () => setState({ of, count: count + PART }),
    reach: (index, next = of) =>
      setState({ of: next, count: Math.max(next === of ? count : PART, index + 1) }),
  };
}

/** The end of a group, including one that has yet to return its first row. */
export function listEnd({
  list,
  failure,
  className,
}: {
  list: ListParts<unknown>;
  failure: string;
  className?: string | undefined;
}) {
  if (list.firstError) {
    const error = list.firstError;
    if (isNoviError(error) && (error.code === "forbidden" || error.code === "not-found"))
      return (
        <p role="status" className="ui-listbox__empty">
          {error.message}
        </p>
      );
    return (
      <ListFailure onRetry={list.refetch} retrying={list.refetching}>
        {failure}
      </ListFailure>
    );
  }
  if (list.isPending) return <Skeleton height={28} />;
  return list.boundary ? <LoadMore boundary={list.boundary} className={className} /> : null;
}
