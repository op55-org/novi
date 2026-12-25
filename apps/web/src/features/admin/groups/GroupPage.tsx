import "../people/people.css";
import "./groups.css";
import type { GroupDetail, groupRoutes, RouteResponse } from "@novi/core";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useNavigate, useParams } from "@tanstack/react-router";
import { Ellipsis, UserPlus, X } from "lucide-react";
import { useMemo, useState } from "react";
import { allUnread, type KeptRead, keptRead } from "../../../api/index.ts";
import { isAbort, useLeaveSignal, useOneAtATime } from "../../../app/saving.tsx";
import { formatRelative } from "../../../i18n/format.ts";
import { t } from "../../../i18n/index.ts";
import {
  Button,
  ButtonLink,
  EmptyState,
  ErrorState,
  IconButton,
  Link,
  Loading,
  LoadMore,
  Menu,
  matches,
  PageHeader,
  Skeleton,
  Table,
  type TableColumn,
  useShownPart,
  useToast,
} from "../../../ui/index.ts";
import { AdminScreen } from "../people/AdminScreen.tsx";
import { groupsQuery, isForbidden } from "../people/data.ts";
import {
  changeMembers,
  groupMembersQuery,
  type Member,
  membershipSource,
  membersOf,
} from "../people/memberships.ts";
import { ListSkeleton, SearchField } from "../people/PeoplePage.tsx";
import { AddPeopleDialog, GroupNameDialog, RemoveGroupDialog } from "./dialogs.tsx";

/** One group: its members, adding and removing them, renaming the group, and removing it. */
export function GroupPage() {
  const { id = "" }: { id?: string } = useParams({ strict: false });
  const groups = useQuery(groupsQuery());
  const kept = keptRead(groups);
  const group = groups.data?.groups.find((candidate) => candidate.id === id);
  const members = useQuery({
    ...groupMembersQuery(id),
    enabled: group?.canManageMembers ?? false,
  });
  const keptMembers = keptRead(members);
  const title = group?.name ?? t("Group");
  const crumbs = [
    <Link key="groups" to="/admin/groups" quiet>
      {t("Groups")}
    </Link>,
    title,
  ];
  return (
    <AdminScreen
      area="groups"
      title={title}
      crumbs={crumbs}
      unread={allUnread(kept.unread, keptMembers.unread)}
    >
      {kept.state === "pending" ? (
        <Loading label={t("Loading the group")}>
          <Skeleton width={240} height={28} />
        </Loading>
      ) : kept.state === "lost" ? (
        isForbidden(kept.error) ? (
          <EmptyState title={t("You don't have access to groups")} headingLevel={1} />
        ) : (
          <ErrorState
            title={t("Novi could not load this group")}
            error={kept.error}
            onRetry={kept.retry}
            retrying={kept.retrying}
            headingLevel={1}
          />
        )
      ) : group === undefined ? (
        <EmptyState
          title={t("This group does not exist")}
          description={t("It may have been removed, or the link is mistyped.")}
          action={
            <ButtonLink to="/admin/groups" variant="primary">
              {t("See all groups")}
            </ButtonLink>
          }
          headingLevel={1}
        />
      ) : (
        <GroupView key={group.id} group={group} members={keptMembers} />
      )}
    </AdminScreen>
  );
}

function GroupView({
  group,
  members,
}: {
  group: GroupDetail;
  /** Its members as read; read only where the person may change them. */
  members: KeptRead<RouteResponse<typeof groupRoutes.members>>;
}) {
  const navigate = useNavigate();
  const held = members.state === "shown" ? members.data.members : undefined;
  const list = useMemo(() => membersOf(held ?? []), [held]);
  const [dialog, setDialog] = useState<"add" | "rename" | "remove" | null>(null);
  const setOpen = (which: "add" | "rename" | "remove") => (open: boolean) =>
    setDialog(open ? which : null);
  const entries = [
    ...(group.canEdit ? [{ label: t("Rename"), onSelect: () => setDialog("rename") }] : []),
    {
      label: t("Permissions"),
      onSelect: () => void navigate({ to: "/admin/permissions", search: {} }),
    },
    ...(group.canDelete
      ? [
          { kind: "separator" as const },
          { label: t("Remove group"), danger: true, onSelect: () => setDialog("remove") },
        ]
      : []),
  ];
  return (
    <>
      <PageHeader
        title={group.name}
        description={
          group.kind === "custom" ? (
            <span className="app-facts">
              {group.description ? <span>{group.description}</span> : null}
              <span>{t("{count} people", { count: group.memberCount })}</span>
            </span>
          ) : (
            t("Built in · {people}", { people: t("{count} people", { count: group.memberCount }) })
          )
        }
        actions={
          <>
            {group.canManageMembers ? (
              <Button variant="primary" icon={<UserPlus />} onClick={() => setDialog("add")}>
                {t("Add people")}
              </Button>
            ) : null}
            <Menu
              align="end"
              trigger={<IconButton variant="quiet" label={t("More")} icon={<Ellipsis />} />}
              entries={entries}
            />
          </>
        }
      />
      {!group.canManageMembers ? (
        <EmptyState
          title={t("Every active person is in {group}", { group: group.name })}
          action={
            <ButtonLink to="/admin/people" variant="secondary">
              {t("See everyone")}
            </ButtonLink>
          }
          size="compact"
        />
      ) : members.state === "pending" ? (
        <ListSkeleton label={t("Loading members")} />
      ) : members.state === "lost" ? (
        <ErrorState
          title={t("Novi could not load the members")}
          error={members.error}
          onRetry={members.retry}
          retrying={members.retrying}
        />
      ) : list.length === 0 ? (
        <EmptyState title={t("No one is in {group} yet", { group: group.name })} size="compact" />
      ) : (
        <MemberList group={group} members={list} />
      )}
      <AddPeopleDialog
        group={group}
        memberIds={new Set(list.map((member) => member.user.id))}
        open={dialog === "add"}
        onOpenChange={setOpen("add")}
      />
      <GroupNameDialog group={group} open={dialog === "rename"} onOpenChange={setOpen("rename")} />
      {group.canDelete ? (
        <RemoveGroupDialog
          group={group}
          open={dialog === "remove"}
          onOpenChange={setOpen("remove")}
          onRemoved={() => void navigate({ to: "/admin/groups" })}
        />
      ) : null}
    </>
  );
}

