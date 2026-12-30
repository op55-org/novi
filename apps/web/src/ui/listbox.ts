import { type KeyboardEvent, useLayoutEffect, useRef, useState } from "react";
import { useListPlace } from "./listPlace.ts";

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
  itemKey,
  search = "",
  autoActivate = true,
  isDisabled,
  onChoose,
  optionId,
}: {
  items: readonly Item[];
  itemKey: (item: Item) => string;
  search?: string;
  /** Leave Enter to a field that also accepts typed text until the person moves. */
  autoActivate?: boolean;
  isDisabled?: (item: Item) => boolean;
  onChoose: (item: Item) => void;
  optionId: (index: number) => string;
}) {
  const [place, setPlace] = useState<{ key: string; search: string } | null>(null);
  const reveal = useRef(false);
  const enabled = (index: number) => {
    const item = items[index];
    return item !== undefined && !isDisabled?.(item);
  };
  const index =
    place?.search === search ? items.findIndex((item) => itemKey(item) === place.key) : -1;
  const active = enabled(index)
    ? index
    : autoActivate
      ? Math.max(
          0,
          items.findIndex((_, i) => enabled(i)),
        )
      : -1;
  const item = items[active];
  const key = item === undefined ? undefined : itemKey(item);
  const setActive = (at: number) => {
    const choice = items[at];
    if (choice !== undefined) setPlace({ key: itemKey(choice), search });
  };
  const show = (at: number) => {
    reveal.current = true;
    setActive(at);
  };
  const keep = useListPlace();
  useLayoutEffect(() => {
    if (key === undefined) {
      keep(null);
      if (place) setPlace(null);
      return;
    }
    if (index !== active) setPlace({ key, search });
    const id = optionId(active);
    if (reveal.current) {
      reveal.current = false;
      scrollOptionIntoView(id);
    }
    const row = document.getElementById(id);
    keep(row, row?.closest('[role="listbox"]'));
  });

  const move = (from: number, step: 1 | -1) => {
    const count = items.length;
    for (let offset = 1; offset <= count; offset++) {
      const index = (from + step * offset + count * offset) % count;
      if (enabled(index)) return index;
    }
    return from;
  };

  const onKeyDown = (event: KeyboardEvent<HTMLElement>) => {
    if (items.length === 0) {
      if (event.key === "Enter") event.preventDefault();
      return;
    }
    const editing = ["INPUT", "TEXTAREA"].includes(event.currentTarget.tagName);
    switch (event.key) {
      case "ArrowDown":
        event.preventDefault();
        show(move(active, 1));
        break;
      case "ArrowUp":
        event.preventDefault();
        show(move(Math.max(active, 0), -1));
        break;
      case "Home":
        if (event.ctrlKey || event.metaKey || !editing) {
          event.preventDefault();
          show(move(items.length - 1, 1));
        }
        break;
      case "End":
        if (event.ctrlKey || event.metaKey || !editing) {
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

const wordsOf = (search: string) => fold(search).split(/\s+/).filter(Boolean);

/** Whether every word of a search appears in a text. */
export function matches(text: string, search: string): boolean {
  const haystack = fold(text);
  return wordsOf(search).every((word) => haystack.includes(word));
}

/** Whether a word of a search appears in a text. */
export function matchesAny(text: string, search: string): boolean {
  const haystack = fold(text);
  return wordsOf(search).some((word) => haystack.includes(word));
}
