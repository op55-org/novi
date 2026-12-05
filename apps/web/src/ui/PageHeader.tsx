import "./PageHeader.css";
import type { ReactNode } from "react";

export interface PageHeaderProps {
  title: ReactNode;
  /**
   * What the page's subject says of itself: a collection's own
   * description, a data source's engine. Never an introduction to the page.
   */
  description?: ReactNode;
  /** The page's actions, the primary one last. */
  actions?: ReactNode;
}

/** A page's title row: its name, its subject's own line under it, and its actions at the right. */
export function PageHeader({ title, description, actions }: PageHeaderProps) {
  return (
    <header className="ui-page-header">
      <div className="ui-page-header__titles">
        <h1 className="ui-page-header__title">{title}</h1>
        {description ? <p className="ui-page-header__description">{description}</p> : null}
      </div>
      {actions ? <div className="ui-page-header__actions">{actions}</div> : null}
    </header>
  );
}