/** A group's members, searchable, with removing those an administrator added. */
function MemberList({ group, members }: { group: GroupDetail; members: readonly Member[] }) {
  const toast = useToast();
  const [search, setSearch] = useState("");
  const found = useMemo(
    () =>
      search.trim() === ""
        ? members
        : members.filter((member) => matches(`${member.user.name} ${member.user.email}`, search)),
    [members, search],
  );
  const part = useShownPart(found);
  const queryClient = useQueryClient();
  const leaving = useLeaveSignal();
  // One removal at a time for each member; each says how it went, with its own Retry.
  const removals = useOneAtATime();
  const remove = (member: Member): Promise<void> =>
    removals
      .run(member.user.id, async () => {
        const signal = leaving();
        try {
          await changeMembers(queryClient, { groupId: group.id, remove: [member.user.id] }, signal);
          toast({
            tone: "success",
            title: t("Removed {name} from {group}", { name: member.user.name, group: group.name }),
          });
        } catch (error) {
          if (isAbort(error)) return;
          toast({
            tone: "error",
            title: t("Novi could not remove {name}", { name: member.user.name }),
            ...(error instanceof Error ? { description: error.message } : {}),
            action: { label: t("Retry"), onAction: () => void remove(member), until: signal },
          });
        }
      })
      .then(() => undefined);
  const columns: TableColumn<Member>[] = [
    {
      key: "name",
      header: t("Name"),
      rowHeader: true,
      cell: (member) => (
        <>
          <Link
            to="/admin/people/$id"
            params={{ id: member.user.id }}
            className="app-item-link"
            quiet
          >
            <span>{member.user.name}</span>
          </Link>
          <span className="app-item-description app-item-description--flush">
            {member.user.emailVerified
              ? member.user.email
              : t("{email}, not verified", { email: member.user.email })}
          </span>
        </>
      ),
    },
    {
      key: "added",
      header: t("Added"),
      hideOnPhone: true,
      cell: (member) => (
        <span className="app-item-meta">
          {membershipSource(member) ??
            (member.addedBy
              ? t("By {name}, {when}", {
                  name: member.addedBy.name,
                  when: formatRelative(member.addedAt),
                })
              : formatRelative(member.addedAt))}
        </span>
      ),
    },
    {
      key: "remove",
      header: t("Remove"),
      hideHeader: true,
      align: "end",
      width: "1%",
      cell: (member) =>
        member.canRemove ? (
          <IconButton
            size="compact"
            label={t("Remove {name} from {group}", {
              name: member.user.name,
              group: group.name,
            })}
            icon={<X />}
            loading={removals.isPending(member.user.id)}
            onClick={() => void remove(member)}
          />
        ) : null,
    },
  ];
  return (
    <div className="people-page">
      {members.length > 8 ? (
        <SearchField
          value={search}
          onChange={setSearch}
          label={t("Search members")}
          count={search.trim() === "" ? undefined : t("{count} matches", { count: found.length })}
        />
      ) : null}
      {found.length === 0 ? (
        <EmptyState
          title={t("No member matches “{search}”", { search: search.trim() })}
          action={<Button onClick={() => setSearch("")}>{t("Clear the search")}</Button>}
          size="compact"
        />
      ) : (
        <>
          <Table
            caption={t("Members of {group}", { group: group.name })}
            columns={columns}
            rows={part.shown}
            rowKey={(member) => member.user.id}
            rowLabel={(member) => member.user.name}
            density="comfortable"
          />
          <LoadMore hasMore={part.hasMore} onMore={part.more} />
        </>
      )}
    </div>
  );
}
