import "./floating.css";
import "./Popover.css";
import { Popover as Primitive } from "radix-ui";
import type { ComponentProps, ReactNode } from "react";
import { cx } from "./cx.ts";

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

export interface PopoverContentProps
  extends Omit<ComponentProps<typeof Primitive.Content>, "title"> {
  /** A heading at the top. */
  title?: ReactNode;
  /** `none` for content that brings its own padding (a list). */
  padding?: "default" | "none";
}

export function PopoverContent({
  title,
  padding = "default",
  className,
  children,
  sideOffset = 6,
  collisionPadding = 8,
  align = "start",
  ...rest
}: PopoverContentProps) {
  return (
    <Primitive.Portal>
      <Primitive.Content
        {...rest}
        align={align}
        sideOffset={sideOffset}
        collisionPadding={collisionPadding}
        className={cx("ui-floating", "ui-popover", className)}
        data-padding={padding}
      >
        {title ? <h2 className="ui-popover__title">{title}</h2> : null}
        {children}
      </Primitive.Content>
    </Primitive.Portal>
  );
}
