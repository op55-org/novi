import { type UserDetail, userRoutes } from "@novi/core";
import { useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { KeyRound, LogOut, ShieldCheck, UserCheck, UserMinus, UserX } from "lucide-react";
import { useState } from "react";
import { call, useMe } from "../../../api/index.ts";
import { isAbort, useLeaveSignal, useOneAtATime } from "../../../app/saving.tsx";
import { t } from "../../../i18n/index.ts";
import { ConfirmDialog, type MenuEntry, useToast } from "../../../ui/index.ts";
import { invalidatePeople } from "./data.ts";
import { LinkDialog, linkActionLabel, linkKindFor } from "./links.tsx";
import { RemoveDialog } from "./RemoveDialog.tsx";

/**
 * What can be done to a person from their row and their page: a link to
 * set a password, signing them out everywhere, seeing what they may do,
 * deactivating or reactivating them, and removing someone deactivated for
 * good. Nobody is offered deactivating themselves or the last
 * administrator; the server refuses both too, and its refusal shows in the
 * confirmation if it comes anyway.
 *
 * Deactivating and reactivating name the revision of the person as the
 * page read them; when someone changed them since, the server refuses,
 * the page reads them again, and the action can be taken again on that.
 */

/** The dialogs a person's actions open. */
export type PersonDialog = "link" | "sign-out" | "deactivate" | "remove";

/** A person and the dialog open for them, for screens that act on one person at a time. */
export interface PersonDialogState {
  person: UserDetail;
  /** Null once closed: the person is kept so the dialog can close and return focus. */
  dialog: PersonDialog | null;
}

/** A person's actions, as a menu's entries, and the dialogs they open. */
export function usePersonActions(
  options: {
    includeLink?: boolean;
    /** The people as the page reads them now, so an open dialog acts on the newest read. */
    people?: readonly UserDetail[];
    /** Leaves a page about the person, or takes their row away, once they were removed for good. */
    onRemoved?: (person: UserDetail) => Promise<void>;
  } = {},
) {
  const me = useMe();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const toast = useToast();
  const leaving = useLeaveSignal();
  // One change at a time to each person, whichever way it was asked for.
  const once = useOneAtATime();
  const [open, setOpen] = useState<PersonDialogState | null>(null);

  /** Sets whether a person is active, naming the revision read; a refusal reads them again. */
  const setActive = async (person: UserDetail, active: boolean) => {
    try {
      await call(
        userRoutes.update,
        { params: { id: person.id }, body: { revision: person.revision, active } },
        { signal: leaving() },
      );
    } finally {
      await invalidatePeople(queryClient);
    }
  };

  const reactivate = (person: UserDetail) =>
    void once.run(person.id, async () => {
      try {
        await setActive(person, true);
        toast({ tone: "success", title: t("Reactivated {name}", { name: person.name }) });
      } catch (error) {
        if (isAbort(error)) return;
        toast({
          tone: "error",
          title: t("Novi could not reactivate {name}", { name: person.name }),
          ...(error instanceof Error ? { description: error.message } : {}),
        });
      }
    });

  const entries = (person: UserDetail): MenuEntry[] => {
    const self = person.id === me.user.id;
    const list: MenuEntry[] = [];
    // An address no one verified is no one's to sign in with: no link is made for it.
    if (person.active && person.emailVerified && options.includeLink !== false) {
      list.push({
        label: linkActionLabel(linkKindFor(person)),
        icon: <KeyRound />,
        onSelect: () => setOpen({ person, dialog: "link" }),
      });
    }
    list.push({
      label: t("What can they do?"),
      icon: <ShieldCheck />,
      onSelect: () =>
        void navigate({ to: "/admin/permissions/access", search: { person: person.id } }),
    });
    if (person.active && !self) {
      list.push({
        label: t("Sign out everywhere"),
        icon: <LogOut />,
        onSelect: () => setOpen({ person, dialog: "sign-out" }),
      });
    }
    if (person.active && !self && person.canDeactivate) {
      list.push({ kind: "separator" });
      list.push({
        label: t("Deactivate"),
        icon: <UserX />,
        danger: true,
        onSelect: () => setOpen({ person, dialog: "deactivate" }),
      });
    }
    if (!person.active) {
      list.push({ kind: "separator" });
      list.push({
        label: t("Reactivate"),
        icon: <UserCheck />,
        onSelect: () => reactivate(person),
      });
      list.push({
        label: t("Remove for good"),
        icon: <UserMinus />,
        danger: true,
        onSelect: () => setOpen({ person, dialog: "remove" }),
      });
    }
    return list;
  };

  const close = (next: boolean) => {
    if (!next) setOpen((current) => (current ? { ...current, dialog: null } : null));
  };
  const person = open
    ? (options.people?.find((each) => each.id === open.person.id) ?? open.person)
    : undefined;
  const dialogs =
    open && person ? (
      <>
        <LinkDialog
          person={person}
          kind={linkKindFor(person)}
          open={open.dialog === "link"}
          onOpenChange={close}
        />
        <ConfirmDialog
          open={open.dialog === "sign-out"}
          onOpenChange={close}
          title={t("Sign {name} out everywhere?", { name: person.name })}
          description={t("They will need to sign in again on every device.")}
          confirmLabel={t("Sign out everywhere")}
          onConfirm={() =>
            once.run(`sign-out:${person.id}`, async () => {
              await call(
                userRoutes.signOutEverywhere,
                { params: { id: person.id } },
                { signal: leaving() },
              );
              toast({
                tone: "success",
                title: t("Signed {name} out everywhere", { name: person.name }),
              });
            })
          }
        />
        <ConfirmDialog
          open={open.dialog === "deactivate"}
          onOpenChange={close}
          title={t("Deactivate {name}?", { name: person.name })}
          description={t(
            "They can no longer sign in, and are signed out everywhere. What they made stays, but their public links and subscriptions stop until they are reactivated, and their tokens for agents and any unused invitation or password link end for good.",
          )}
          confirmLabel={t("Deactivate")}
          tone="danger"
          onConfirm={() =>
            once.run(person.id, async () => {
              await setActive(person, false);
              toast({ tone: "success", title: t("Deactivated {name}", { name: person.name }) });
            })
          }
        />
        {open.dialog === "remove" ? (
          <RemoveDialog
            person={person}
            onOpenChange={close}
            onRemoved={async () => options.onRemoved?.(person)}
          />
        ) : null}
      </>
    ) : null;

  return {
    entries,
    dialogs,
    open: (person: UserDetail, dialog: PersonDialog) => setOpen({ person, dialog }),
  };
}
