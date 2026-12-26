import { type RefObject, useEffect, useRef } from "react";

/**
 * A ref to `value` as it was last drawn, for what acts later (a listener, a
 * timer, an answer) and must read it as it is then without being made anew
 * each time it changes.
 */
export function useLatest<T>(value: T): RefObject<T> {
  const latest = useRef(value);
  latest.current = value;
  return latest;
}

/** A ref that says whether what calls it is still drawn, so an answer that comes after is disowned. */
export function useDrawn(): RefObject<boolean> {
  const drawn = useRef(true);
  useEffect(() => {
    drawn.current = true;
    return () => {
      drawn.current = false;
    };
  }, []);
  return drawn;
}
