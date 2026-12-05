import "./Card.css";
import type { ElementType, ReactNode } from "react";
import { cx } from "./cx.ts";

export interface CardProps {
  title?: ReactNode;
  description?: ReactNode;
  /** Buttons at the right of the title. */
  actions?: ReactNode;
  padding?: "none" | "default" | "large";
  /** The element: `section` when it has a title, else `div`. */
  as?: ElementType;
  className?: string;
  children?: ReactNode;
}

/** A panel on the page: a group of settings, a chart, a list. */
export function Card({
  title,
  description,
  actions,
  padding = "default",
  as,
  className,
  children,
}: CardProps) {
  const Element = as ?? (title ? "section" : "div");
  return (
    <Element className={cx("ui-card", className)} data-padding={padding}>
      {title || actions ? (
        <div className="ui-card__header">
          <div className="ui-card__titles">
            {title ? <h2 className="ui-card__title">{title}</h2> : null}
            {description ? <p className="ui-card__description">{description}</p> : null}
          </div>
          {actions ? <div className="ui-card__actions">{actions}</div> : null}
        </div>
      ) : null}
      {children}
    </Element>
  );
}
