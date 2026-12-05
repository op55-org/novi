import "./Toast.css";
import { CircleAlert, CircleCheck, Info, X } from "lucide-react";
import { Toast as Primitive } from "radix-ui";
import { createContext, type ReactNode, useCallback, useContext, useMemo, useState } from "react";
import { t } from "../i18n/index.ts";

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

const ICONS = { success: CircleCheck, error: CircleAlert, info: Info } as const;

/**
 * Brief messages at the bottom of the window that confirm an action or say
 * it failed, with an action such as Undo. Screen readers announce them;
 * F8 moves focus to them. They stay while hovered or focused.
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
  return (
    <ToastContext.Provider value={value}>
      <Primitive.Provider swipeDirection="down" label={t("Notifications ({hotkey})")}>
        {children}
        {items.map((item) => {
          const tone = item.tone ?? "info";
          const Icon = ICONS[tone];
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
              <Icon className="ui-toast__icon" aria-hidden />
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
        <Primitive.Viewport className="ui-toast__viewport" />
      </Primitive.Provider>
    </ToastContext.Provider>
  );
}
