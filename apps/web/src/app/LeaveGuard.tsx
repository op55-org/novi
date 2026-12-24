import { type ShouldBlockFn, useBlocker } from "@tanstack/react-router";
import { t } from "../i18n/index.ts";
import { ConfirmDialog } from "../ui/index.ts";

export interface LeaveGuardProps {
  /** Whether leaving would lose something, asked as the person leaves. */
  unsaved: () => boolean;
  /** What would be lost: "Your changes to the settings will be lost." */
  description: string;
  /** Whether a move goes ahead unasked, since it stays on the screen or the changes are being saved. */
  lets?: (move: Parameters<ShouldBlockFn>[0]) => boolean;
}

/**
 * Asks before the person leaves a screen that holds something not saved,
 * by a link or the browser's back; the browser itself asks when the tab
 * closes.
 */
export function LeaveGuard({ unsaved, description, lets = () => false }: LeaveGuardProps) {
  const blocker = useBlocker({
    shouldBlockFn: (move) => unsaved() && !lets(move),
    enableBeforeUnload: unsaved,
    withResolver: true,
  });
  return (
    <ConfirmDialog
      open={blocker.status === "blocked"}
      onOpenChange={(open) => {
        if (!open) blocker.reset?.();
      }}
      title={t("Leave without saving?")}
      description={description}
      confirmLabel={t("Leave")}
      tone="danger"
      onConfirm={async () => blocker.proceed?.()}
    />
  );
}
