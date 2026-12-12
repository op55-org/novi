import { type RefObject, useEffect } from "react";

/**
 * Keeping the focus on a heading through a sort the page answers. A grid
 * whose headings sort through the page (`HeaderSort.onSort`) is drawn anew
 * for the sorted answer: a new model, or a table that reads on in place of
 * the one that held the rows. The focus was on the heading, in the grid
 * that went, and would fall to the page's body; the grid drawn for the
 * sorted answer gives it back to the same heading.
 */

/** What keeping the focus reads and asks of a grid's model, local or remote. */
export interface FocusedModel {
  readonly focus: { readonly rowIndex: number; readonly column: string } | null;
  /** Index of the shown column, or -1. */
  columnIndex(column: string): number;
  focusCell(rowIndex: number, column: string, options?: { reveal?: boolean }): void;
}

/** The heading that held the focus when a sort was asked, by the visualization it is in. */
const asked = new WeakMap<Element, string>();

/** The visualization a grid's box is in: what keeps a heading's note across its grids. */
const ownerOf = (box: HTMLElement | null): Element | null => box?.closest(".viz") ?? null;

/**
 * Notes the heading that has the focus as a grid asks the page for a sort,
 * where the grid holds the page's focus. The header's row is -1.
 */
export function noteHeadingFocus(model: FocusedModel, box: HTMLElement | null): void {
  const owner = ownerOf(box);
  const focus = model.focus;
  if (box === null || owner === null || focus === null || focus.rowIndex !== -1) return;
  if (!box.contains(document.activeElement)) return;
  asked.set(owner, focus.column);
}

/**
 * Gives the focus back to the heading noted in this grid's visualization
 * when the grid is drawn with the next model, where the focus fell to the
 * page's body with the grid it was in: never where the person has taken
 * it since, nor to a heading the grid no longer shows. A note is for the
 * next model only, and goes once the focus leaves the grid for something
 * else.
 */
export function useHeadingFocus(model: FocusedModel, box: RefObject<HTMLElement | null>): void {
  useEffect(() => {
    const element = box.current;
    const owner = ownerOf(element);
    if (element === null || owner === null) return;
    const column = asked.get(owner);
    if (column === undefined) return;
    asked.delete(owner);
    const active = document.activeElement;
    if (active !== null && active !== document.body) return;
    if (model.columnIndex(column) < 0) return;
    // The grid takes the page's focus, then places it on the heading.
    element.querySelector<HTMLElement>(".hg-scroller")?.focus({ preventScroll: true });
    model.focusCell(-1, column, { reveal: false });
  }, [model, box]);
  useEffect(() => {
    const element = box.current;
    if (element === null) return;
    const left = (event: FocusEvent) => {
      const owner = ownerOf(element);
      const next = event.relatedTarget;
      if (owner !== null && next instanceof Node && !element.contains(next)) asked.delete(owner);
    };
    element.addEventListener("focusout", left);
    return () => element.removeEventListener("focusout", left);
  }, [box]);
}
