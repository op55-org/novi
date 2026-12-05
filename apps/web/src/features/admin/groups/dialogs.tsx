import {
  datasourceRoutes,
  type GroupDetail,
  groupRoutes,
  isNoviError,
  permissionRoutes,
  type UserDetail,
} from "@novi/core";
import { useMutation, useQueries, useQuery, useQueryClient } from "@tanstack/react-query";
import { type FormEvent, useEffect, useState } from "react";
import { apiQuery, call } from "../../../api/index.ts";
import { t } from "../../../i18n/index.ts";
import {
  Button,
  Checkbox,
  ConfirmDialog,
  Dialog,
  DialogError,
  DialogFooter,
  Field,
  LoadMore,
  serverFieldErrors,
  TextField,
  useToast,
} from "../../../ui/index.ts";
import { invalidatePeople, usePeople, useSettled } from "../people/data.ts";
import { groupMembersQuery, membersOf, useMembershipChange } from "../people/memberships.ts";
import { SearchField } from "../people/PeoplePage.tsx";

/** Making a group, or renaming one: its name, which no other group has. */
export function GroupNameDialog({
  group,
  open,
  onOpenChange,
  onSaved,
}: {
  /** The group to rename; absent to make a new one. */
  group?: GroupDetail;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onSaved?: (group: GroupDetail) => void;
}) {
  const queryClient = useQueryClient();
  const toast = useToast();
  const [name, setName] = useState("");
  const [tried, setTried] = useState(false);
  const save = useMutation({
    mutationFn: () =>
      group
        ? call(groupRoutes.update, { params: { id: group.id }, body: { name: name.trim() } })
        : call(groupRoutes.create, { body: { name: name.trim() } }),
    onSuccess: async (saved) => {
      await invalidatePeople(queryClient);
      onOpenChange(false);
      toast({
        tone: "success",
        title: group ? t("Renamed") : t("Made “{name}”", { name: saved.name }),
      });
      onSaved?.(saved);
    },
  });
  const { reset } = save;
  useEffect(() => {
    if (!open) return;
    setName(group?.name ?? "");
    setTried(false);
    reset();
  }, [open, group, reset]);
  const server =
    isNoviError(save.error) && save.error.code === "invalid-request"
      ? serverFieldErrors(save.error.details, "body")
      : {};
  const taken =
    isNoviError(save.error) && save.error.code === "conflict" ? save.error.message : undefined;
  const nameError = tried && name.trim() === "" ? t("A name is needed.") : (server.name ?? taken);
  const submit = (event: FormEvent) => {
    event.preventDefault();
    setTried(true);
    if (name.trim() === "") return;
    if (group && name.trim() === group.name) {
      onOpenChange(false);
      return;
    }
    save.mutate();
  };
  return (
    <Dialog
      open={open}
      onOpenChange={(next) => (save.isPending ? undefined : onOpenChange(next))}
      title={group ? t("Rename “{name}”", { name: group.name }) : t("New group")}
    >
      <form className="app-dialog-form" onSubmit={submit} noValidate>
        <Field label={t("Name")} error={nameError}>
          <TextField
            value={name}
            onChange={(event) => setName(event.target.value)}
            autoComplete="off"
            maxLength={255}
            autoFocus
          />
        </Field>
        <DialogError error={save.isError && !nameError ? save.error : null} />
        <DialogFooter>
          <Button onClick={() => onOpenChange(false)} disabled={save.isPending}>
            {t("Cancel")}
          </Button>
          <Button type="submit" variant="primary" loading={save.isPending}>
            {group ? t("Rename") : t("Make group")}
          </Button>
        </DialogFooter>
      </form>
    </Dialog>
  );
}

/**
 * What a group gives its people, counted for the confirmation of its
 * removal: the collections and data sources it has access to.
 */
function useGroupAccess(groupId: string, enabled: boolean) {
  const content = useQuery({ ...apiQuery(permissionRoutes.content), enabled });
  const sources = useQuery({ ...apiQuery(datasourceRoutes.list), enabled });
  const data = useQueries({
    queries: (sources.data?.datasources ?? []).map((source) => ({
      ...apiQuery(permissionRoutes.data, { params: { id: source.id } }),
      enabled,
    })),
  });
  if (!content.data || !sources.data || data.some((each) => !each.data)) return null;
  const collections = new Set(
    content.data.grants
      .filter((grant) => grant.groupId === groupId && grant.level !== "none")
      .map((grant) => grant.collectionId),
  ).size;
  const datasources = data.filter((each) =>
    each.data?.grants.some((grant) => grant.groupId === groupId && grant.level !== "none"),
  ).length;
  return { collections, datasources };
}

