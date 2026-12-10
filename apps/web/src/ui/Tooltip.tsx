import "./floating.css";
import "./Tooltip.css";
import { Tooltip as Primitive } from "radix-ui";
import {
  type ComponentProps,
  type ReactElement,
  type ReactNode,
  useEffect,
  useRef,
  useState,
} from "react";
import { useFloatingContainer } from "./floating.tsx";

/** The keys that move focus, as against those that act (Enter, Space, Escape). */
const MOVING_KEYS = new Set([
  "Tab",
  "ArrowUp",
  "ArrowDown",
  "ArrowLeft",
  "ArrowRight",
  "Home",
  "End",
  "PageUp",
  "PageDown",
]);

/**
 * Whether the person's last act was a key that moves focus. Focus a closing
 * menu or dialog hands back follows a choice, Escape, or a click, never one
 * of these, so it opens no tooltip.
 */
let movedByKeys = false;

if (typeof document !== "undefined") {
  document.addEventListener(
    "keydown",
    (event) => {
      movedByKeys = MOVING_KEYS.has(event.key);
    },
    true,
  );
  document.addEventListener(
    "pointerdown",
    () => {
      movedByKeys = false;
    },
    true,
  );
}

/** Layers that take focus when they open, over what is under them. */
const LAYERS = '[role="dialog"], [role="alertdialog"], [role="menu"]';

export interface TooltipProps
  extends Omit<ComponentProps<typeof Primitive.Trigger>, "content" | "children"> {
  /** What the tooltip says: a short phrase, never something only it says. */
  content: ReactNode;
  /** A keyboard shortcut to show beside it ("Ctrl K"). */
  shortcut?: string;
  side?: "top" | "right" | "bottom" | "left";
  /** One focusable element; it keeps its own accessible name. */
  children: ReactElement;
  /** Holds it open (the component gallery). */
  open?: boolean;
}

/**
 * A short label shown on hover and on focus the keyboard moved there (Tab,
 * an arrow), never on focus a closing menu or dialog hands back. It closes
 * when a menu or dialog opens over it. It repeats what the element's
 * accessible name says (an icon button's label), so nothing is known only
 * from a tooltip.
 *
 * Props it does not use pass to its child, so a tooltip can sit inside
 * another trigger (a menu's button).
 */
export function Tooltip({
  content,
  shortcut,
  side = "top",
  children,
  open: held,
  ref,
  onFocus,
  ...rest
}: TooltipProps) {
  const container = useFloatingContainer();
  const [open, setOpen] = useState(false);
  const trigger = useRef<HTMLButtonElement | null>(null);
  useEffect(() => {
    if (!open) return;
    const close = (event: FocusEvent) => {
      const layer = event.target instanceof Element ? event.target.closest(LAYERS) : null;
      if (layer && !layer.contains(trigger.current)) setOpen(false);
    };
    document.addEventListener("focusin", close, true);
    return () => document.removeEventListener("focusin", close, true);
  }, [open]);
  return (
    <Primitive.Root open={held ?? open} onOpenChange={setOpen}>
      <Primitive.Trigger
        asChild
        {...rest}
        ref={(node) => {
          trigger.current = node;
          if (typeof ref === "function") ref(node);
          else if (ref) ref.current = node;
        }}
        onFocus={(event) => {
          onFocus?.(event);
          // Keeps the primitive from opening it on focus the keyboard did not move here.
          if (!movedByKeys || !event.currentTarget.matches(":focus-visible"))
            event.preventDefault();
        }}
      >
        {children}
      </Primitive.Trigger>
      <Primitive.Portal container={container}>
        <Primitive.Content className="ui-tooltip" side={side} sideOffset={6} collisionPadding={8}>
          {content}
          {shortcut ? <kbd>{shortcut}</kbd> : null}
        </Primitive.Content>
      </Primitive.Portal>
    </Primitive.Root>
  );
}

/** Shares tooltip timing across the app. Render once, around everything. */
export function TooltipProvider({ children }: { children: ReactNode }) {
  return (
    <Primitive.Provider delayDuration={500} skipDelayDuration={300}>
      {children}
    </Primitive.Provider>
  );
}
