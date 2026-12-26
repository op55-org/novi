import "./Dialog.css";
import { NoviError } from "@novi/core";
import { X } from "lucide-react";
import { AlertDialog, Dialog as Primitive } from "radix-ui";
import {
  type ReactElement,
  type ReactNode,
  type RefObject,
  useInsertionEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { t } from "../i18n/index.ts";
import { Button } from "./Button.tsx";
import { useEscape } from "./escape.ts";
import { useFloatingContainer } from "./floating.tsx";
import { IconButton } from "./IconButton.tsx";
import { useReturnFocus } from "./returnFocus.ts";

export interface DialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: ReactNode;
  /**
   * A line under the title, only for what the person must know before they
   * act: what moving something changes, what cannot be undone. Not what the
   * dialog is for; its title says that.
   */
  description?: ReactNode;
  /** The element that opens it, if the dialog owns its trigger. */
  trigger?: ReactElement;
  /** `window`: as large as the window, for what is read at size (an answer). */
  size?: "small" | "medium" | "large" | "window";
  /** The dialog's content; put its buttons in a `DialogFooter`. */
  children: ReactNode;
  /**
   * What the dialog sent is on its way and cannot be taken back: its close
   * button is unavailable, Escape and a click outside do nothing, its body
   * takes no input, and it is marked busy for assistive technology. The page
   * still closes it. Every dialog with a button that shows it is working
   * passes that here; a way to stop waiting, where there is one, carries
   * `data-while-held` and can be pressed still.
   */
  held?: boolean;
  /**
   * Said once what a held dialog sent has had no answer for as long as one
   * is waited for (`late` of a `Submit`): that it may have been done, and
   * how to look. From then on the dialog can be closed; what it sent stays
   * in view, held.
   */
  late?: ReactNode;
}

/**
 * What every dialog that holds while a change is on its way does: the
 * person cannot close it while it is `kept`, and assistive technology
 * hears it is busy.
 */
function heldContent(held: boolean, kept = held) {
  return {
    "aria-busy": held || undefined,
    onEscapeKeyDown: (event: KeyboardEvent) => {
      if (kept) event.preventDefault();
    },
  };
}

const WHILE_HELD = "[data-while-held]";

/** What of `area` is held: all of it, or all around what is marked to work still. */
function partsHeld(area: Element): Element[] {
  if (area.matches(WHILE_HELD)) return [];
  if (!area.querySelector(WHILE_HELD)) return [area];
  return [...area.children].flatMap(partsHeld);
}

/**
 * The part of a dialog that takes no input while the dialog holds, so what
 * it shows stays what it sent: a field or a choice changed then would say
 * something else than what is being done. What had focus in it hands that
 * to the dialog, and has it back once the dialog no longer holds.
 */
function DialogInput({
  area,
  held,
  className,
  children,
}: {
  area: RefObject<HTMLDivElement | null>;
  held: boolean;
  className: string;
  children: ReactNode;
}) {
  const waiting = useRef<HTMLElement | null>(null);
  const parts = useRef<Element[]>([]);
  // Let go of before what is drawn next takes the focus as it is put in place (`autoFocus`, the
  // choice after a conflict): what is inert cannot have it.
  useInsertionEffect(() => {
    if (!held) for (const part of parts.current) part.removeAttribute("inert");
  }, [held]);
  // Given back here and not on cleaning up, after which React puts the focus where it was before.
  useLayoutEffect(() => {
    const element = area.current;
    if (!element) return;
    const dialog = element.closest<HTMLElement>(".ui-dialog");
    const focused = document.activeElement;
    // Asked again each time its content is drawn: what is drawn while it holds is held too.
    const now = held ? partsHeld(element) : [];
    if (focused instanceof HTMLElement && now.some((part) => part.contains(focused))) {
      waiting.current = focused;
      // Before it is inert: the browser would drop the focus, and with it the keyboard's place.
      dialog?.focus({ preventScroll: true });
    }
    for (const part of parts.current) if (!now.includes(part)) part.removeAttribute("inert");
    for (const part of now) part.setAttribute("inert", "");
    parts.current = now;
    if (held) return;
    if (focused === dialog) waiting.current?.focus({ preventScroll: true });
    waiting.current = null;
  }, [area, held, children]);
  return (
    <div className={className} ref={area}>
      {children}
    </div>
  );
}

/**
 * A task that needs the person's full attention before they go on: naming
 * a new collection, choosing where to move something. Focus moves into it,
 * stays there, and returns to what opened it.
 */
