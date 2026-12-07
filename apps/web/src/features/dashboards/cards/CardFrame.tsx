import { ArrowDown, ArrowUp, Ellipsis } from "lucide-react";
import { type KeyboardEvent, type ReactNode, useEffect, useId, useRef } from "react";
import { t } from "../../../i18n/index.ts";
import { cx, IconButton, Menu, type MenuEntry } from "../../../ui/index.ts";
import { useCardOrder, useDashboard } from "../context.ts";
import type { DraftCard } from "../document.ts";
import { type Box, COLUMNS } from "../layout.ts";

export interface CardFrameProps {
  card: DraftCard;
  /** The card's title, shown in its header; none for a heading or a card the person may not see. */
  title?: ReactNode;
  /** Stands in the header in place of a title: a heading's text, or the field that edits it. */
  headerContent?: ReactNode;
  /** The card's name for assistive technology and for what is announced while it moves. */
  label: string;
  /** The card's menu; none when it has nothing to offer. */
  menu: readonly MenuEntry[];
  /** More buttons in the header, before the menu (shown with it, on hover or focus). */
  actions?: ReactNode;
  editing: boolean;
  /** The smallest it may be made. */
  min: { w: number; h: number };
  /** Moves or resizes the card from the keyboard, other cards making room. */
  onPlace?: ((box: Box) => void) | undefined;
  /** Shown over the bottom of the body: a run under way. */
  status?: ReactNode;
  /** The answer shown is out of date: drawn quieter. */
  stale?: boolean;
  /** Whether it is in view, near, or far: given for cards that run. */
  observed?: boolean;
  className?: string;
  /** The card's content; none for a heading, which is all header. */
  children?: ReactNode;
}

/**
 * A card on the dashboard: a quiet frame with its title, its content, and
 * a menu shown on hover or focus. While editing, the header is where it is
 * dragged from, and the card itself can be focused and moved with the
 * arrow keys (resized with Shift and the arrow keys), what changed being
 * announced.
 */
export function CardFrame({
  card,
  title,
  headerContent,
  label,
  menu,
  actions,
  editing,
  min,
  onPlace,
  status,
  stale,
  observed,
  className,
  children,
}: CardFrameProps) {
  const { observe, actions: page, phone, dispatch } = useDashboard();
  const order = useCardOrder();
  const element = useRef<HTMLElement>(null);
  // On a phone, cards stand in one column: one is moved a step in that order from its menu.
  const placing = editing && !phone ? onPlace : undefined;
  const at = order.indexOf(card.id);
  const steps: MenuEntry[] =
    editing && phone && at !== -1
      ? [
          ...(at > 0
            ? [
                {
                  label: t("Move up"),
                  icon: <ArrowUp aria-hidden />,
                  onSelect: () => {
                    dispatch({ type: "step-card", id: card.id, step: -1 });
                    page.announce(t("{card}: moved up", { card: label }));
                  },
                },
              ]
            : []),
          ...(at < order.length - 1
            ? [
                {
                  label: t("Move down"),
                  icon: <ArrowDown aria-hidden />,
                  onSelect: () => {
                    dispatch({ type: "step-card", id: card.id, step: 1 });
                    page.announce(t("{card}: moved down", { card: label }));
                  },
                },
              ]
            : []),
        ]
      : [];
  const entries: readonly MenuEntry[] =
    steps.length > 0 && menu.length > 0
      ? [...steps, { kind: "separator" }, ...menu]
      : [...steps, ...menu];
  const titleId = useId();
  const helpId = useId();

  useEffect(() => {
    if (!observed || !element.current) return;
    return observe(element.current, card.id);
  }, [observed, observe, card.id]);

  const onKeyDown = (event: KeyboardEvent<HTMLElement>) => {
    if (!editing || !placing || event.target !== event.currentTarget) return;
    const step: Record<string, [number, number]> = {
      ArrowLeft: [-1, 0],
      ArrowRight: [1, 0],
      ArrowUp: [0, -1],
      ArrowDown: [0, 1],
    };
    const move = step[event.key];
    if (!move || event.altKey || event.ctrlKey || event.metaKey) return;
    event.preventDefault();
    const [dx, dy] = move;
    if (event.shiftKey) {
      const w = Math.min(Math.max(min.w, card.w + dx), COLUMNS - card.x);
      const h = Math.max(min.h, card.h + dy);
      if (w === card.w && h === card.h) return;
      placing({ x: card.x, y: card.y, w, h });
      page.announce(t("{card}: {w} columns wide, {h} rows tall", { card: label, w, h }));
    } else {
      const x = Math.min(Math.max(0, card.x + dx), COLUMNS - card.w);
      const y = Math.max(0, card.y + dy);
      if (x === card.x && y === card.y) return;
      placing({ x, y, w: card.w, h: card.h });
      page.announce(t("{card}: column {x}, row {y}", { card: label, x: x + 1, y: y + 1 }));
    }
  };

  const showHeader =
    editing || title !== undefined || headerContent !== undefined || entries.length > 0;
  return (
    <section
      ref={element}
      className={cx("dash-card", className)}
      data-kind={card.kind}
      data-editing={editing ? "" : undefined}
      data-untitled={title === undefined && headerContent === undefined ? "" : undefined}
      aria-labelledby={title !== undefined ? titleId : undefined}
      aria-label={title !== undefined ? undefined : label}
      aria-describedby={placing ? helpId : undefined}
      tabIndex={editing ? 0 : undefined}
      onKeyDown={onKeyDown}
    >
      {showHeader ? (
        <header className="dash-card__header">
          {headerContent !== undefined ? (
            headerContent
          ) : title !== undefined ? (
            <h2 id={titleId} className="dash-card__title">
              {title}
            </h2>
          ) : (
            <span className="dash-card__title" />
          )}
          <div className="dash-card__actions">
            {actions}
            {entries.length > 0 ? (
              <Menu
                align="end"
                trigger={
                  <IconButton
                    size="compact"
                    label={t("Options for {card}", { card: label })}
                    icon={<Ellipsis />}
                  />
                }
                entries={entries}
              />
            ) : null}
          </div>
        </header>
      ) : null}
      {children !== undefined ? (
        <div className="dash-card__body" data-card-body="" data-stale={stale ? "" : undefined}>
          {children}
        </div>
      ) : null}
      {status ? <div className="dash-card__status">{status}</div> : null}
      {placing ? (
        <span id={helpId} className="visually-hidden">
          {t("Arrow keys move it. Shift and the arrow keys change its size.")}
        </span>
      ) : null}
    </section>
  );
}
