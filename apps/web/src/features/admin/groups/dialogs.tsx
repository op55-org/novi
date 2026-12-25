import {
  datasourceRoutes,
  type GroupDetail,
  groupRoutes,
  isNoviError,
  permissionRoutes,
  type UserDetail,
} from "@novi/core";
import { useQueries, useQuery, useQueryClient } from "@tanstack/react-query";
import { type FormEvent, useEffect, useRef, useState } from "react";
import { apiQuery, call } from "../../../api/index.ts";
import { isAbort, useLeaveSignal, useOneAtATime, useSaveMutation } from "../../../app/saving.tsx";
import { t } from "../../../i18n/index.ts";
import {
  Button,
  Checkbox,
  ConfirmDialog,
  Dialog,
  DialogError,
  DialogFooter,
  Field,
  listEnd,
  serverFieldErrors,
  TextArea,
  TextField,
  useToast,
} from "../../../ui/index.ts";
import { invalidatePeople, usePeople } from "../people/data.ts";
import { changeMembers } from "../people/memberships.ts";
import { SearchField } from "../people/PeoplePage.tsx";

/** What a group's dialog holds: its name, and what it is for. */
interface GroupText {
  name: string;
  description: string;
}

const textOf = (group: GroupDetail | undefined): GroupText => ({
  name: group?.name ?? "",
  description: group?.description ?? "",
});

/** What the person changed of a group, as a change sends it. */
function changesOf(text: GroupText, from: GroupDetail | undefined) {
  const name = text.name.trim();
  const description = text.description.trim();
  const before = textOf(from);
  return {
    ...(name !== before.name ? { name } : {}),
    ...(description !== before.description.trim() ? { description: description || null } : {}),
  };
}