export function Dialog({
  open,
  onOpenChange,
  title,
  description,
  trigger,
  size = "small",
  children,
  held = false,
  late,
}: DialogProps) {
  const overdue = held && Boolean(late);
  const kept = held && !overdue;
  const body = useRef<HTMLDivElement>(null);
  const returnFocus = useReturnFocus(open);
  const container = useFloatingContainer(open);
  const change = (next: boolean) => {
    if (next || !kept) onOpenChange(next);
  };
  const content = useEscape(() => change(false));
  return (
    <Primitive.Root open={open} onOpenChange={change}>
      {trigger ? <Primitive.Trigger asChild>{trigger}</Primitive.Trigger> : null}
      <Primitive.Portal container={container}>
        <Primitive.Overlay className="ui-dialog__overlay" />
        <Primitive.Content
          ref={content}
          className="ui-dialog"
          data-size={size}
          onCloseAutoFocus={returnFocus}
          {...heldContent(held, kept)}
          onInteractOutside={(event) => {
            if (kept) event.preventDefault();
          }}
          // Start in the dialog's content, not on its close button, whose tooltip would open.
          onOpenAutoFocus={(event) => {
            const first = body.current?.querySelector<HTMLElement>(FOCUSABLE);
            if (!first) return;
            event.preventDefault();
            first.focus();
          }}
          // Without a description, say so; Radix otherwise warns that one is missing.
          {...(description ? {} : { "aria-describedby": undefined })}
        >
          <div className="ui-dialog__header">
            <div className="ui-dialog__titles">
              <Primitive.Title className="ui-dialog__title">{title}</Primitive.Title>
              {description ? (
                <Primitive.Description className="ui-dialog__description">
                  {description}
                </Primitive.Description>
              ) : null}
            </div>
            <Primitive.Close asChild>
              <IconButton
                className="ui-dialog__close"
                label={t("Close")}
                icon={<X />}
                disabled={kept}
              />
            </Primitive.Close>
          </div>
          {overdue ? (
            <p className="ui-dialog__late" role="alert">
              {late}
            </p>
          ) : null}
          <DialogInput className="ui-dialog__body" area={body} held={held}>
            {children}
          </DialogInput>
        </Primitive.Content>
      </Primitive.Portal>
    </Primitive.Root>
  );
}

/**
 * What can take focus when a dialog opens. (A field with `autoFocus` is
 * focused before this is asked, and keeps focus.)
 */
const FOCUSABLE =
  "input:not([disabled]):not([type=hidden]), select:not([disabled]), textarea:not([disabled]), button:not([disabled]), [href], [tabindex]:not([tabindex='-1'])";

/** The row of a dialog's buttons: the primary one last. */
export function DialogFooter({ children }: { children: ReactNode }) {
  return <div className="ui-dialog__footer">{children}</div>;
}

/** Shows why a dialog's action failed, above its buttons. */
export function DialogError({ error }: { error: unknown }) {
  if (!error) return null;
  return (
    <p className="ui-dialog__error" role="alert">
      {error instanceof Error ? error.message : t("Something went wrong. Try again.")}
    </p>
  );
}

export interface ConfirmDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** The question, naming the thing: "Move “Sales” to the trash?" */
  title: ReactNode;
  /** What will happen, and whether it can be undone. */
  description: ReactNode;
  /** The action, as the button says it: "Move to trash". */
  confirmLabel: string;
  /** `danger` when the action destroys or removes. */
  tone?: "default" | "danger";
  /** Runs the action. The dialog closes when it resolves and shows the error when it rejects. */
  onConfirm: () => Promise<unknown> | undefined;
  /** True while the action cannot be taken: what it would do is not known yet, or it is refused. */
  confirmDisabled?: boolean;
  /** A choice the action takes, such as a checkbox, between the description and the buttons. */
  children?: ReactNode;
}

/**
 * Asks before an action that removes or changes a lot. It says what will
 * happen and names the action on its button; Cancel has focus first, so
 * Enter alone never destroys. While the action is on its way, it holds as
 * a held `Dialog` does, its choice with it.
 */
export function ConfirmDialog({
  open,
  onOpenChange,
  title,
  description,
  confirmLabel,
  tone = "default",
  onConfirm,
  confirmDisabled = false,
  children,
}: ConfirmDialogProps) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const choice = useRef<HTMLDivElement>(null);
  const returnFocus = useReturnFocus(open);

  const change = (next: boolean) => {
    if (!next && busy) return;
    if (!next) setError(null);
    onOpenChange(next);
  };
  const content = useEscape(() => change(false));

  const confirm = async () => {
    setBusy(true);
    setError(null);
    try {
      await onConfirm();
      setBusy(false);
      onOpenChange(false);
    } catch (caught) {
      setBusy(false);
      setError(caught instanceof Error ? caught : new NoviError("internal", String(caught)));
    }
  };

  const container = useFloatingContainer(open);
  return (
    <AlertDialog.Root open={open} onOpenChange={change}>
      <AlertDialog.Portal container={container}>
        <AlertDialog.Overlay className="ui-dialog__overlay" />
        <AlertDialog.Content
          ref={content}
          className="ui-dialog"
          onCloseAutoFocus={returnFocus}
          {...heldContent(busy)}
        >
          <div className="ui-dialog__header">
            <div className="ui-dialog__titles">
              <AlertDialog.Title className="ui-dialog__title">{title}</AlertDialog.Title>
              <AlertDialog.Description className="ui-dialog__description">
                {description}
              </AlertDialog.Description>
            </div>
          </div>
          <div className="ui-dialog__body">
            {children ? (
              <DialogInput className="ui-dialog__choice" area={choice} held={busy}>
                {children}
              </DialogInput>
            ) : null}
            <DialogError error={error} />
            <DialogFooter>
              <AlertDialog.Cancel asChild>
                <Button variant="secondary" disabled={busy}>
                  {t("Cancel")}
                </Button>
              </AlertDialog.Cancel>
              <Button
                variant={tone === "danger" ? "danger" : "primary"}
                loading={busy}
                disabled={confirmDisabled && !busy}
                onClick={() => {
                  if (!confirmDisabled) void confirm();
                }}
              >
                {confirmLabel}
              </Button>
            </DialogFooter>
          </div>
        </AlertDialog.Content>
      </AlertDialog.Portal>
    </AlertDialog.Root>
  );
}
