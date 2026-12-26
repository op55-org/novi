import "../people/people.css";
import "./groups.css";
import type { GroupDetail } from "@novi/core";
import { useQuery } from "@tanstack/react-query";
import { Pencil, Plus, Trash2 } from "lucide-react";
import { useMemo, useState } from "react";
import { isForbidden, keptRead } from "../../../api/index.ts";
import { locale, t } from "../../../i18n/index.ts";
import {
  Badge,
  Button,
  EmptyState,
  ErrorState,
  Link,
  LoadMore,
  type MenuEntry,
  matches,
  NoAccess,
  PageHeader,
  Table,
  type TableColumn,
  useShownPart,
} from "../../../ui/index.ts";
import { AdminScreen } from "../people/AdminScreen.tsx";
import { groupsQuery } from "../people/data.ts";
import { ListSkeleton, SearchField } from "../people/PeoplePage.tsx";
import { GroupNameDialog, RemoveGroupDialog } from "./dialogs.tsx";

/** Every group with how many people it has; making, renaming, and removing groups. */
export function GroupsPage() {
  const groups = useQuery(groupsQuery());
  const [search, setSearch] = useState("");
  const [making, setMaking] = useState(false);
  const kept = keptRead(groups);
  const forbidden = isForbidden(groups.error);
  const found = useMemo(
    () =>
      search.trim() === ""
        ? (groups.data?.groups ?? [])
        : (groups.data?.groups ?? []).filter((group) => matches(group.name, search)),
    [groups.data, search],
  );
  return (
    <AdminScreen area="groups" title={t("Groups")} crumbs={[t("Groups")]} unread={kept.unread}>
      <PageHeader
        title={t("Groups")}
        actions={
          forbidden ? undefined : (
            <Button variant="primary" icon={<Plus />} onClick={() => setMaking(true)}>
              {t("New group")}
            </Button>
          )
        }
      />
      {forbidden ? (
        <NoAccess what={t("groups")} />
      ) : (
        <div className="people-page">
          {groups.data && groups.data.groups.length > 8 ? (
            <SearchField
              value={search}
              onChange={setSearch}
              label={t("Search groups")}
              count={
                search.trim() === ""
                  ? t("{count} groups", { count: groups.data.groups.length })
                  : t("{count} matches", { count: found.length })
              }
            />
          ) : null}
          {kept.state === "pending" ? (
            <ListSkeleton label={t("Loading groups")} />
          ) : kept.state === "lost" ? (
            <ErrorState
              title={t("Novi could not load the groups")}
              error={kept.error}
              onRetry={kept.retry}
              retrying={kept.retrying}
            />
          ) : found.length === 0 ? (
            <EmptyState
              title={t("No group matches “{search}”", { search: search.trim() })}
              action={<Button onClick={() => setSearch("")}>{t("Clear the search")}</Button>}
              size="compact"
            />
          ) : (
            <GroupTable groups={found} />
          )}
        </div>
      )}
      <GroupNameDialog open={making} onOpenChange={setMaking} />
    </AdminScreen>
  );
}

function GroupTable({ groups }: { groups: readonly GroupDetail[] }) {
  const part = useShownPart(groups);
  const [renaming, setRenaming] = useState<GroupDetail | null>(null);
  const [removing, setRemoving] = useState<GroupDetail | null>(null);
  const [renameOpen, setRenameOpen] = useState(false);
  const [removeOpen, setRemoveOpen] = useState(false);
  const columns: TableColumn<GroupDetail>[] = [
    {
      key: "name",
      header: t("Name"),
      rowHeader: true,
      cell: (group) => (
        <>
          <span className="groups-name">
            <Link to="/admin/groups/$id" params={{ id: group.id }} className="app-item-link" quiet>
              <span>{group.name}</span>
            </Link>
            {group.kind === "custom" ? null : <Badge>{t("Built in")}</Badge>}
          </span>
          {group.kind === "custom" && group.description ? (
            <span className="app-item-description app-item-description--flush">
              {group.description}
            </span>
          ) : null}
        </>
      ),
    },
    {
      key: "members",
      header: t("Members"),
      align: "end",
      cell: (group) => (
        <span className="app-item-meta">{group.memberCount.toLocaleString(locale())}</span>
      ),
    },
  ];
  const actions = (group: GroupDetail): MenuEntry[] => [
    ...(group.canEdit
      ? [
          {
            label: t("Rename"),
            icon: <Pencil />,
            onSelect: () => {
              setRenaming(group);
              setRenameOpen(true);
            },
          },
        ]
      : []),
    ...(group.canDelete
      ? [
          {
            label: t("Remove group"),
            icon: <Trash2 />,
            danger: true,
            onSelect: () => {
              setRemoving(group);
              setRemoveOpen(true);
            },
          },
        ]
      : []),
  ];
  return (
    <>
      <Table
        caption={t("Groups")}
        columns={columns}
        rows={part.shown}
        rowKey={(group) => group.id}
        rowLabel={(group) => group.name}
        rowActions={actions}
      />
      <LoadMore hasMore={part.hasMore} onMore={part.more} />
      {renaming ? (
        <GroupNameDialog group={renaming} open={renameOpen} onOpenChange={setRenameOpen} />
      ) : null}
      {removing ? (
        <RemoveGroupDialog group={removing} open={removeOpen} onOpenChange={setRemoveOpen} />
      ) : null}
    </>
  );
}
