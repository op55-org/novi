import { useCallback, useEffect, useRef, useState } from "react";

/**
 * How long Allow does nothing after the page appears or its window is
 * returned to, in milliseconds. A site can have someone double-click in a
 * window of its own that closes at the first click, with this page behind
 * it: the second click lands here. Two clicks are one double click within
 * half a second as systems come, and within a second at the slowest they
 * are set to. Who reads the question takes longer than that.
 */
export const ALLOW_WAIT_MS = 1_000;

/**
 * Whether the page has been before the person for `waitMs` without a break:
 * since it was drawn, and since its window last got the focus or was shown
 * again. `settled` is for drawing; `isSettled` answers for this moment, as
 * an event is handled, before anything is drawn again. With no wait it is
 * settled always.
 */
export function useSettled(waitMs: number): { settled: boolean; isSettled: () => boolean } {
  const now = useRef(waitMs <= 0);
  const [settled, setSettled] = useState(waitMs <= 0);
  useEffect(() => {
    if (waitMs <= 0) return;
    let timer: number | undefined;
    const put = (value: boolean) => {
      now.current = value;
      setSettled(value);
    };
    const begin = () => {
      window.clearTimeout(timer);
      put(false);
      timer = window.setTimeout(() => put(true), waitMs);
    };
    begin();
    window.addEventListener("focus", begin);
    // Back by the browser's history, the page is as it was left; back from another tab, it is shown.
    window.addEventListener("pageshow", begin);
    document.addEventListener("visibilitychange", begin);
    return () => {
      window.clearTimeout(timer);
      window.removeEventListener("focus", begin);
      window.removeEventListener("pageshow", begin);
      document.removeEventListener("visibilitychange", begin);
    };
  }, [waitMs]);
  return { settled, isSettled: useCallback(() => now.current, []) };
}
