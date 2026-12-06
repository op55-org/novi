import "./floating.css";
import "./Popover.css";
import { Popover as Primitive } from "radix-ui";
import type { ComponentProps } from "react";
import { cx } from "./cx.ts";
import { useFloatingContainer } from "./floating.tsx";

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
export const Popover = Primitive.Root;
export const PopoverTrigger = Primitive.Trigger;
/** Positions the popover against an element other than its trigger. */
export const PopoverAnchor = Primitive.Anchor;
export const PopoverClose = Primitive.Close;

/**
 * A popover's content. It has no heading (docs/design.md, "How much to
 * say"): give it `aria-label`, naming it for assistive technology.
 */
export interface PopoverContentProps extends ComponentProps<typeof Primitive.Content> {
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
  const container = useFloatingContainer();
  return (
    <Primitive.Portal container={container}>
      <Primitive.Content
        {...rest}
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
