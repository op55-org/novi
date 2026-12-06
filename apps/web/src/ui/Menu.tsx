import "./floating.css";
import { Check } from "lucide-react";
import { ContextMenu as ContextPrimitive, DropdownMenu as Primitive } from "radix-ui";
import type { ReactElement, ReactNode } from "react";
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

/** A dropdown menu of actions. Arrow keys move, Enter chooses, Escape closes and returns focus. */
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
  return (
    <Primitive.Root open={open} onOpenChange={onOpenChange}>
      <Primitive.Trigger asChild>{trigger}</Primitive.Trigger>
      <Primitive.Portal container={container}>
        <Primitive.Content
          className="ui-floating"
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
  disabled?: boolean;
}

/** A menu opened on an area by right-click, a long press, or the context-menu key. */
export function ContextMenu({ entries, children, disabled }: ContextMenuProps) {
  const container = useFloatingContainer();
  return (
    <ContextPrimitive.Root>
      <ContextPrimitive.Trigger asChild disabled={disabled}>
        {children}
      </ContextPrimitive.Trigger>
      <ContextPrimitive.Portal container={container}>
        <ContextPrimitive.Content className="ui-floating" collisionPadding={8} loop>
          {renderEntries(entries, ContextPrimitive as unknown as Parts)}
        </ContextPrimitive.Content>
      </ContextPrimitive.Portal>
    </ContextPrimitive.Root>
  );
}
