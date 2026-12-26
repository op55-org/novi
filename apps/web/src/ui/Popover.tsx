import "./floating.css";
import "./Popover.css";
import { Popover as Primitive } from "radix-ui";
import { type ComponentProps, createContext, useContext } from "react";
import { cx } from "./cx.ts";
import { useEscape, useOpen } from "./escape.ts";
import { useFloatingContainer } from "./floating.tsx";

/** Closes the popover its content is in. */
const Close = createContext<() => void>(() => undefined);
/** Whether the popover its content is in is open, which holds the content where it opened. */
const Opened = createContext(false);

/**
 * Something to read or edit in place, anchored to what opened it: a part of
 * the question sentence, a filter. Clicking outside or Escape closes it, and
 * focus returns to what opened it.
 *
 * ```tsx
 * <Popover>
 *   <PopoverTrigger asChild><Button>Filter</Button></PopoverTrigger>
 *   <PopoverContent label="Filter">...</PopoverContent>
 * </Popover>
 * ```
 */
export function Popover({
  open,
  defaultOpen,
  onOpenChange,
  children,
  ...rest
}: ComponentProps<typeof Primitive.Root>) {
  const [shown, change] = useOpen(open, onOpenChange, defaultOpen);
  return (
    <Primitive.Root {...rest} open={shown} onOpenChange={change}>
      <Close.Provider value={() => change(false)}>
        <Opened.Provider value={shown}>{children}</Opened.Provider>
      </Close.Provider>
    </Primitive.Root>
  );
}
export const PopoverTrigger = Primitive.Trigger;
/** Positions the popover against an element other than its trigger. */
export const PopoverAnchor = Primitive.Anchor;
export const PopoverClose = Primitive.Close;

/**
 * A popover's content. It has no heading (docs/design.md, "How much to
 * say"): give it `aria-label`, naming it for assistive technology.
 */
export interface PopoverContentProps extends Omit<ComponentProps<typeof Primitive.Content>, "ref"> {
  /** `none` for content that brings its own padding (a list). */
  padding?: "default" | "none";
}

export function PopoverContent({
  padding = "default",
  className,
  children,
  sideOffset = 6,
  collisionPadding = 8,
  align = "start",
  ...rest
}: PopoverContentProps) {
  const container = useFloatingContainer(useContext(Opened));
  const content = useEscape(useContext(Close));
  return (
    <Primitive.Portal container={container}>
      <Primitive.Content
        {...rest}
        ref={content}
        align={align}
        sideOffset={sideOffset}
        collisionPadding={collisionPadding}
        className={cx("ui-floating", "ui-popover", className)}
        data-padding={padding}
      >
        {children}
      </Primitive.Content>
    </Primitive.Portal>
  );
}
