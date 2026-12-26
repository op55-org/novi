import { type AnyRouter, useRouterState } from "@tanstack/react-router";
import { type RefObject, useEffect, useRef, useState } from "react";
import { movedOn } from "../../ui/index.ts";

/**
 * Where the keyboard is as the address changes.
 *
 * A person who goes somewhere is put at the start of the page's main area,
 * so assistive technology reads it from there. An address that changes
 * under what they are already on takes them nowhere: focus, the caret, and
 * a selection stay where they are. A search or a tab written into the
 * address leaves its path as it is. A path that is a new one for the same
 * thing says so (`ofSameThing`): a first save gives what it made its own.
 *
 * Another route draws that thing anew, the field being typed in with it. So
 * as the page before goes, the shell notes what had the keyboard, and gives
 * it to the same field of the page that comes, before the next key.
 */

declare module "@tanstack/react-router" {
  interface HistoryState {
    /** The path this address took the place of, for the same thing (`ofSameThing`). */
    instead?: string;
  }
}

/**
 * What a navigation adds that gives the thing on screen another address,
 * such as its own once its first save made it. It takes the place of the
 * address it had, so Back does not lead to one that would make it again.
 *
 * ```ts
 * void navigate({ to: "/dashboard/$id", params: { id }, ...ofSameThing(router) });
 * ```
 */
export function ofSameThing(router: AnyRouter): { replace: true; state: { instead: string } } {
  return { replace: true, state: { instead: router.latestLocation.pathname } };
}

/** What had the keyboard on a page: a control by its kind, its name, and what it is in. */
interface Held {
  element: Element;
  tag: string;
  called: string;
  /** Its place among the controls called alike, and how many of them the page had. */
  nth: number;
  alike: number;
  /** What was typed in it and the caret or selection there; null for what takes no text. */
  typed: { text: string; start: number; end: number; direction: Direction } | null;
}
type Direction = HTMLInputElement["selectionDirection"];

/** The shell's side of a page that goes and one that comes (`Page` tells it of both). */
export interface Keyboard {
  /** The page is about to go: what it drew is still there. */
  leave(): void;
  /** The page is drawn. */
  arrive(): void;
}

/** How long a page may take to draw the field that had the keyboard. */
const DRAWN_WITHIN_MS = 3000;

/**
 * Tells going somewhere from an address that changes in place. Going moves
 * focus to `main` and does what else a new page asks (`onGoing`), but on
 * the first load. In place, the keyboard goes from one drawing of the thing
 * to the next.
 */
export function useKeyboard(main: RefObject<HTMLElement | null>, onGoing: () => void): Keyboard {
  const pathname = useRouterState({ select: ({ location }) => location.pathname });
  const instead = useRouterState({ select: ({ location }) => location.state.instead });
  const at = useRef(pathname);
  const inPlace = useRef(false);
  // Told apart as it is drawn: the page that comes can be in the same drawing.
  if (at.current !== pathname) {
    inPlace.current = instead === at.current;
    at.current = pathname;
  }
  const waiting = useRef<AbortController | undefined>(undefined);
  useEffect(() => () => waiting.current?.abort(), []);
  const shown = useRef(pathname);
  useEffect(() => {
    if (shown.current === pathname) return;
    shown.current = pathname;
    if (inPlace.current) return;
    waiting.current?.abort();
    onGoing();
    main.current?.focus({ preventScroll: true });
  }, [pathname]);

  const [keyboard] = useState((): Keyboard => {
    let held: Held | null = null;
    return {
      leave() {
        held = inPlace.current ? heldBy(document.activeElement) : null;
      },
      arrive() {
        const had = held;
        held = null;
        // What had it outside the page, in the sidebar, is still there and has it.
        if (!had || had.element.isConnected || giveTo(had)) return;
        if (!movedOn()) main.current?.focus({ preventScroll: true });
        if (!had.typed) return;
        waiting.current?.abort();
        waiting.current = giveOnceDrawn(had);
      },
    };
  });
  return keyboard;
}

const WITHIN = '[role="dialog"], [role="region"], [role="group"], section, fieldset, form';

