import { type OneTimeLink, type UserDetail, userRoutes } from "@novi/core";
import { useMutation } from "@tanstack/react-query";
import { useCallback, useEffect, useRef } from "react";
import { call } from "../../../api/index.ts";
import { useLeaveSignal, useOneAtATime } from "../../../app/saving.tsx";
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
 * reset. A link is shown once, to copy; closing the dialog forgets it.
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

/** Makes a new invitation or password reset link for a person when opened, and shows it. */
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
  const leaving = useLeaveSignal();
  const once = useOneAtATime<"make">();
  const make = useMutation({
    mutationFn: () =>
      call(
        kind === "invitation" ? userRoutes.invite : userRoutes.passwordReset,
        { params: { id: person.id } },
        { signal: leaving() },
      ),
  });
  const { mutateAsync, reset } = make;
  // A new link replaces the one before it: one request at a time, one per opening.
  const request = useCallback(
    () => void once.run("make", () => mutateAsync()).catch(() => undefined),
    [once.run, mutateAsync],
  );
  const asked = useRef(false);
  useEffect(() => {
    if (open && !asked.current) {
      asked.current = true;
      request();
    }
    if (!open) {
      asked.current = false;
      reset();
    }
  }, [open, request, reset]);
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
      {make.data ? (
        <LinkView link={make.data} kind={kind} onDone={() => onOpenChange(false)} />
      ) : make.isError ? (
        <>
          <DialogError error={make.error} />
          <DialogFooter>
            <Button onClick={() => onOpenChange(false)}>{t("Close")}</Button>
            <Button variant="primary" onClick={request}>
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
