import "./floating.css";
import { Check } from "lucide-react";
import { ContextMenu as ContextPrimitive, DropdownMenu as Primitive } from "radix-ui";
import {
  type ReactElement,
  type ReactNode,
  type RefObject,
  useEffect,
  useRef,
  useState,
} from "react";
import { useEscape, useOpen } from "./escape.ts";
import { useFloatingContainer } from "./floating.tsx";
import { movedOn } from "./returnFocus.ts";

/**
 * Menus of actions: a dropdown opened from a button, or a context menu
 * opened by right-click or the context-menu key. Both are written as a list
 * of entries, so one list can serve a row's "more" button and its right
 * click.
 */
export type MenuEntry =
  | {
      kind?: "item";
      label: string;
      icon?: ReactNode;
      onSelect: () => void;
      /** Removes or destroys: shown in the danger color. */
      danger?: boolean;
      disabled?: boolean;
      /** A keyboard shortcut to show at the end ("Ctrl K"). */
      shortcut?: string;
    }
  | { kind: "separator" }
  | { kind: "label"; label: string }
  | {
      kind: "radio";
      /** Names the choice for assistive technology. */
      label: string;
      value: string;
      onValueChange: (value: string) => void;
      options: readonly { value: string; label: string; icon?: ReactNode }[];
    };

/** The parts both kinds of menu are made of. */
interface Parts {
  Item: typeof Primitive.Item;
  Separator: typeof Primitive.Separator;
  Label: typeof Primitive.Label;
  Group: typeof Primitive.Group;
  RadioGroup: typeof Primitive.RadioGroup;
  RadioItem: typeof Primitive.RadioItem;
  ItemIndicator: typeof Primitive.ItemIndicator;
}

function renderEntries(entries: readonly MenuEntry[], parts: Parts): ReactNode {
  return entries.map((entry, index) => {
    const key = `${index}`;
    switch (entry.kind) {
      case "separator":
        return <parts.Separator key={key} className="ui-floating__separator" />;
      case "label":
        return (
          <parts.Label key={key} className="ui-floating__label">
            {entry.label}
          </parts.Label>
        );
      case "radio":
        return (
          <parts.RadioGroup
            key={key}
            aria-label={entry.label}
            value={entry.value}
            onValueChange={entry.onValueChange}
          >
            {entry.options.map((option) => (
              <parts.RadioItem key={option.value} value={option.value} className="ui-item">
                {option.icon}
                <span className="ui-item__label">{option.label}</span>
                <parts.ItemIndicator className="ui-item__check">
                  <Check size={16} aria-hidden />
                </parts.ItemIndicator>
              </parts.RadioItem>
            ))}
          </parts.RadioGroup>
        );
      default:
        return (
          <parts.Item
            key={key}
            className="ui-item"
            data-tone={entry.danger ? "danger" : undefined}
            disabled={entry.disabled}
            onSelect={entry.onSelect}
          >
            {entry.icon}
            <span className="ui-item__label">{entry.label}</span>
            {entry.shortcut ? <span className="ui-item__end">{entry.shortcut}</span> : null}
          </parts.Item>
        );
    }
  });
}

/** The keys that open a dropdown from its control, as the primitive takes them. */
const OPENING_KEYS = new Set(["Enter", " ", "ArrowDown"]);

/**
 * Brings a menu's control fully into view, below what stays at the top of
 * the page (the scroll padding and margins under a sticky bar), before its
 * menu opens beside it: one placed beside a control half out of view can
 * open out of reach, with scrolling locked. The least scroll that does it
 * keeps a pointer that pressed the control over it, not over an item.
 */
function reveal(control: Element): void {
  if (typeof control.scrollIntoView === "function") {
    control.scrollIntoView({ block: "nearest", inline: "nearest" });
  }
}

