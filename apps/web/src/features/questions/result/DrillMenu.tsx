import type { StructuredQuery } from "@novi/core";
import type { Drill } from "@novi/query";
import { ChevronRight, Filter, Rows3, Split, ZoomIn } from "lucide-react";
import { DropdownMenu } from "radix-ui";
import type { ReactNode } from "react";
import { t } from "../../../i18n/index.ts";
import type { ScreenRect } from "../../visualization/index.ts";

export interface DrillMenuProps {
  /** What the click allows, from `drills`; the menu is closed when null. */
  drills: readonly Drill[] | null;
  /** Where the click was, in the viewport. */
  anchor: ScreenRect | null;
  /** Opens the question a drill leads to. */
  onDrill: (query: StructuredQuery) => void;
  onClose: () => void;
  /** Where focus goes back to: what had it when the click came from the keyboard. */
  returnTo: HTMLElement | null;
}

const ICONS: Record<Drill["kind"], ReactNode> = {
  filter: <Filter aria-hidden />,
  underlying: <Rows3 aria-hidden />,
  zoom: <ZoomIn aria-hidden />,
  breakout: <Split aria-hidden />,
};

/**
 * The menu a click on a result opens, at the place clicked: filter by the
 * value, see the rows, zoom in, break out by another column. Escape closes
 * it and returns focus to the chart or table when the click came from the
 * keyboard.
 */
export function DrillMenu({ drills, anchor, onDrill, onClose, returnTo }: DrillMenuProps) {
  const open = drills !== null && anchor !== null;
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
          className="question-drill__anchor"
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
      <DropdownMenu.Portal>
        <DropdownMenu.Content
          className="ui-floating question-drill"
          align="start"
          sideOffset={4}
          collisionPadding={8}
          aria-label={t("Explore this value")}
          onCloseAutoFocus={(event) => {
            event.preventDefault();
            if (returnTo?.isConnected) returnTo.focus({ preventScroll: true });
          }}
        >
          {drills?.length === 0 ? (
            <DropdownMenu.Label className="ui-floating__label">
              {t("Nothing to explore from here.")}
            </DropdownMenu.Label>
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
                <DropdownMenu.Portal>
                  <DropdownMenu.SubContent
                    className="ui-floating question-drill question-drill__sub"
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
