import { X } from "lucide-react";
import { Dialog as Primitive } from "radix-ui";
import type { ReactNode } from "react";
import { t } from "../../i18n/index.ts";
import { IconButton, useEscape, useFloatingContainer, useReturnFocus } from "../../ui/index.ts";

/**
 * A panel at the side of the dashboard while editing: a filter's settings,
 * how a card is drawn. The cards stay in view beside it; focus moves into
 * it and returns to what opened it.
 */
export function Drawer({
  open,
  onOpenChange,
  title,
  footer,
  children,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: string;
  footer?: ReactNode;
  children: ReactNode;
}) {
  const returnFocus = useReturnFocus(open);
  const container = useFloatingContainer(open);
  const content = useEscape(() => onOpenChange(false));
  return (
    <Primitive.Root open={open} onOpenChange={onOpenChange} modal={false}>
      <Primitive.Portal container={container}>
        <Primitive.Content
          ref={content}
          className="dash-drawer"
          aria-describedby={undefined}
          data-toast-clear=""
          onCloseAutoFocus={returnFocus}
          // Clicking a card beside it keeps it open: the cards are what it is about.
          onInteractOutside={(event) => event.preventDefault()}
        >
          <div className="dash-drawer__header">
            <Primitive.Title className="dash-drawer__title">{title}</Primitive.Title>
            <Primitive.Close asChild>
              <IconButton size="compact" label={t("Close")} icon={<X />} />
            </Primitive.Close>
          </div>
          <div className="dash-drawer__body">{children}</div>
          {footer ? <div className="dash-drawer__footer">{footer}</div> : null}
        </Primitive.Content>
      </Primitive.Portal>
    </Primitive.Root>
  );
}
