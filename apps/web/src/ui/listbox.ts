import { type KeyboardEvent, useCallback, useEffect, useRef, useState } from "react";

/**
 * Keyboard movement through a list whose focus stays in a text field (a
 * combobox, the command palette): the field keeps focus and points at the
 * active option with `aria-activedescendant`.
 *
 * ArrowDown and ArrowUp move (wrapping), Home and End jump, Enter chooses.
 * The list scrolls only to show an option the keyboard moved to, or one
 * `show` names (where a list opens on its chosen option): the list growing,
 * a part arriving, or the pointer resting on an option never moves it.
 * `optionId` names an option's element, by its index.
 */
export function useListNavigation<Item>({
  items,
  isDisabled,
  onChoose,
  optionId,
}: {
  items: readonly Item[];
  isDisabled?: (item: Item) => boolean;
  onChoose: (item: Item) => void;
  optionId: (index: number) => string;
}) {
  const [active, setActive] = useState(0);
  // The option to scroll into view once it is drawn active; null when nothing moved by the keyboard.
  const reveal = useRef<number | null>(null);
  const latestId = useRef(optionId);
  latestId.current = optionId;
  useEffect(() => {
    const index = reveal.current;
    if (index === null) return;
    reveal.current = null;
    scrollOptionIntoView(latestId.current(index));
  });
  /** Makes an option active and scrolls it into view. */
  const show = useCallback((index: number) => {
    reveal.current = index;
    setActive(index);
  }, []);

  const enabled = useCallback(
    (index: number) => {
      const item = items[index];
      return item !== undefined && !(isDisabled?.(item) ?? false);
    },
    [items, isDisabled],
  );

  // Keep the active option on the list as it changes (a search narrowed it).
  useEffect(() => {
    setActive((current) => {
      if (current < items.length && enabled(current)) return current;
      const first = items.findIndex((_, index) => enabled(index));
      return first === -1 ? 0 : first;
    });
  }, [items, enabled]);

  const move = (from: number, step: 1 | -1) => {
    const count = items.length;
    for (let offset = 1; offset <= count; offset++) {
      const index = (from + step * offset + count * offset) % count;
      if (enabled(index)) return index;
    }
    return from;
  };

  const onKeyDown = (event: KeyboardEvent<HTMLElement>) => {
    if (items.length === 0) return;
    switch (event.key) {
      case "ArrowDown":
        event.preventDefault();
        show(move(active, 1));
        break;
      case "ArrowUp":
        event.preventDefault();
        show(move(active, -1));
        break;
      case "Home":
        if (event.ctrlKey || event.metaKey || event.currentTarget.tagName !== "INPUT") {
          event.preventDefault();
          show(move(items.length - 1, 1));
        }
        break;
      case "End":
        if (event.ctrlKey || event.metaKey || event.currentTarget.tagName !== "INPUT") {
          event.preventDefault();
          show(move(0, -1));
        }
        break;
      case "Enter": {
        const item = items[active];
        if (item !== undefined && enabled(active)) {
          event.preventDefault();
          onChoose(item);
        }
        break;
      }
    }
  };

  return { active, setActive, show, onKeyDown };
}

/** Scrolls an option into view, as little as it takes. */
export function scrollOptionIntoView(id: string): void {
  const element = document.getElementById(id);
  if (element && typeof element.scrollIntoView === "function")
    element.scrollIntoView({ block: "nearest" });
}

/** Text folded for matching: lower case, without accents. */
export function fold(text: string): string {
  return text.normalize("NFD").replace(/[̀-ͯ]/g, "").toLocaleLowerCase();
}

/** Whether every word of a search appears in a text. */
export function matches(text: string, search: string): boolean {
  const haystack = fold(text);
  return fold(search)
    .split(/\s+/)
    .filter(Boolean)
    .every((word) => haystack.includes(word));
}
