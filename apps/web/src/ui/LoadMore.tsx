import "./LoadMore.css";
import { isNoviError } from "@novi/core";
import { useEffect, useRef, useState } from "react";
import type { ListParts, PartBoundary } from "../api/parts.ts";
import { t } from "../i18n/index.ts";
import { Button } from "./Button.tsx";
import { cx } from "./cx.ts";
import { Skeleton } from "./Skeleton.tsx";
import { ListFailure } from "./States.tsx";

/** A cursor boundary, or a local list already held in full. */
export type LoadMoreProps = { status?: string; className?: string | undefined } & (
  | { boundary: PartBoundary | null }
  | { hasMore: boolean; onMore: () => void; loading?: boolean }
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
  const loading = boundary?.state === "loading";
  const failed = boundary?.state === "failed";
  const onMore = boundary?.ask;
  const sentinel = useRef<HTMLDivElement>(null);
  const latest = useRef(boundary);
  latest.current = boundary;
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
    if (!hasMore || loading || failed || !element || typeof IntersectionObserver === "undefined")
      return;
    const observer = new IntersectionObserver((entries) => {
      if (latest.current?.state === "ready" && entries.some((entry) => entry.isIntersecting))
        latest.current.ask();
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, [hasMore, loading, failed]);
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

/**
 * A list shown a part at a time: the first `step` items, then `step` more
 * each time `more` is called. It starts again from the first part when the
 * list itself changes (a new search), so a search never draws everything
 * the last one had shown. Give it the same array until the list changes
 * (memoize it): a new array each render starts it again each render.
 */
export function useShownPart<T>(
  items: readonly T[],
  step = 50,
): { shown: readonly T[]; hasMore: boolean; more: () => void } {
  const [state, setState] = useState({ items, count: step });
  const count = state.items === items ? state.count : step;
  if (state.items !== items) setState({ items, count: step });
  return {
    shown: items.length > count ? items.slice(0, count) : items,
    hasMore: items.length > count,
    more: () => setState({ items, count: count + step }),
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
