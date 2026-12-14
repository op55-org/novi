import "./LinkList.css";
import { cloneElement, type ReactElement, type ReactNode } from "react";
import { cx } from "./cx.ts";

export interface LinkListProps {
  /** Names the list for assistive technology: "Kinds of database". */
  label: string;
  /** `LinkListItem`s. */
  children: ReactNode;
  className?: string;
}

/**
 * Places to go, one per row, in one frame: admin's areas, the kinds of
 * database, a source's tables, what was opened recently. Rows line up with
 * a `Table`'s, so a list of links and a table of things look alike.
 */
export function LinkList({ label, children, className }: LinkListProps) {
  return (
    <ul className={cx("ui-link-list", className)} aria-label={label}>
      {children}
    </ul>
  );
}

export interface LinkListItemProps {
  /** The link, empty: `<Link to="/browse" />`. The row is drawn inside it. */
  link: ReactElement<{ className?: string; children?: ReactNode }>;
  /** What it is called. */
  name: ReactNode;
  /** A kind of thing, where a list holds several kinds. */
  icon?: ReactNode;
  /** Its own description, under its name, on one line. */
  description?: ReactNode;
  /** A short fact at the end of the row: "about 30 thousand rows". */
  meta?: ReactNode;
  /** A separate action, never nested in the row link. */
  action?: ReactNode;
}

/** One row of a `LinkList`: the whole row is the link. */
export function LinkListItem({ link, name, icon, description, meta, action }: LinkListItemProps) {
  return (
    <li className={action ? "ui-link-list__with-action" : undefined}>
      {cloneElement(link, {
        className: cx("ui-link-list__link", link.props.className),
        children: (
          <>
            {icon ? <span className="ui-link-list__icon">{icon}</span> : null}
            <span className="ui-link-list__text">
              <span className="ui-link-list__name">{name}</span>
              {description ? (
                <span className="ui-link-list__description">{description}</span>
              ) : null}
            </span>
            {meta ? <span className="ui-link-list__meta">{meta}</span> : null}
          </>
        ),
      })}
      {action}
    </li>
  );
}
