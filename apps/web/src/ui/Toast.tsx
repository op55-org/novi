import "./Toast.css";
import { X } from "lucide-react";
import { Toast as Primitive } from "radix-ui";
import {
  createContext,
  type ReactNode,
  type RefObject,
  useCallback,
  useContext,
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { createPortal } from "react-dom";
import { t } from "../i18n/index.ts";
import { escapeUpper } from "./escape.ts";
import { useFullScreenElement } from "./floating.tsx";

export interface ToastOptions {
  /** What happened, in the action's own words: "Saved", "Moved to the trash". */
  title: string;
  description?: string;
  /** `success` confirms an action; `error` says one failed. */
  tone?: "success" | "error" | "info";
  /** One action, such as Undo. */
  action?: ToastAction;
}

export interface ToastAction {
  label: string;
  onAction: () => void;
  /**
   * Aborted when the action can no longer be done, such as an undo that
   * needs the screen it was offered on (`useLeaveSignal`): the action goes
   * at once, and the toast stays to be read. Left out for an action that
   * works from anywhere.
   */
  until?: AbortSignal;
}

interface ToastItem extends ToastOptions {
  id: number;
  open: boolean;
  scope: number;
  /** When it was shown (`Date.now()`). */
  at: number;
}

/** How many failures show at once; an older one gives way to a newer. */
const FAILURES_SHOWN = 3;

/** Confirmations this close together arrived together, and say so in one toast. */
const TOGETHER_MS = 1500;

/**
 * Where an app's toasts are kept. Every toast belongs to the scope it was
 * shown in, and what owns the app moves to a new scope when what the toasts
 * spoke of no longer holds (the person signed out): the earlier scope's
 * toasts go at once, a toast shown from it later is never shown, and its
 * action does nothing.
 *
 * One confirmation shows at a time: a newer one takes the place of the one
 * before it, so several quick changes never stack up over the page (at
 * 200% zoom two cover what was changed). Its action goes with it; the
 * latest change is the one that can be undone from a toast. Confirmations
 * without an action that arrive together ("Renamed", then "Saved") are one
 * toast that says both. Failures stay beside it until dismissed or timed
 * out, since each must be read.
 */
export interface Toaster {
  /** The scope toasts are shown in now. */
  scope(): number;
  /** Starts a scope; toasts of every other scope go. */
  setScope(scope: number): void;
  /** Shows a toast that belongs to `scope`, unless that scope has passed. */
  show(options: ToastOptions, scope: number): void;
  items(): readonly ToastItem[];
  subscribe(listener: () => void): () => void;
  /** Starts closing a toast; it is forgotten once its closing motion has had time. */
  close(id: number): void;
  /** Runs a toast's action, if its scope is still the current one and it can still be done. */
  act(item: ToastItem): void;
}

/** The toasts as they are, the one of `id` without its action. */
const withoutAction =
  (id: number) =>
  (item: ToastItem): ToastItem => {
    if (item.id !== id) return item;
    const { action: _action, ...rest } = item;
    return rest;
  };

/** A place to keep toasts, starting in scope 0. */
export function createToaster(): Toaster {
  let scope = 0;
  let items: readonly ToastItem[] = [];
  let made = 0;
  const listeners = new Set<() => void>();
  const set = (next: readonly ToastItem[]) => {
    items = next;
    for (const listener of [...listeners]) listener();
  };
  return {
    scope: () => scope,
    setScope(next) {
      scope = next;
      set(items.filter((item) => item.scope === next));
    },
    show(options, from) {
      if (from !== scope) return;
      made++;
      const id = made;
      options.action?.until?.addEventListener("abort", () => set(items.map(withoutAction(id))), {
        once: true,
      });
      const at = Date.now();
      const failure = (item: ToastOptions) => item.tone === "error";
      const failures = items.filter(failure);
      // A confirmation that arrived with the one before it says both, once each.
      const together = failure(options)
        ? undefined
        : items.findLast(
            (item) =>
              !failure(item) &&
              item.open &&
              !item.action &&
              !options.action &&
              at - item.at < TOGETHER_MS,
          );
      const title = !together
        ? options.title
        : together.title.split(". ").includes(options.title)
          ? together.title
          : `${together.title}. ${options.title}`;
      // What gives way: to a failure, the oldest failures past the number shown; to a
      // confirmation, the confirmation before it.
      const gone = new Set(
        failure(options)
          ? failures.slice(0, Math.max(0, failures.length - (FAILURES_SHOWN - 1)))
          : items.filter((item) => !failure(item)),
      );
      set([
        ...items.filter((item) => !gone.has(item)),
        { ...options, title, id, open: true, scope: from, at },
      ]);
    },
    items: () => items,
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    close(id) {
      set(items.map((item) => (item.id === id ? { ...item, open: false } : item)));
      // Leave time for the closing motion before forgetting it.
      window.setTimeout(() => set(items.filter((item) => item.id !== id)), 400);
    },
    act(item) {
      if (item.scope === scope && !item.action?.until?.aborted) item.action?.onAction();
    },
  };
}

const ToastContext = createContext<Toaster | null>(null);

/**
 * What a toast must not cover: any control the page shows (a button, a
 * link, a field, a disclosure), and what marks itself `data-toast-clear`,
 * such as a bar at the bottom of the window with Save changes or a sheet a
 * phone shows there. A dialog's controls are not counted: toasts sit under
 * its overlay.
 */
const KEEP_CLEAR = [
  "[data-toast-clear]",
  "a[href]",
  "button",
  "input",
  "select",
  "textarea",
  "summary",
  "[tabindex]:not([tabindex='-1'])",
  "[role='button']",
  "[role='link']",
  "[role='tab']",
  "[role='checkbox']",
  "[role='switch']",
  "[role='combobox']",
].join(", ");

/**
 * How far toasts rise from the bottom of the window, in pixels, while they
 * show: to the lowest band as tall as they are (`region`) that holds no
 * control in the column they stand in, so none is ever covered, at any
 * size and however the page scrolls. Where the window has no such band,
 * they stay at the bottom.
 */
function useClearance(showing: boolean, region: RefObject<HTMLElement | null>): number {
  const [lift, setLift] = useState(0);
  const shown = useRef(0);
  useEffect(() => {
    if (!showing) return;
    shown.current = 0;
    let frame = 0;
    const measure = () => {
      const height = window.innerHeight;
      // The column toasts stand in: the window's middle, at most 420 pixels wide.
      const width = Math.min(420, window.innerWidth);
      const left = (window.innerWidth - width) / 2;
      const need = region.current?.getBoundingClientRect().height ?? 0;
      const taken: { top: number; bottom: number }[] = [];
      for (const element of document.querySelectorAll<HTMLElement>(KEEP_CLEAR)) {
        if (element.closest(".ui-toast__viewport, [role='dialog'], [role='alertdialog']")) continue;
        const box = element.getBoundingClientRect();
        if (box.height === 0 || box.top >= height || box.bottom <= 0) continue;
        if (box.right <= left || box.left >= left + width) continue;
        taken.push({ top: box.top, bottom: box.bottom });
      }
      const clearAt = (base: number) =>
        base - need >= 0 && !taken.some((box) => box.bottom > base - need && box.top < base);
      // At the bottom when it is clear; else where they are while that stays clear, so they do
      // not jump as the page scrolls; else from the bottom up, below each control in the way.
      let base = clearAt(height)
        ? height
        : clearAt(height - shown.current)
          ? height - shown.current
          : height;
      for (;;) {
        const inWay = taken.filter((box) => box.bottom > base - need && box.top < base);
        if (inWay.length === 0) break;
        base = Math.min(...inWay.map((box) => box.top));
        if (base - need < 0) {
          base = height;
          break;
        }
      }
      const clear = Math.round(height - base);
      shown.current = clear;
      setLift((before) => (before === clear ? before : clear));
      frame = requestAnimationFrame(measure);
    };
    measure();
    return () => cancelAnimationFrame(frame);
  }, [showing, region]);
  return lift;
}

/**
 * Shows a toast: `const toast = useToast(); toast({ title: t("Saved") })`.
 * The toast belongs to the scope this component was drawn in: one asked
 * for after that scope ended is not shown.
 */
export function useToast(): (options: ToastOptions) => void {
  const toaster = useContext(ToastContext);
  if (!toaster) throw new Error("useToast needs a ToastProvider around the app.");
  const scope = useSyncExternalStore(toaster.subscribe, toaster.scope);
  return useCallback((options: ToastOptions) => toaster.show(options, scope), [toaster, scope]);
}

/**
 * Brief messages at the bottom of the window that confirm an action or say
 * it failed, with an action such as Undo. Screen readers announce them;
 * F8 moves focus to them, and Escape puts the latest away, unless a dialog,
 * a panel, a list, or a menu is open to take it. They stay while hovered or focused, and show in
 * what is shown full screen while something is. Without a `toaster`, the
 * provider keeps its own.
 */
export function ToastProvider({ toaster, children }: { toaster?: Toaster; children: ReactNode }) {
  const [own] = useState(createToaster);
  const store = toaster ?? own;
  const items = useSyncExternalStore(store.subscribe, store.items);
  const fullScreen = useFullScreenElement();
  const region = useRef<HTMLOListElement>(null);
  const lift = useClearance(
    items.some((item) => item.open),
    region,
  );
  const viewport = (
    <Primitive.Viewport
      ref={region}
      // The primitive writes the key that leads there in place of {hotkey}.
      label={t("Notifications ({hotkey})")}
      className="ui-toast__viewport"
      style={lift > 0 ? { bottom: lift } : undefined}
    />
  );
  return (
    <ToastContext.Provider value={store}>
      <Primitive.Provider swipeDirection="right" label={t("Notification")}>
        {children}
        {items.map((item) => {
          const tone = item.tone ?? "info";
          return (
            <Primitive.Root
              key={item.id}
              className="ui-toast"
              // Only a toast takes clicks, not the space around it, and from the moment it is
              // drawn: Radix lets its region take none until it has counted the toast in it.
              style={{ pointerEvents: "auto" }}
              data-tone={tone}
              open={item.open}
              onOpenChange={(open) => (open ? undefined : store.close(item.id))}
              // Escape is for what is on top of the page, unless something in it took it; the
              // toast stays to be read. A press with the keyboard in the toast comes here twice.
              onEscapeKeyDown={(event) => {
                if (!event.defaultPrevented && escapeUpper(document)) event.preventDefault();
              }}
              duration={item.action || tone === "error" ? 8000 : 5000}
              type={tone === "error" ? "foreground" : "background"}
            >
              <div className="ui-toast__text">
                <Primitive.Title className="ui-toast__title">{item.title}</Primitive.Title>
                {item.description ? (
                  <Primitive.Description className="ui-toast__description">
                    {item.description}
                  </Primitive.Description>
                ) : null}
              </div>
              <div className="ui-toast__actions">
                {item.action ? (
                  <Primitive.Action asChild altText={item.action.label}>
                    <button
                      type="button"
                      className="ui-toast__action"
                      onClick={() => store.act(item)}
                    >
                      {item.action.label}
                    </button>
                  </Primitive.Action>
                ) : null}
                <Primitive.Close className="ui-toast__close" aria-label={t("Dismiss")}>
                  <X aria-hidden />
                </Primitive.Close>
              </div>
            </Primitive.Root>
          );
        })}
        {/* Full screen shows nothing outside what it shows: toasts go into it. */}
        {fullScreen ? createPortal(viewport, fullScreen) : viewport}
      </Primitive.Provider>
    </ToastContext.Provider>
  );
}
