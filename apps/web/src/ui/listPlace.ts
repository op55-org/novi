import { useLayoutEffect, useRef } from "react";

/** The scrollport the row moves in, including a list on the page itself. */
export function listScroller(row: Element) {
  let box = row.parentElement;
  while (box && !/^(auto|scroll)$/.test(getComputedStyle(box).overflowY)) box = box.parentElement;
  return box ?? document.scrollingElement;
}

const adjusted = new WeakMap<Element, number>();

/** A correction to the person's place does not ask for another part. */
export function movedByList(root: Element) {
  if (adjusted.get(root) === root.scrollTop) return true;
  adjusted.delete(root);
  return false;
}

/**
 * Keep the keyed row at the same height in its scrollport across changes
 * to other groups, including groups whose reads render independently.
 * Reading the rectangles forces layout. Correct only the distance still
 * left after the browser's own scroll anchoring.
 */
export function useListPlace() {
  const held = useRef<{ row: Element; stop: () => void } | null>(null);
  useLayoutEffect(
    () => () => {
      held.current?.stop();
      held.current = null;
    },
    [],
  );
  return (row: Element | null, list?: Element | null) => {
    if (held.current?.row === row) return;
    held.current?.stop();
    held.current = null;
    if (!row) return;
    const root = listScroller(row);
    if (!root) return;
    const page = root === document.scrollingElement;
    const events = page ? document : root;
    const measure = () =>
      row.getBoundingClientRect().top - (page ? 0 : root.getBoundingClientRect().top);
    let top = measure();
    let scroll = root.scrollTop;
    const remember = () => {
      scroll = root.scrollTop;
      top = measure();
    };
    const observer = new MutationObserver(() => {
      if (!row.isConnected) return;
      const delta = measure() - top;
      if (Math.abs(delta) >= 0.5) {
        // A short last group can leave blank space below it. Preserve
        // that space if the scroll limit would move the row instead.
        const shortfall = root.scrollTop + delta + root.clientHeight - root.scrollHeight;
        if (shortfall >= 0.5 && list instanceof HTMLElement) {
          const padding = Number.parseFloat(getComputedStyle(list).paddingBottom) || 0;
          list.style.paddingBottom = `${Math.ceil(padding + shortfall)}px`;
        }
        root.scrollTop += measure() - top;
      }
      if (root.scrollTop !== scroll) adjusted.set(root, root.scrollTop);
      remember();
    });
    events.addEventListener("scroll", remember);
    observer.observe(list ?? root, { childList: true, subtree: true, characterData: true });
    held.current = {
      row,
      stop: () => {
        observer.disconnect();
        events.removeEventListener("scroll", remember);
      },
    };
  };
}
