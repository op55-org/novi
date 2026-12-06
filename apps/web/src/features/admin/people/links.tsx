import { type OneTimeLink, type UserDetail, userRoutes } from "@novi/core";
import { useEffect, useState } from "react";
import { call } from "../../../api/index.ts";
import { formatDateTime } from "../../../i18n/format.ts";
import { t } from "../../../i18n/index.ts";
import {
  Button,
  Dialog,
  DialogError,
  DialogFooter,
  Field,
  Loading,
  Skeleton,
  TextField,
  useToast,
} from "../../../ui/index.ts";

/**
 * One-time links an administrator passes on: an invitation, or a password
 * reset. A link is a secret shown once, to copy: it is held only while it
 * is shown, in no cache, and closing its dialog forgets it.
 */

export type LinkKind = "invitation" | "password-reset";

/** The link to choose a password a person needs: an invitation until they have set one. */
export function linkKindFor(person: Pick<UserDetail, "hasPassword">): LinkKind {
  return person.hasPassword ? "password-reset" : "invitation";
}

/** The action that makes a link, as its button says it. */
export function linkActionLabel(kind: LinkKind): string {
  return kind === "invitation" ? t("New invitation link") : t("Reset password");
}

/** A link, selectable, with Copy as the next step. */
export function LinkView({
  link,
  kind,
  onDone,
}: {
  link: OneTimeLink;
  kind: LinkKind;
  onDone: () => void;
}) {
  const toast = useToast();
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(link.url);
      toast({ tone: "success", title: t("Copied") });
    } catch {
      toast({
        tone: "error",
        title: t("Novi could not copy the link"),
        description: t("Select it and copy it."),
      });
    }
  };
  return (
    <div className="app-dialog-form">
      <Field
        label={kind === "invitation" ? t("Invitation link") : t("Password reset link")}
        help={t("Works once, until {date}.", { date: formatDateTime(link.expiresAt) })}
      >
        <TextField
          readOnly
          value={link.url}
          onFocus={(event) => event.currentTarget.select()}
          spellCheck={false}
        />
      </Field>
      <DialogFooter>
        <Button onClick={onDone}>{t("Done")}</Button>
        <Button variant="primary" onClick={() => void copy()} autoFocus>
          {t("Copy link")}
        </Button>
      </DialogFooter>
    </div>
  );
}

/** What one opening of a link dialog holds: the link while it is shown, or why it was not made. */
type Making =
  | { status: "making" }
  | { status: "made"; link: OneTimeLink }
  | { status: "failed"; error: unknown };

/**
 * Makes a new invitation or password reset link for a person when opened,
 * and shows it. What is asked for belongs to one person and one opening:
 * closing the dialog, or opening it for someone else, ends the request and
 * forgets its answer, so a link that arrives late is never shown, and
 * never in another person's dialog. The link is held only while shown.
 */
export function LinkDialog({
  person,
  kind,
  open,
  onOpenChange,
}: {
  person: Pick<UserDetail, "id" | "name">;
  kind: LinkKind;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const [making, setMaking] = useState<Making>({ status: "making" });
  // Raised by Try again: a new request for the same opening.
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    if (!open) return;
    const controller = new AbortController();
    setMaking({ status: "making" });
    call(
      kind === "invitation" ? userRoutes.invite : userRoutes.passwordReset,
      { params: { id: person.id } },
      { signal: controller.signal },
    ).then(
      (link) => {
        if (!controller.signal.aborted) setMaking({ status: "made", link });
      },
      (error: unknown) => {
        if (!controller.signal.aborted) setMaking({ status: "failed", error });
      },
    );
    return () => {
      controller.abort(new DOMException("The link is no longer wanted.", "AbortError"));
      setMaking({ status: "making" });
    };
  }, [open, person.id, kind, attempt]);
  return (
    <Dialog
      open={open}
      onOpenChange={onOpenChange}
      title={
        kind === "invitation"
          ? t("Invitation for {name}", { name: person.name })
          : t("Password reset for {name}", { name: person.name })
      }
    >
      {making.status === "made" ? (
        <LinkView link={making.link} kind={kind} onDone={() => onOpenChange(false)} />
      ) : making.status === "failed" ? (
        <>
          <DialogError error={making.error} />
          <DialogFooter>
            <Button onClick={() => onOpenChange(false)}>{t("Close")}</Button>
            <Button variant="primary" onClick={() => setAttempt((count) => count + 1)}>
              {t("Try again")}
            </Button>
          </DialogFooter>
        </>
      ) : (
        <Loading label={t("Making the link")}>
          <Skeleton height={32} radius="control" />
        </Loading>
      )}
    </Dialog>
  );
}
