import { isNoviError, type RemovalPreview, type UserDetail, userRoutes } from "@novi/core";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { apiQuery, call } from "../../../api/index.ts";
import { useLeaveSignal } from "../../../app/saving.tsx";
import { t } from "../../../i18n/index.ts";
import {
  ConfirmDialog,
  DialogError,
  Field,
  Loading,
  RadioGroup,
  SkeletonText,
  useToast,
} from "../../../ui/index.ts";
import { CollectionPicker } from "../../collections/CollectionPicker.tsx";
import {
  DeletionLines,
  goesWords,
  HeldNotice,
  insideWords,
  isHeld,
  withNames,
} from "../../collections/deletion.tsx";
import { invalidateContent } from "../../collections/dialogs.tsx";
import { invalidatePeople } from "./data.ts";

/** What ends with a person, whatever becomes of their own items. */
function endsWords(preview: RemovalPreview): string[] {
  const { subscriptions, publicLinks } = preview;
  return [
    ...(subscriptions.count > 0
      ? [
          withNames(
            t("{count} subscriptions they made", { count: subscriptions.count }),
            subscriptions,
          ),
        ]
      : []),
    ...(publicLinks.count > 0
      ? [
          withNames(
            t("{count} public links published as them", { count: publicLinks.count }),
            publicLinks,
          ),
        ]
      : []),
  ];
}

/**
 * Asks before a deactivated person is removed for good, which nothing
 * takes back: what ends with them, and, where their personal collection
 * holds anything, whether it is moved to a collection the administrator
 * chooses or deleted with them. The account is the server's, read afresh
 * for each opening; what is sent is the revision and the seal of the one
 * on the screen, so when anything changed since, nobody is removed and the
 * account is read again under the server's words.
 */
export function RemoveDialog({
  person,
  onOpenChange,
  onRemoved,
}: {
  /** The person as the page shows them now. */
  person: Pick<UserDetail, "id" | "name" | "revision">;
  onOpenChange: (open: boolean) => void;
  /**
   * Leaves a page about the person, or takes their row away, before the
   * dialog hands focus back and before anything reads them again; not called
   * once the page was left.
   */
  onRemoved: () => Promise<void>;
}) {
  const queryClient = useQueryClient();
  const toast = useToast();
  const leaving = useLeaveSignal();
  const params = { id: person.id };
  const [items, setItems] = useState<"move" | "delete">("move");
  const [to, setTo] = useState<string | null>(null);
  const preview = useQuery({
    ...apiQuery(userRoutes.removePreview, { params }),
    // An account from another opening is not shown, and none is replaced under the person's pointer.
    staleTime: 0,
    gcTime: 0,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
  });
  const account = preview.isError || preview.isFetching ? undefined : preview.data;
  const inside = account === undefined ? null : insideWords(account.items.inside);
  const moving = inside !== null && items === "move";
  const ready =
    account !== undefined &&
    account.revision === person.revision &&
    (moving ? to !== null : !isHeld(account.items));

  return (
    <ConfirmDialog
      open
      onOpenChange={onOpenChange}
      tone="danger"
      title={t("Remove {name} for good?", { name: person.name })}
      description={t(
        "Their name, their address, and every way they sign in are erased. What they made in shared collections stays. This cannot be undone.",
      )}
      confirmLabel={t("Remove for good")}
      confirmDisabled={!ready}
      onConfirm={async () => {
        if (account === undefined || (moving && to === null)) return;
        const left = leaving();
        try {
          await call(userRoutes.remove, {
            params,
            body: {
              revision: person.revision,
              seal: account.seal,
              items: moving && to !== null ? { do: "move", collectionId: to } : { do: "delete" },
            },
          });
        } catch (error) {
          if (isNoviError(error) && (error.code === "conflict" || error.code === "not-found")) {
            void preview.refetch();
          }
          void invalidatePeople(queryClient);
          throw error;
        }
        toast({ tone: "success", title: t("Removed {name} for good", { name: person.name }) });
        if (!left.aborted) await onRemoved();
        void invalidatePeople(queryClient);
        void invalidateContent(queryClient);
      }}
    >
      {preview.isFetching ? (
        <Loading label={t("Loading what goes with them")}>
          <SkeletonText lines={3} />
        </Loading>
      ) : preview.isError ? (
        <DialogError error={preview.error} />
      ) : account === undefined ? null : account.revision !== person.revision ? (
        <p>{t("They changed since this page was read. Close this and look at them again.")}</p>
      ) : (
        <>
          <DeletionLines label={t("Ends with them")} lines={endsWords(account)} />
          {inside !== null ? (
            <>
              <RadioGroup
                legend={t("Their own items: {things}", { things: inside })}
                value={items}
                onValueChange={(value) => setItems(value === "delete" ? "delete" : "move")}
                options={[
                  { value: "move", label: t("Move them to a collection") },
                  { value: "delete", label: t("Delete them for good") },
                ]}
              />
              {items === "move" ? (
                <Field label={t("Move to")}>
                  <CollectionPicker value={to} onValueChange={setTo} />
                </Field>
              ) : (
                <>
                  <HeldNotice kind="collection" account={account.items} />
                  {isHeld(account.items) ? null : (
                    <DeletionLines
                      label={t("Deleted with them")}
                      lines={goesWords("collection", account.items)}
                    />
                  )}
                </>
              )}
            </>
          ) : null}
        </>
      )}
    </ConfirmDialog>
  );
}
