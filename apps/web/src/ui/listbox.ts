import { type KeyboardEvent, useCallback, useEffect, useState } from "react";

/**
 * Keyboard movement through a list whose focus stays in a text field (a
 * combobox, the command palette): the field keeps focus and points at the
 * active option with `aria-activedescendant`.
 *
 * ArrowDown and ArrowUp move (wrapping), Home and End jump, Enter chooses.
 */
export function useListNavigation<Item>({
  items,
  isDisabled,
  onChoose,
}: {
  items: readonly Item[];
  isDisabled?: (item: Item) => boolean;
  onChoose: (item: Item) => void;
}) {
  const [active, setActive] = useState(0);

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
        setActive((current) => move(current, 1));
        break;
      case "ArrowUp":
        event.preventDefault();
        setActive((current) => move(current, -1));
        break;
      case "Home":
        if (event.ctrlKey || event.metaKey || event.currentTarget.tagName !== "INPUT") {
          event.preventDefault();
          setActive(move(items.length - 1, 1));
        }
        break;
      case "End":
        if (event.ctrlKey || event.metaKey || event.currentTarget.tagName !== "INPUT") {
          event.preventDefault();
          setActive(move(0, -1));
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

  return { active, setActive, onKeyDown };
}

/** Scrolls an option into view when it becomes active. */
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
