import "./LoadMore.css";
import { useEffect, useRef, useState } from "react";
import { t } from "../i18n/index.ts";
import { Button } from "./Button.tsx";

export interface LoadMoreProps {
  /** Whether there is more to show. Without more, nothing is drawn. */
  hasMore: boolean;
  /** Asks for the next part of the list. */
  onMore: () => void;
  /** Whether the next part is being fetched. */
  loading?: boolean;
  /** What is shown so far, said to assistive technology as the list grows: "50 of 1,200 people". */
  status?: string;
  /**
   * The last part asked for could not be read: the list says so, offers
   * Retry, and does not ask again by itself as it scrolls.
   */
  failed?: boolean;
}

/**
 * The end of a long list, which asks for more as it scrolls into view, so a
 * list of thousands draws a page at a time. A quiet "Show more" button does
 * the same from the keyboard, and where the browser cannot tell what is in
 * view. Every row shown so far stays drawn, so each is reachable by Tab.
 */
export function LoadMore({
  hasMore,
  onMore,
  loading = false,
  status,
  failed = false,
}: LoadMoreProps) {
  const sentinel = useRef<HTMLDivElement>(null);
  const latest = useRef(onMore);
  latest.current = onMore;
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
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) latest.current();
      },
      { rootMargin: "320px 0px" },
    );
    observer.observe(element);
    return () => observer.disconnect();
  }, [hasMore, loading, failed]);
  return (
    <div className="ui-load-more" ref={sentinel} tabIndex={-1}>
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
            onMore();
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