/** What a control or a part of the page is called: its label, or the text of a button or a link. */
function nameOf(element: Element): string {
  const label = element.getAttribute("aria-label");
  if (label !== null) return label;
  const by = element.getAttribute("aria-labelledby");
  if (by !== null)
    return by
      .split(/\s+/)
      .map((id) => document.getElementById(id)?.textContent ?? "")
      .join(" ");
  if (isTyped(element))
    return [...(element.labels ?? [])].map((each) => each.textContent).join(" ");
  return element.matches("button, a, [role]") ? (element.textContent ?? "") : "";
}

function calledAs(element: Element): string {
  const parts = [element.getAttribute("role"), element.getAttribute("type"), nameOf(element)];
  for (let at = element.parentElement?.closest(WITHIN); at; at = at.parentElement?.closest(WITHIN))
    if (at.hasAttribute("aria-label") || at.hasAttribute("aria-labelledby")) parts.push(nameOf(at));
  return JSON.stringify(parts);
}

const isTyped = (element: Element): element is HTMLInputElement | HTMLTextAreaElement =>
  element instanceof HTMLInputElement || element instanceof HTMLTextAreaElement;

const calledAlike = (tag: string, called: string): Element[] =>
  [...document.getElementsByTagName(tag)].filter((each) => calledAs(each) === called);

function heldBy(element: Element | null): Held | null {
  if (!element || element === document.body) return null;
  const called = calledAs(element);
  const alike = calledAlike(element.tagName, called);
  // A checkbox has no caret, and neither does a field of a kind the browser gives none for.
  const typed =
    isTyped(element) && element.selectionStart !== null && element.selectionEnd !== null
      ? {
          text: element.value,
          start: element.selectionStart,
          end: element.selectionEnd,
          direction: element.selectionDirection,
        }
      : null;
  return {
    element,
    tag: element.tagName,
    called,
    nth: alike.indexOf(element),
    alike: alike.length,
    typed,
  };
}

/** Gives the keyboard to what the page has in place of what had it. False when it has nothing. */
function giveTo({ tag, called, nth, alike, typed }: Held): boolean {
  const found = calledAlike(tag, called);
  const field = found[nth];
  // One more or one less of them, and which it was is a guess.
  if (!(field instanceof HTMLElement) || found.length !== alike) return false;
  if (typed && (!isTyped(field) || field.disabled)) return false;
  // Keys pressed after the page that comes had read what it shows are in the field alone.
  if (typed && isTyped(field) && field.value !== typed.text) {
    if (alike > 1 || field.readOnly || field.type === "password") return false;
    typeInto(field, typed.text);
  }
  field.focus({ preventScroll: true });
  if (document.activeElement !== field) return false;
  if (typed && isTyped(field))
    field.setSelectionRange(typed.start, typed.end, typed.direction ?? "none");
  return true;
}

/** Puts text in a field as typing does, so what draws the field hears of it. */
function typeInto(field: HTMLInputElement | HTMLTextAreaElement, text: string): void {
  // React keeps a setter of its own on the element, and takes what that one set as known.
  Object.getOwnPropertyDescriptor(Object.getPrototypeOf(field), "value")?.set?.call(field, text);
  field.dispatchEvent(new Event("input", { bubbles: true }));
}

/** Gives the keyboard to a field drawn after its page (a panel's, a card's), unless the person goes on. */
function giveOnceDrawn(held: Held): AbortController {
  const over = new AbortController();
  const { signal } = over;
  const drawn = new MutationObserver(() => {
    if (giveTo(held)) over.abort();
  });
  drawn.observe(document.body, { childList: true, subtree: true });
  const late = window.setTimeout(() => over.abort(), DRAWN_WITHIN_MS);
  signal.addEventListener("abort", () => {
    drawn.disconnect();
    window.clearTimeout(late);
  });
  const goesOn = { capture: true, signal };
  document.addEventListener("pointerdown", () => over.abort(), goesOn);
  document.addEventListener(
    "keydown",
    ({ key }) => {
      if (key === "Tab" || key === "Escape") over.abort();
    },
    goesOn,
  );
  return over;
}
