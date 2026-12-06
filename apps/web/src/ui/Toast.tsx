import "./Toast.css";
import { X } from "lucide-react";
import { Toast as Primitive } from "radix-ui";
import {
  createContext,
  type ReactNode,
  useCallback,
  useContext,
  useState,
  useSyncExternalStore,
} from "react";
import { createPortal } from "react-dom";
import { t } from "../i18n/index.ts";
import { useFullScreenElement } from "./floating.tsx";

export interface ToastOptions {
  /** What happened, in the action's own words: "Saved", "Moved to the trash". */
  title: string;
  description?: string;
  /** `success` confirms an action; `error` says one failed. */
  tone?: "success" | "error" | "info";
  /** One action, such as Undo. */
  action?: { label: string; onAction: () => void };
}

interface ToastItem extends ToastOptions {
  id: number;
  open: boolean;
  scope: number;
}

/** How many failures show at once; an older one gives way to a newer. */
const FAILURES_SHOWN = 3;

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
 * latest change is the one that can be undone from a toast. Failures stay
 * beside it until dismissed or timed out, since each must be read.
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
  /** Runs a toast's action, if its scope is still the current one. */
  act(item: ToastItem): void;
}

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
      const failure = (item: ToastOptions) => item.tone === "error";
      const failures = items.filter(failure);
      // What gives way: to a failure, the oldest failures past the number shown; to a
      // confirmation, the confirmation before it.
      const gone = new Set(
        failure(options)
          ? failures.slice(0, Math.max(0, failures.length - (FAILURES_SHOWN - 1)))
          : items.filter((item) => !failure(item)),
      );
      set([
        ...items.filter((item) => !gone.has(item)),
        { ...options, id: made, open: true, scope: from },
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
      if (item.scope === scope) item.action?.onAction();
    },
  };
}

const ToastContext = createContext<Toaster | null>(null);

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
 * F8 moves focus to them. They stay while hovered or focused, and show in
 * what is shown full screen while something is. Without a `toaster`, the
 * provider keeps its own.
 */
export function ToastProvider({ toaster, children }: { toaster?: Toaster; children: ReactNode }) {
  const [own] = useState(createToaster);
  const store = toaster ?? own;
  const items = useSyncExternalStore(store.subscribe, store.items);
  const fullScreen = useFullScreenElement();
  const viewport = <Primitive.Viewport className="ui-toast__viewport" />;
  return (
    <ToastContext.Provider value={store}>
      <Primitive.Provider swipeDirection="right" label={t("Notifications ({hotkey})")}>
        {children}
        {items.map((item) => {
          const tone = item.tone ?? "info";
          return (
            <Primitive.Root
              key={item.id}
              className="ui-toast"
              data-tone={tone}
              open={item.open}
              onOpenChange={(open) => (open ? undefined : store.close(item.id))}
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
