import "./drills.css";
import type { StructuredQuery } from "@novi/core";
import type { Drill } from "@novi/query";
import { ChevronRight, Filter, RotateCw, Rows3, Split, ZoomIn } from "lucide-react";
import { DropdownMenu } from "radix-ui";
import { type ReactNode, useLayoutEffect, useRef } from "react";
import { t } from "../../i18n/index.ts";
import { useFloatingContainer, useItemsLoading } from "../../ui/index.ts";
import type { ScreenRect } from "../visualization/index.ts";

/**
 * Where focus goes back to when a click's menu closes: what had it when the
 * click came, and whether the click came from the keyboard.
 */
export interface MenuReturn {
  element: HTMLElement;
  /** From the keyboard, focus goes back however the menu closes; from the pointer, on Escape. */
  keyboard: boolean;
}

/** What has focus now, for a menu a click of `cause` opens to give it back to (`MenuReturn`). */
export function menuReturn(cause: "pointer" | "keyboard"): MenuReturn | null {
  const element = document.activeElement;
  return element instanceof HTMLElement && element !== document.body
    ? { element, keyboard: cause === "keyboard" }
    : null;
}

/** An action a page offers for a click before the drills: "Filter this dashboard by Category is Toys". */
export interface ClickAction {
  label: string;
  icon?: ReactNode;
  onSelect: () => void;
}

export interface DrillMenuProps {
  /** What the click allows, from `drills`; the menu is closed when null. */
  drills: readonly Drill[] | null;
  /** The page's own actions for the click, listed first. */
  actions?: readonly ClickAction[] | undefined;
  /** Where the click was, in the viewport. */
  anchor: ScreenRect | null;
  /** Opens the question a drill leads to. */
  onDrill: (query: StructuredQuery) => void;
  onClose: () => void;
  /** Where focus goes back to when the menu closes (`menuReturn`). */
  returnTo: MenuReturn | null;
  /**
   * What the click allows is not known yet: the page waits for what it
   * builds it from (a reading of the question the answer is for). The
   * menu says so, and is busy, until it is.
   */
  waiting?: boolean;
  /** What the click allows could not be worked out: why, and a way to try again. */
  failure?: { message: string; onRetry: () => void } | undefined;
}

const ICONS: Record<Drill["kind"], ReactNode> = {
  filter: <Filter aria-hidden />,
  underlying: <Rows3 aria-hidden />,
  zoom: <ZoomIn aria-hidden />,
  breakout: <Split aria-hidden />,
};

/**
 * Ends the tap that opened the menu where it is. A chart hears a tap as the
 * finger lifts, before the browser is done with it: a mouse press and a
 * click follow at the same place. The press puts the focus on the chart,
 * which closes a menu, and the click would choose an entry opened under the
 * finger. A touch that ends with none begun since the menu opened is that
 * tap, and preventing its end keeps both from being sent.
 */
function useTapEnded(open: boolean) {
  useLayoutEffect(() => {
    if (!open) return;
    const ended = new AbortController();
    const { signal } = ended;
    document.addEventListener("touchstart", () => ended.abort(), {
      capture: true,
      passive: true,
      signal,
    });
    document.addEventListener(
      "touchend",
      (event) => {
        event.preventDefault();
        ended.abort();
      },
      // Not passive: a passive listener cannot prevent anything.
      { capture: true, passive: false, signal },
    );
    return () => ended.abort();
  }, [open]);
}

/**
 * The menu a click on a result opens, at the place clicked: the page's own
 * actions, then filter by the value, see the rows, zoom in, split by
 * another column. Escape closes it and gives the focus back to what had it
 * when the click came (the table's cell, the chart), as any close does
 * after a click from the keyboard; a click elsewhere leaves the focus where
 * it lands.
 */