/**
 * Making a group, or renaming one: its name, which no other group has, and
 * its description. A rename keeps the read of the group it was opened on
 * while either is changed, sends only what was changed, and names that
 * read's revision, so a change someone made meanwhile is refused rather
 * than written over; without a change it follows newer reads.
 */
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
  const leaving = useLeaveSignal();
  const once = useOneAtATime<"save">();
  const [text, setText] = useState<GroupText>(textOf(undefined));
  const { name } = text;
  const [tried, setTried] = useState(false);
  // The read of the group the rename started from.
  const [from, setFrom] = useState(group);
  // Whether the save asked for last changes the name, which another group may have.
  const [naming, setNaming] = useState(false);
  const save = useSaveMutation({
    target: group?.id ?? null,
    mutationFn: ({ sent, of }: { sent: GroupText; of: GroupDetail | undefined }) =>
      of
        ? call(
            groupRoutes.update,
            { params: { id: of.id }, body: { revision: of.revision, ...changesOf(sent, of) } },
            { signal: leaving() },
          )
        : call(
            groupRoutes.create,
            { body: { name: sent.name.trim(), description: sent.description.trim() || null } },
            { signal: leaving() },
          ),
    onSuccess: async (saved, { of }) => {
      await invalidatePeople(queryClient);
      onOpenChange(false);
      toast({
        tone: "success",
        title: !of
          ? t("Made “{name}”", { name: saved.name })
          : saved.name === of.name
            ? t("Saved")
            : t("Renamed"),
      });
      onSaved?.(saved);
    },
    // A refusal may be someone else's change: the page reads the group again.
    onError: () => void invalidatePeople(queryClient),
  });
  const { reset } = save;
  const opened = useRef(false);
  useEffect(() => {
    if (!open) {
      opened.current = false;
      return;
    }
    if (opened.current) return;
    opened.current = true;
    setFrom(group);
    setText(textOf(group));
    setTried(false);
    reset();
  }, [open, group, reset]);
  // Unchanged, it follows a newer read of the group; changed, it keeps the one it started from.
  if (
    open &&
    group !== undefined &&
    from !== undefined &&
    group !== from &&
    group.id === from.id &&
    !save.isPending &&
    Object.keys(changesOf(text, from)).length === 0
  ) {
    setFrom(group);
    setText(textOf(group));
  }
  const server =
    isNoviError(save.error) && save.error.code === "invalid-request"
      ? serverFieldErrors(save.error.details, "body")
      : {};
  // A name was refused beside the name; a change of the description alone was only out of date.
  const taken =
    isNoviError(save.error) && save.error.code === "conflict" && naming
      ? save.error.message
      : undefined;
  const nameError = tried && name.trim() === "" ? t("A name is needed.") : (server.name ?? taken);
  const submit = (event: FormEvent) => {
    event.preventDefault();
    setTried(true);
    if (name.trim() === "") return;
    if (from && Object.keys(changesOf(text, from)).length === 0) {
      onOpenChange(false);
      return;
    }
    setNaming("name" in changesOf(text, from));
    void once.run("save", () => save.mutateAsync({ sent: text, of: from })).catch(() => undefined);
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
            onChange={(event) => setText({ ...text, name: event.target.value })}
            autoComplete="off"
            maxLength={255}
            autoFocus
          />
        </Field>
        <Field label={t("Description")} error={server.description} optional>
          <TextArea
            value={text.description}
            onChange={(event) => setText({ ...text, description: event.target.value })}
            rows={2}
          />
        </Field>
        <DialogError
          error={save.isError && !nameError && !server.description ? save.error : null}
        />
        <DialogFooter>
          <Button onClick={() => onOpenChange(false)} disabled={save.isPending}>
            {t("Cancel")}
          </Button>
          <Button type="submit" variant="primary" loading={save.isPending}>
            {group ? t("Save") : t("Make group")}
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
  const leaving = useLeaveSignal();
  const once = useOneAtATime<"remove">();
  const access = useGroupAccess(group.id, open);
  return (
    <ConfirmDialog
      open={open}
      onOpenChange={onOpenChange}
      title={t("Remove “{name}”?", { name: group.name })}
      description={removalWords(group.memberCount, access)}
      confirmLabel={t("Remove group")}
      tone="danger"
      onConfirm={() =>
        once.run("remove", async () => {
          await call(groupRoutes.delete, { params: { id: group.id } }, { signal: leaving() });
          toast({ tone: "success", title: t("Removed “{name}”", { name: group.name }) });
          onRemoved?.();
          await invalidatePeople(queryClient);
          await queryClient.invalidateQueries({ queryKey: ["api", "/api/v1/permissions"] });
        })
      }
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
  const queryClient = useQueryClient();
  const toast = useToast();
  const leaving = useLeaveSignal();
  const once = useOneAtATime<"add">();
  const adding = once.isPending("add");
  const [search, setSearch] = useState("");
  const list = usePeople(search);
  const [chosen, setChosen] = useState<Map<string, UserDetail>>(new Map());
  const [error, setError] = useState<unknown>(null);
  useEffect(() => {
    if (!open) return;
    setSearch("");
    setChosen(new Map());
    setError(null);
  }, [open]);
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
    // What the toast counts is what was sent, whatever is ticked by the time it answers.
    const sent = [...chosen.keys()];
    void once.run("add", async () => {
      setError(null);
      try {
        await changeMembers(queryClient, { groupId: group.id, add: sent }, leaving());
        onOpenChange(false);
        toast({
          tone: "success",
          title: t("Added {count} people to {group}", { count: sent.length, group: group.name }),
        });
      } catch (caught) {
        if (!isAbort(caught)) setError(caught);
      }
    });
  };
  const people = list.items.filter((person) => person.active);
  return (
    <Dialog
      open={open}
      onOpenChange={(next) => (adding ? undefined : onOpenChange(next))}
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
          {!list.isPending && !list.boundary && !list.firstError && people.length === 0 ? (
            <li className="groups-picker__none">
              {search.trim()
                ? t("No one matches “{search}”.", { search: search.trim() })
                : t("No one to add.")}
            </li>
          ) : null}
          {list.isPending || list.firstError || list.boundary ? (
            <li>{listEnd({ list, failure: t("Novi could not load the people") })}</li>
          ) : null}
        </ul>
        <DialogError error={error} />
        <DialogFooter>
          <Button onClick={() => onOpenChange(false)} disabled={adding}>
            {t("Cancel")}
          </Button>
          <Button type="submit" variant="primary" loading={adding} disabled={chosen.size === 0}>
            {chosen.size === 0 ? t("Add people") : t("Add {count} people", { count: chosen.size })}
          </Button>
        </DialogFooter>
      </form>
    </Dialog>
  );
}
