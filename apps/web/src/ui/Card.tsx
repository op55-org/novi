import "./Card.css";
import type { ElementType, ReactNode } from "react";
import { cx } from "./cx.ts";

export interface CardProps {
  title?: ReactNode;
  /** Buttons at the right of the title. */
  actions?: ReactNode;
  padding?: "none" | "default" | "large";
  /** The element: `section` when it has a title, else `div`. */
  as?: ElementType;
  className?: string;
  children?: ReactNode;
}

/**
 * A frame around data on the page: a chart, a list. Not around a form,
 * which sits on the page (docs/design.md, "Space, shape, and depth"), and
 * never inside another frame.
 */
export function Card({ title, actions, padding = "default", as, className, children }: CardProps) {
  const Element = as ?? (title ? "section" : "div");
  return (
    <Element className={cx("ui-card", className)} data-padding={padding}>
      {title || actions ? (
        <div className="ui-card__header">
          <div className="ui-card__titles">
            {title ? <h2 className="ui-card__title">{title}</h2> : null}
          </div>
          {actions ? <div className="ui-card__actions">{actions}</div> : null}
        </div>
      ) : null}
      {children}
    </Element>
  );
}