export function DrillMenu({
  drills,
  actions,
  anchor,
  onDrill,
  onClose,
  returnTo,
  waiting = false,
  failure,
}: DrillMenuProps) {
  const open = drills !== null && anchor !== null;
  const own = actions ?? [];
  const container = useFloatingContainer();
  const content = useRef<HTMLDivElement>(null);
  const escaped = useRef(false);
  // The page clears what it passed as the menu closes, before the menu is asked where the focus
  // goes: the last one given stands until then.
  const giveBack = useRef(returnTo);
  if (returnTo !== null) giveBack.current = returnTo;
  useItemsLoading(content, waiting);
  useTapEnded(open);
  return (
    <DropdownMenu.Root
      open={open}
      onOpenChange={(next) => {
        if (!next) onClose();
      }}
      modal={false}
    >
      <DropdownMenu.Trigger asChild>
        <span
          className="drill-menu__anchor"
          aria-hidden
          tabIndex={-1}
          style={
            anchor
              ? {
                  left: anchor.x,
                  top: anchor.y,
                  width: Math.max(anchor.width, 1),
                  height: Math.max(anchor.height, 1),
                }
              : undefined
          }
        />
      </DropdownMenu.Trigger>
      <DropdownMenu.Portal container={container}>
        <DropdownMenu.Content
          ref={content}
          className="ui-floating drill-menu"
          align="start"
          sideOffset={4}
          collisionPadding={8}
          aria-label={t("Explore this value")}
          // Named by its label, not by the hidden anchor Radix would name it by.
          aria-labelledby={undefined}
          aria-busy={waiting || undefined}
          onEscapeKeyDown={() => {
            escaped.current = true;
          }}
          onCloseAutoFocus={(event) => {
            event.preventDefault();
            const to = giveBack.current;
            const back = to !== null && (to.keyboard || escaped.current);
            escaped.current = false;
            giveBack.current = null;
            if (back && to.element.isConnected) to.element.focus({ preventScroll: true });
          }}
        >
          {waiting ? (
            <DropdownMenu.Label className="ui-floating__label" role="status">
              {t("Loading the choices")}
            </DropdownMenu.Label>
          ) : failure ? (
            <>
              <DropdownMenu.Label className="ui-floating__label" role="alert">
                {failure.message}
              </DropdownMenu.Label>
              <DropdownMenu.Item
                className="ui-item"
                onSelect={(event) => {
                  // The menu stays, and says what the new reading allows once it comes.
                  event.preventDefault();
                  failure.onRetry();
                }}
              >
                <RotateCw aria-hidden />
                <span className="ui-item__label">{t("Retry")}</span>
              </DropdownMenu.Item>
            </>
          ) : drills?.length === 0 && own.length === 0 ? (
            <DropdownMenu.Label className="ui-floating__label">
              {t("Nothing to explore from here.")}
            </DropdownMenu.Label>
          ) : null}
          {own.map((action, index) => (
            <DropdownMenu.Item
              key={`action-${index}`}
              className="ui-item"
              onSelect={() => action.onSelect()}
            >
              {action.icon ?? <Filter aria-hidden />}
              <span className="ui-item__label">{action.label}</span>
            </DropdownMenu.Item>
          ))}
          {own.length > 0 && (drills?.length ?? 0) > 0 ? (
            <DropdownMenu.Separator className="ui-floating__separator" />
          ) : null}
          {drills?.map((drill, index) =>
            drill.kind === "breakout" && drill.options ? (
              <DropdownMenu.Sub key={`${drill.kind}-${index}`}>
                <DropdownMenu.SubTrigger className="ui-item">
                  {ICONS[drill.kind]}
                  <span className="ui-item__label">{drill.label}</span>
                  <span className="ui-item__end">
                    <ChevronRight size={16} aria-hidden />
                  </span>
                </DropdownMenu.SubTrigger>
                <DropdownMenu.Portal container={container}>
                  <DropdownMenu.SubContent
                    className="ui-floating drill-menu drill-menu__sub"
                    sideOffset={2}
                    collisionPadding={8}
                  >
                    {drill.options.map((option) => (
                      <DropdownMenu.Item
                        key={option.label}
                        className="ui-item"
                        onSelect={() => onDrill(option.query)}
                      >
                        <span className="ui-item__label">{option.label}</span>
                      </DropdownMenu.Item>
                    ))}
                  </DropdownMenu.SubContent>
                </DropdownMenu.Portal>
              </DropdownMenu.Sub>
            ) : drill.query ? (
              <DropdownMenu.Item
                key={`${drill.kind}-${index}`}
                className="ui-item"
                onSelect={() => {
                  if (drill.query) onDrill(drill.query);
                }}
              >
                {ICONS[drill.kind]}
                <span className="ui-item__label">{drill.label}</span>
              </DropdownMenu.Item>
            ) : null,
          )}
        </DropdownMenu.Content>
      </DropdownMenu.Portal>
    </DropdownMenu.Root>
  );
}
