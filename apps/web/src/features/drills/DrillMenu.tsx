import "./drills.css";
import type { StructuredQuery } from "@novi/core";
import { type Drill, drillChoices } from "@novi/query";
import { ChevronLeft, ChevronRight, Filter, RotateCw, Rows3, Split, ZoomIn } from "lucide-react";
import { DropdownMenu } from "radix-ui";
import { type ReactNode, useEffect, useLayoutEffect, useRef, useState } from "react";
import { PHONE, useMediaQuery } from "../../app/media.ts";
import { t } from "../../i18n/index.ts";
import { useEscape, useFloatingContainer, useItemsLoading } from "../../ui/index.ts";
import { focusPage, movedOn } from "../../ui/returnFocus.ts";
import type { ScreenRect } from "../visualization/index.ts";

/**
 * Where focus goes back to when a click's menu closes: what had it when the
 * click came, and whether the click came from the keyboard.
 */
export interface MenuReturn {
  element: HTMLElement;
  /**
   * From the keyboard, focus goes back however the menu closes; from the
   * pointer, on Escape and after an action of the page's own. Neither after
   * a drill, which goes to another question.
   */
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
  /** The page is no question, so a drill leaves it for one: a filter among them says so. */
  leaves?: boolean;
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

/**
 * What a menu lists for a click's drills. Its comparisons with the value
 * are listed themselves where the click offers nothing else; on a page a
 * drill leaves, what filters by the value says that it opens a question,
 * so it is not taken for a filter of that page.
 */
function listed(drills: readonly Drill[], leaves: boolean): Drill[] {
  const [only] = drills;
  if (!leaves && drills.length === 1 && only?.kind === "filter")
    return drillChoices(only).map((choice) => ({ kind: "filter", ...choice }));
  return drills.map((drill) =>
    leaves && drill.kind === "filter"
      ? {
          ...drill,
          label: drill.options
            ? t("Filter in a new question")
            : t("{filter}, in a new question", { filter: drill.label }),
        }
      : drill,
  );
}

const ICONS: Record<Drill["kind"], ReactNode> = {
  filter: <Filter aria-hidden />,
  underlying: <Rows3 aria-hidden />,
  zoom: <ZoomIn aria-hidden />,
  breakout: <Split aria-hidden />,
};

/**
 * The finger lifted last, by its touch's identifier, until the browser has
 * ended its touch. A chart hears a tap as the finger lifts (`pointerup`),
 * and a pointer's event does not say which touch it is: each finger is told
 * by where it lands, which both its events say.
 */
function useLiftedTouch() {
  const lifted = useRef<number | null>(null);
  useEffect(() => {
    const listening = new AbortController();
    const heard = { capture: true, passive: true, signal: listening.signal };
    const landed = new Map<number, { x: number; y: number; touch: number | null }>();
    document.addEventListener(
      "pointerdown",
      ({ pointerType, pointerId, clientX: x, clientY: y }) => {
        if (pointerType === "touch") landed.set(pointerId, { x, y, touch: null });
      },
      heard,
    );
    document.addEventListener(
      "touchstart",
      ({ changedTouches }) => {
        for (const { identifier, clientX, clientY } of changedTouches) {
          const from = ({ x, y }: { x: number; y: number }) => Math.hypot(x - clientX, y - clientY);
          const [finger] = [...landed.values()]
            .filter(({ touch }) => touch === null)
            .sort((a, b) => from(a) - from(b));
          if (finger) finger.touch = identifier;
        }
      },
      heard,
    );
    document.addEventListener(
      "pointerup",
      ({ pointerId }) => {
        const finger = landed.get(pointerId);
        landed.delete(pointerId);
        if (finger) lifted.current = finger.touch;
      },
      heard,
    );
    // A finger the page scrolls under is cancelled, and never lifted.
    document.addEventListener("pointercancel", ({ pointerId }) => landed.delete(pointerId), heard);
    for (const over of ["touchend", "touchcancel"] as const) {
      document.addEventListener(
        over,
        (event) => {
          if (isOf(event, lifted.current)) lifted.current = null;
        },
        heard,
      );
    }
    return () => listening.abort();
  }, []);
  return lifted;
}

/** Whether a touch is among those an event is about. */
const isOf = ({ changedTouches }: TouchEvent, touch: number | null) =>
  [...changedTouches].some(({ identifier }) => identifier === touch);

/**
 * Ends the tap that opened the menu where it is. The browser is not done
 * with a tap when the chart hears it: a mouse press and a click follow at
 * the same place. The press puts the focus on the chart, which closes a
 * menu, and the click would choose an entry opened under the finger.
 * Preventing the touch's end keeps both from being sent: the end of that
 * touch and no other, so a finger resting elsewhere still presses what it
 * is on, and none where the keyboard, a mouse, or a pen opened the menu.
 */
function useTapEnded(anchor: ScreenRect | null) {
  const lifted = useLiftedTouch();
  useLayoutEffect(() => {
    const opener = anchor === null ? null : lifted.current;
    if (opener === null) return;
    const ended = new AbortController();
    const end = (event: TouchEvent) => {
      if (!isOf(event, opener)) return;
      if (event.cancelable) event.preventDefault();
      ended.abort();
    };
    // Not passive: a passive listener cannot prevent anything.
    const heard = { capture: true, passive: false, signal: ended.signal };
    document.addEventListener("touchend", end, heard);
    document.addEventListener("touchcancel", end, heard);
    return () => ended.abort();
  }, [anchor, lifted]);
}

/** The options of a drill that has several, each opening its question. */
function Options({
  of,
  onDrill,
}: {
  of: NonNullable<Drill["options"]>;
  onDrill: DrillMenuProps["onDrill"];
}) {
  return of.map((option) => (
    <DropdownMenu.Item
      key={option.label}
      className="ui-item"
      data-option=""
      onSelect={() => onDrill(option.query)}
    >
      <span className="ui-item__label">{option.label}</span>
    </DropdownMenu.Item>
  ));
}

/**
 * The menu a click on a result opens, at the place clicked: the page's own
 * actions, then the drills in the query library's order: the rows, the
 * value in smaller parts, split by another column, filter by the value.
 * Escape closes it and gives the focus back to what had it
 * when the click came (the table's cell, the chart), as an action of the
 * page's own does, and any close after a click from the keyboard; a click
 * elsewhere leaves the focus where it lands. A drill goes to another
 * question, whose page has the focus.
 */
export function DrillMenu({
  drills,
  actions,
  anchor,
  leaves = false,
  onDrill,
  onClose,
  returnTo,
  waiting = false,
  failure,
}: DrillMenuProps) {
  const open = drills !== null && anchor !== null;
  const own = actions ?? [];
  // A phone has no room for a menu beside a menu: a drill's options take the place of the list.
  const phone = useMediaQuery(PHONE);
  const [entered, setEntered] = useState<number | null>(null);
  useEffect(() => {
    if (!open) setEntered(null);
  }, [open]);
  const drill = (query: StructuredQuery) => {
    chose.current = "drill";
    onDrill(query);
  };
  const shown = listed(drills ?? [], leaves);
  const inside = phone && entered !== null ? shown[entered] : undefined;
  const container = useFloatingContainer();
  const content = useRef<HTMLDivElement>(null);
  const escaped = useRef(false);
  const chose = useRef<"action" | "drill" | null>(null);
  const menu = useEscape(() => {
    escaped.current = true;
    onClose();
  }, content);
  // The page clears what it passed as the menu closes, before the menu is asked where the focus
  // goes: the last one given stands until then.
  const giveBack = useRef(returnTo);
  if (returnTo !== null) giveBack.current = returnTo;
  useItemsLoading(content, waiting);
  // What was chosen is gone from the menu: the first option has the focus, or on the way back the
  // entry that opened them.
  const last = useRef<number | null>(null);
  useEffect(() => {
    const from = last.current;
    last.current = entered;
    if (!open || from === entered) return;
    const next = entered === null ? `[data-entry="${from}"]` : "[data-option]";
    content.current?.querySelector<HTMLElement>(next)?.focus();
  }, [open, entered]);
  useTapEnded(open ? anchor : null);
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
          ref={menu}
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
            const chosen = chose.current;
            const back = to !== null && (to.keyboard || escaped.current || chosen === "action");
            escaped.current = false;
            chose.current = null;
            giveBack.current = null;
            if (chosen === "drill") {
              if (!movedOn()) focusPage();
              return;
            }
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
          {inside?.options ? (
            <>
              <DropdownMenu.Item
                className="ui-item"
                onSelect={(event) => {
                  event.preventDefault();
                  setEntered(null);
                }}
              >
                <ChevronLeft aria-hidden />
                <span className="ui-item__label">{inside.label}</span>
              </DropdownMenu.Item>
              <DropdownMenu.Separator className="ui-floating__separator" />
              <Options of={inside.options} onDrill={drill} />
            </>
          ) : (
            <>
              {own.map((action, index) => (
                <DropdownMenu.Item
                  key={`action-${index}`}
                  className="ui-item"
                  onSelect={() => {
                    chose.current = "action";
                    action.onSelect();
                  }}
                >
                  {action.icon ?? <Filter aria-hidden />}
                  <span className="ui-item__label">{action.label}</span>
                </DropdownMenu.Item>
              ))}
              {own.length > 0 && shown.length > 0 ? (
                <DropdownMenu.Separator className="ui-floating__separator" />
              ) : null}
              {shown.map((entry, index) => {
                const key = `${entry.kind}-${index}`;
                const { options, query } = entry;
                const words = (
                  <>
                    {ICONS[entry.kind]}
                    <span className="ui-item__label">{entry.label}</span>
                    {options ? (
                      <span className="ui-item__end">
                        <ChevronRight size={16} aria-hidden />
                      </span>
                    ) : null}
                  </>
                );
                if (options && phone)
                  return (
                    <DropdownMenu.Item
                      key={key}
                      className="ui-item"
                      data-entry={index}
                      onSelect={(event) => {
                        event.preventDefault();
                        setEntered(index);
                      }}
                    >
                      {words}
                    </DropdownMenu.Item>
                  );
                if (options)
                  return (
                    <DropdownMenu.Sub key={key}>
                      <DropdownMenu.SubTrigger className="ui-item">{words}</DropdownMenu.SubTrigger>
                      <DropdownMenu.Portal container={container}>
                        <DropdownMenu.SubContent
                          className="ui-floating drill-menu drill-menu__sub"
                          sideOffset={2}
                          collisionPadding={8}
                        >
                          <Options of={options} onDrill={drill} />
                        </DropdownMenu.SubContent>
                      </DropdownMenu.Portal>
                    </DropdownMenu.Sub>
                  );
                return query ? (
                  <DropdownMenu.Item key={key} className="ui-item" onSelect={() => drill(query)}>
                    {words}
                  </DropdownMenu.Item>
                ) : null;
              })}
            </>
          )}
        </DropdownMenu.Content>
      </DropdownMenu.Portal>
    </DropdownMenu.Root>
  );
}
