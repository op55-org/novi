import "./floating.css";
import "./Tooltip.css";
import { Tooltip as Primitive } from "radix-ui";
import type { ComponentProps, ReactElement, ReactNode } from "react";
import { useFloatingContainer } from "./floating.tsx";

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
 * A short label shown on hover and on keyboard focus. It repeats what the
 * element's accessible name says (an icon button's label), so nothing is
 * known only from a tooltip.
 *
 * Props it does not use pass to its child, so a tooltip can sit inside
 * another trigger (a menu's button).
 */
export function Tooltip({
  content,
  shortcut,
  side = "top",
  children,
  open,
  ...rest
}: TooltipProps) {
  const container = useFloatingContainer();
  return (
    <Primitive.Root open={open}>
      <Primitive.Trigger asChild {...rest}>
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