export interface MenuProps {
  /** The button that opens it. Give an icon-only trigger a label. */
  trigger: ReactElement;
  entries: readonly MenuEntry[];
  align?: "start" | "center" | "end";
  side?: "top" | "right" | "bottom" | "left";
  /** Content above the entries (who is signed in, in the user menu). */
  header?: ReactNode;
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
}

/**
 * A dropdown menu of actions. Arrow keys move, Enter chooses, Escape closes
 * and returns focus. Its control is brought into view before it opens.
 */
export function Menu({
  trigger,
  entries,
  align = "start",
  side = "bottom",
  header,
  open,
  onOpenChange,
}: MenuProps) {
  const container = useFloatingContainer();
  const [shown, change] = useOpen(open, onOpenChange);
  const content = useEscape(() => change(false));
  const touched = useRef(false);
  return (
    <Primitive.Root open={shown} onOpenChange={change}>
      <Primitive.Trigger
        asChild
        onPointerDown={(event) => {
          // A finger opens it as it lifts: until then it may be the start of a scroll, or rest on
          // the control for its name.
          touched.current = event.pointerType === "touch";
          if (touched.current) event.preventDefault();
          else if (event.button === 0 && !event.ctrlKey) reveal(event.currentTarget);
        }}
        onClick={(event) => {
          if (!touched.current) return;
          touched.current = false;
          reveal(event.currentTarget);
          change(!shown);
        }}
        onKeyDown={(event) => {
          if (OPENING_KEYS.has(event.key)) reveal(event.currentTarget);
        }}
      >
        {trigger}
      </Primitive.Trigger>
      <Primitive.Portal container={container}>
        <Primitive.Content
          ref={content}
          className="ui-floating ui-menu"
          align={align}
          side={side}
          sideOffset={4}
          collisionPadding={8}
          loop
          // An entry that moved focus itself (to what it made) keeps it there.
          onCloseAutoFocus={(event) => {
            if (movedOn()) event.preventDefault();
          }}
        >
          {header ?? null}
          {renderEntries(entries, Primitive)}
        </Primitive.Content>
      </Primitive.Portal>
    </Primitive.Root>
  );
}

export interface ContextMenuProps {
  entries: readonly MenuEntry[];
  /** The area that opens the menu on right-click or the context-menu key. */
  children: ReactElement;
}

/** A menu opened on an area by right-click, a long press, or the context-menu key. */
export function ContextMenu({ entries, children }: ContextMenuProps) {
  const container = useFloatingContainer();
  const [open, setOpen] = useState(false);
  const content = useEscape(() => setOpen(false));
  return (
    <ContextPrimitive.Root open={open} onOpenChange={setOpen}>
      <ContextPrimitive.Trigger asChild>{children}</ContextPrimitive.Trigger>
      <ContextPrimitive.Portal container={container}>
        <ContextPrimitive.Content
          ref={content}
          className="ui-floating ui-menu"
          collisionPadding={8}
          loop
        >
          {renderEntries(entries, ContextPrimitive as unknown as Parts)}
        </ContextPrimitive.Content>
      </ContextPrimitive.Portal>
    </ContextPrimitive.Root>
  );
}

/**
 * Keeps the keyboard in a menu whose items load (`loading`), whatever
 * draws it: while they are on their way, focus rests on the menu itself,
 * not on the page an item that went (Retry) dropped it on; when they come,
 * it is on the first of them, so the arrow keys go on from there.
 */
export function useItemsLoading(menu: RefObject<HTMLElement | null>, loading: boolean): void {
  const before = useRef(loading);
  useEffect(() => {
    const element = menu.current;
    const was = before.current;
    before.current = loading;
    if (!element) return;
    const active = document.activeElement;
    const lost = !element.contains(active);
    if (loading && lost) {
      element.focus({ preventScroll: true });
    } else if (!loading && was && (lost || active === element)) {
      element
        .querySelector<HTMLElement>('[role="menuitem"]:not([data-disabled])')
        ?.focus({ preventScroll: true });
    }
  });
}
