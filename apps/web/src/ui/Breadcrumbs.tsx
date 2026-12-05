import "./Breadcrumbs.css";
import { ChevronRight } from "lucide-react";
import { Children, type ReactNode } from "react";
import { t } from "../i18n/index.ts";
import { cx } from "./cx.ts";

export interface BreadcrumbsProps {
  /**
   * The steps from the top to the current page: links for the steps above,
   * and the page's name last (text, marked as the current page).
   */
  children: ReactNode;
  className?: string;
}

/** Where you are: the path from the top to this page. */
export function Breadcrumbs({ children, className }: BreadcrumbsProps) {
  const items = Children.toArray(children);
  return (
    <nav aria-label={t("Breadcrumbs")} className={cx("ui-breadcrumbs", className)}>
      <ol>
        {items.map((item, index) => {
          const last = index === items.length - 1;
          return (
            <li key={index}>
              {last ? <span aria-current="page">{item}</span> : item}
              {last ? null : <ChevronRight className="ui-breadcrumbs__separator" aria-hidden />}
            </li>
          );
        })}
      </ol>
    </nav>
  );
}
