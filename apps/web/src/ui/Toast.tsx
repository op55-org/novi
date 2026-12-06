import "./Toast.css";
import { X } from "lucide-react";
import { Toast as Primitive } from "radix-ui";
import { createContext, type ReactNode, useCallback, useContext, useMemo, useState } from "react";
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
}

const ToastContext = createContext<((options: ToastOptions) => void) | null>(null);

/** Shows a toast: `const toast = useToast(); toast({ title: t("Saved") })`. */
export function useToast(): (options: ToastOptions) => void {
  const show = useContext(ToastContext);
  if (!show) throw new Error("useToast needs a ToastProvider around the app.");
  return show;
}

/**
 * Brief messages at the bottom of the window that confirm an action or say
 * it failed, with an action such as Undo. Screen readers announce them;
 * F8 moves focus to them. They stay while hovered or focused, and show in
 * what is shown full screen while something is.
 */
export function ToastProvider({ children }: { children: ReactNode }) {
  const [items, setItems] = useState<ToastItem[]>([]);
  const show = useCallback((options: ToastOptions) => {
    setItems((current) => [
      ...current.slice(-3),
      { ...options, id: Date.now() + Math.random(), open: true },
    ]);
  }, []);
  const close = (id: number) => {
    setItems((current) =>
      current.map((item) => (item.id === id ? { ...item, open: false } : item)),
    );
    // Leave time for the closing motion before forgetting it.
    window.setTimeout(() => setItems((current) => current.filter((item) => item.id !== id)), 400);
  };
  const value = useMemo(() => show, [show]);
  const fullScreen = useFullScreenElement();
  const viewport = <Primitive.Viewport className="ui-toast__viewport" />;
  return (
    <ToastContext.Provider value={value}>
      <Primitive.Provider swipeDirection="down" label={t("Notifications ({hotkey})")}>
        {children}
        {items.map((item) => {
          const tone = item.tone ?? "info";
          return (
            <Primitive.Root
              key={item.id}
              className="ui-toast"
              data-tone={tone}
              open={item.open}
              onOpenChange={(open) => (open ? undefined : close(item.id))}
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
                      onClick={item.action.onAction}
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
