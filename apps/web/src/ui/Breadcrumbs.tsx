import "./Breadcrumbs.css";
import { ChevronLeft, ChevronRight } from "lucide-react";
import { Children, type ReactNode, useLayoutEffect, useRef, useState } from "react";
import { t } from "../i18n/index.ts";

export interface BreadcrumbsProps {
  /**
   * The steps from the top to the current page: links for the steps above,
   * and the page's name last (text, marked as the current page).
   */
  children: ReactNode;
}

/**
 * Where you are: the path from the top to this page. Where there is no room
 * for all of it, the one step back: the page's own title says the rest.
 */
export function Breadcrumbs({ children }: BreadcrumbsProps) {
  const items = Children.toArray(children);
  const nav = useRef<HTMLElement>(null);
  const path = useRef<HTMLOListElement>(null);
  const [fits, setFits] = useState(true);
  // The whole path keeps its place unseen while the step back stands for it, so its width is
  // known whenever it changes, or the room does.
  useLayoutEffect(() => {
    const [room, whole] = [nav.current, path.current];
    if (!room || !whole) return;
    const measure = () => setFits(whole.offsetWidth <= room.clientWidth);
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const watch = new ResizeObserver(measure);
    watch.observe(room);
    watch.observe(whole);
    return () => watch.disconnect();
  }, []);
  const back = items.at(-2);
  const stepsBack = !fits && back !== undefined;
  return (
    <nav aria-label={t("Breadcrumbs")} className="ui-breadcrumbs" ref={nav}>
      <div className="ui-breadcrumbs__path" data-unseen={stepsBack ? "" : undefined}>
        <ol ref={path}>
          {items.map((item, index) => {
            const last = index === items.length - 1;
            return (
              <li key={index} className="ui-breadcrumbs__step">
                {last ? <span aria-current="page">{item}</span> : item}
                {last ? null : <ChevronRight className="ui-breadcrumbs__separator" aria-hidden />}
              </li>
            );
          })}
        </ol>
      </div>
      {stepsBack ? (
        <div className="ui-breadcrumbs__step ui-breadcrumbs__back">
          <ChevronLeft className="ui-breadcrumbs__separator" aria-hidden />
          {back}
        </div>
      ) : null}
    </nav>
  );
}