/** What removing a group takes from its people, in a sentence. */
function removalWords(
  memberCount: number,
  access: { collections: number; datasources: number } | null,
): string {
  const collections = t("{count} collections", { count: access?.collections ?? 0 });
  const sources = t("{count} data sources", { count: access?.datasources ?? 0 });
  const what =
    access === null
      ? null
      : access.collections > 0 && access.datasources > 0
        ? t("{collections} and {sources}", { collections, sources })
        : access.collections > 0
          ? collections
          : access.datasources > 0
            ? sources
            : null;
  const lose =
    what === null
      ? memberCount === 0
        ? null
        : t("Its {count} people leave it.", { count: memberCount })
      : memberCount === 0
        ? t("Its access to {what} goes with it.", { what })
        : t("Its {count} people lose the access it gives to {what}.", {
            count: memberCount,
            what,
          });
  return [lose, t("This cannot be undone.")].filter(Boolean).join(" ");
}

/** Asks before removing a group, saying what its people lose. */
export function RemoveGroupDialog({
  group,
  open,
  onOpenChange,
  onRemoved,
}: {
  group: GroupDetail;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onRemoved?: () => void;
}) {
  const queryClient = useQueryClient();
  const toast = useToast();
  const access = useGroupAccess(group.id, open);
  // Counted from the members themselves, which say who is in it now.
  const members = useQuery({ ...groupMembersQuery(group.id), enabled: open });
  const people = members.data
    ? membersOf(members.data.members).filter((member) => member.user.active).length
    : group.memberCount;
  return (
    <ConfirmDialog
      open={open}
      onOpenChange={onOpenChange}
      title={t("Remove “{name}”?", { name: group.name })}
      description={removalWords(people, access)}
      confirmLabel={t("Remove group")}
      tone="danger"
      onConfirm={async () => {
        await call(groupRoutes.delete, { params: { id: group.id } });
        toast({ tone: "success", title: t("Removed “{name}”", { name: group.name }) });
        onRemoved?.();
        await invalidatePeople(queryClient);
        await queryClient.invalidateQueries({ queryKey: ["api", "/api/v1/permissions"] });
      }}
    />
  );
}

/** Finds people by name or email and adds the ones chosen to a group. */
export function AddPeopleDialog({
  group,
  memberIds,
  open,
  onOpenChange,
}: {
  group: GroupDetail;
  /** Who is in the group already. */
  memberIds: ReadonlySet<string>;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const toast = useToast();
  const [search, setSearch] = useState("");
  const settled = useSettled(search);
  const list = usePeople(settled);
  const [chosen, setChosen] = useState<Map<string, UserDetail>>(new Map());
  const add = useMembershipChange();
  const { reset } = add;
  useEffect(() => {
    if (!open) return;
    setSearch("");
    setChosen(new Map());
    reset();
  }, [open, reset]);
  const toggle = (person: UserDetail, checked: boolean) =>
    setChosen((current) => {
      const next = new Map(current);
      if (checked) next.set(person.id, person);
      else next.delete(person.id);
      return next;
    });
  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (chosen.size === 0) return;
    add.mutate(
      { groupId: group.id, add: [...chosen.keys()] },
      {
        onSuccess: () => {
          onOpenChange(false);
          toast({
            tone: "success",
            title: t("Added {count} people to {group}", { count: chosen.size, group: group.name }),
          });
        },
      },
    );
  };
  const people = list.people.filter((person) => person.active);
  return (
    <Dialog
      open={open}
      onOpenChange={(next) => (add.isPending ? undefined : onOpenChange(next))}
      title={t("Add people to {group}", { group: group.name })}
      size="medium"
    >
      <form className="app-dialog-form" onSubmit={submit} noValidate>
        <SearchField value={search} onChange={setSearch} label={t("Search people")} />
        <ul className="groups-picker" aria-label={t("People")}>
          {people.map((person) => {
            const already = memberIds.has(person.id);
            return (
              <li key={person.id}>
                <Checkbox
                  checked={already || chosen.has(person.id)}
                  disabled={already}
                  onCheckedChange={(checked) => toggle(person, checked)}
                  description={already ? t("Already in it") : person.email}
                >
                  {person.name}
                </Checkbox>
              </li>
            );
          })}
          {!list.isPending && people.length === 0 ? (
            <li className="groups-picker__none">
              {settled.trim()
                ? t("No one matches “{search}”.", { search: settled.trim() })
                : t("No one to add.")}
            </li>
          ) : null}
        </ul>
        <LoadMore hasMore={list.hasMore} onMore={list.loadMore} loading={list.loadingMore} />
        <DialogError error={add.error ?? list.error} />
        <DialogFooter>
          <Button onClick={() => onOpenChange(false)} disabled={add.isPending}>
            {t("Cancel")}
          </Button>
          <Button
            type="submit"
            variant="primary"
            loading={add.isPending}
            disabled={chosen.size === 0}
          >
            {chosen.size === 0 ? t("Add people") : t("Add {count} people", { count: chosen.size })}
          </Button>
        </DialogFooter>
      </form>
    </Dialog>
  );
}
