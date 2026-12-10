import {
  datasourceRoutes,
  type EffectiveAccess,
  type EffectiveTableAccess,
  permissionRoutes,
  type UserDetail,
} from "@novi/core";
import { useQuery } from "@tanstack/react-query";
import { useNavigate, useSearch } from "@tanstack/react-router";
import { useMemo, useState } from "react";
import { apiQuery } from "../../../api/index.ts";
import { t } from "../../../i18n/index.ts";
import { tRich } from "../../../i18n/rich.tsx";
import {
  Button,
  ButtonLink,
  EmptyState,
  ErrorState,
  Link,
  LoadMore,
  matches,
  Notice,
  Select,
  Table,
  type TableColumn,
  useShownPart,
} from "../../../ui/index.ts";
import { isForbidden, isNotFound, personQuery, usePeople, useSettled } from "../people/data.ts";
import { ListSkeleton, SearchField } from "../people/PeoplePage.tsx";
import { PermissionsScreen } from "./PermissionsScreen.tsx";
import { dataLevelWords, joinNames } from "./words.ts";

/**
 * What one person may do with each table of a data source, and which of
 * their groups make it so: the server's answer, read with the same rules it
 * decides with.
 */
export function AccessPage() {
  const search: { person?: string; source?: string } = useSearch({ strict: false });
  const navigate = useNavigate();
  const sources = useQuery(apiQuery(datasourceRoutes.list));
  const list = sources.data?.datasources ?? [];
  const source = list.find((each) => each.id === search.source) ?? list[0];
  const go = (next: { person?: string | undefined; source?: string | undefined }) =>
    void navigate({
      to: "/admin/permissions/access",
      search: { person: search.person, source: source?.id, ...next },
      replace: true,
    });
  return (
    <PermissionsScreen view="access">
      {sources.isPending ? (
        <ListSkeleton label={t("Loading data sources")} />
      ) : sources.data === undefined ? (
        isForbidden(sources.error) ? (
          <EmptyState title={t("You don't have access to permissions")} />
        ) : (
          <ErrorState
            title={t("Novi could not load the data sources")}
            error={sources.error}
            onRetry={() => void sources.refetch()}
            retrying={sources.isRefetching}
          />
        )
      ) : source === undefined ? (
        <EmptyState
          title={t("No data sources yet")}
          action={
            <ButtonLink to="/admin/datasources/new" search={{}} variant="primary">
              {t("Add a data source")}
            </ButtonLink>
          }
        />
      ) : search.person === undefined ? (
        <PersonChooser onChoose={(person) => go({ person: person.id })} />
      ) : (
        <>
          <div className="perm-toolbar">
            <ChosenPerson id={search.person} onChange={() => go({ person: undefined })} />
            {list.length > 1 ? (
              <Select
                aria-label={t("Data source")}
                className="perm-toolbar__source"
                value={source.id}
                onValueChange={(id) => go({ source: id })}
                options={list.map((each) => ({ value: each.id, label: each.name }))}
              />
            ) : null}
          </div>
          <Explanation
            key={`${search.person}:${source.id}`}
            userId={search.person}
            source={source}
          />
        </>
      )}
    </PermissionsScreen>
  );
}

/** Finds a person by name or email. */
export function PersonChooser({ onChoose }: { onChoose: (person: UserDetail) => void }) {
  const [search, setSearch] = useState("");
  const settled = useSettled(search);
  const people = usePeople(settled);
  return (
    <div className="perm-chooser">
      <SearchField value={search} onChange={setSearch} label={t("Search people")} />
      {people.isPending ? (
        <ListSkeleton label={t("Loading people")} />
      ) : people.error ? (
        <ErrorState
          title={t("Novi could not load the people")}
          error={people.error}
          onRetry={people.refetch}
          retrying={people.refetching}
        />
      ) : people.people.length === 0 ? (
        <EmptyState
          title={t("No one matches “{search}”", { search: settled.trim() })}
          size="compact"
        />
      ) : (
        <>
          <ul className="perm-people" aria-label={t("People")}>
            {people.people.map((person) => (
              <li key={person.id}>
                <button type="button" className="perm-person" onClick={() => onChoose(person)}>
                  <span className="perm-person__name">{person.name}</span>
                  <span className="perm-person__email">{person.email}</span>
                </button>
              </li>
            ))}
          </ul>
          <LoadMore
            hasMore={people.hasMore}
            onMore={people.loadMore}
            loading={people.loadingMore}
          />
        </>
      )}
    </div>
  );
}

/** The person chosen, with a way to choose another. */
function ChosenPerson({ id, onChange }: { id: string; onChange: () => void }) {
  const person = useQuery(personQuery(id));
  return (
    <p className="perm-chosen">
      {person.data ? (
        <Link to="/admin/people/$id" params={{ id }} quiet className="perm-chosen__name">
          {person.data.name}
        </Link>
      ) : (
        <span className="perm-chosen__name">
          {isNotFound(person.error) ? t("Someone removed") : "…"}
        </span>
      )}
      <Button size="compact" variant="quiet" onClick={onChange}>
        {t("Choose someone else")}
      </Button>
    </p>
  );
}

function Explanation({ userId, source }: { userId: string; source: { id: string; name: string } }) {
  const access = useQuery(
    apiQuery(permissionRoutes.explain, { params: { id: source.id, userId } }),
  );
  if (access.isPending) return <ListSkeleton label={t("Loading what they may do")} />;
  if (access.data === undefined) {
    return isNotFound(access.error) ? (
      <EmptyState title={t("This person or data source does not exist")} size="compact" />
    ) : (
      <ErrorState
        title={t("Novi could not work out what they may do")}
        error={access.error}
        onRetry={() => void access.refetch()}
        retrying={access.isRefetching}
      />
    );
  }
  return <AccessView access={access.data} source={source} />;
}

/**
 * The person's access to the whole source, then to each table, with the
 * groups behind its level and its rows. A deactivated person is said to be
 * first: what follows is what their groups give, out of their reach.
 */
/**
 * What a person's access to a whole data source comes to. The tables below
 * say what they may do with each table; the whole source is what questions
 * written in SQL need, so that is what the sentence says.
 */
function sqlWords(access: EffectiveAccess["source"], place: string): string {
  if (access.level === "query" && access.native) return t("Can write SQL on {place}.", { place });
  return access.level === "none"
    ? t("Cannot see questions written in SQL on {place}.", { place })
    : t("Can see questions written in SQL on {place}.", { place });
}

function AccessView({ access, source }: { access: EffectiveAccess; source: { name: string } }) {
  const [search, setSearch] = useState("");
  const found = useMemo(
    () =>
      search.trim() === ""
        ? access.tables
        : access.tables.filter((table) =>
            matches(`${table.displayName} ${table.name} ${table.schema ?? ""}`, search),
          ),
    [access.tables, search],
  );
  const part = useShownPart(found);
  const name = <strong>{access.user.name}</strong>;
  const deactivated = access.user.active ? null : (
    <Notice role="note">
      {t("{person} is deactivated. This is what their groups give, once reactivated.", {
        person: access.user.name,
      })}
    </Notice>
  );
  if (access.user.isAdmin) {
    return (
      <div className="perm-access">
        {deactivated}
        <p className="perm-sentence perm-summary">
          {tRich("{person} is an administrator and can do everything.", { person: name })}
        </p>
      </div>
    );
  }
  const groups = access.groups.map((group) => group.name);
  /** The groups behind a part, as a line under it. */
  const behind = (words: string) => (
    <span className="app-item-description app-item-description--flush">{words}</span>
  );
  const names = (list: EffectiveTableAccess["levelBy"]) =>
    joinNames(list.map((group) => group.name));
  const columns: TableColumn<EffectiveTableAccess>[] = [
    {
      key: "table",
      header: t("Table"),
      rowHeader: true,
      cell: (table) => (
        <>
          <span>{table.displayName}</span>
          {table.schema ? behind(table.schema) : null}
        </>
      ),
    },
    {
      key: "level",
      header: t("Access"),
      cell: (table) => (
        <>
          <span data-level={table.level}>{dataLevelWords(table.level)}</span>
          {table.levelBy.length > 0
            ? behind(t("through {groups}", { groups: names(table.levelBy) }))
            : null}
        </>
      ),
    },
    {
      key: "rows",
      header: t("Rows"),
      cell: (table) =>
        table.rows === "none" ? (
          "—"
        ) : table.rows === "all" ? (
          <>
            <span>{t("All")}</span>
            {behind(t("through {groups}", { groups: names(table.rowsBy) }))}
          </>
        ) : table.problem !== null ? (
          // Their groups' policy cannot be applied with their attributes: the server refuses.
          <>
            <span>{t("Refused")}</span>
            {behind(table.problem)}
          </>
        ) : (
          <>
            <span>{t("Limited")}</span>
            {behind(t("by {groups}", { groups: names(table.rowsBy) }))}
          </>
        ),
    },
  ];
  return (
    <div className="perm-access">
      {deactivated}
      <div className="perm-summary">
        <p className="perm-sentence">{sqlWords(access.source, source.name)}</p>
        <p className="perm-summary__groups">{t("In {groups}", { groups: joinNames(groups) })}</p>
      </div>
      {access.tables.length > 8 ? (
        <SearchField value={search} onChange={setSearch} label={t("Search tables")} />
      ) : null}
      {access.tables.length === 0 ? (
        <EmptyState
          title={t("{source} has no tables yet", { source: source.name })}
          size="compact"
        />
      ) : found.length === 0 ? (
        <EmptyState
          title={t("No table matches “{search}”", { search: search.trim() })}
          size="compact"
        />
      ) : (
        <>
          <Table
            caption={t("What {person} may do with each table", { person: access.user.name })}
            columns={columns}
            rows={part.shown}
            rowKey={(table) => table.tableId}
            rowLabel={(table) => table.displayName}
            density="comfortable"
          />
          <LoadMore hasMore={part.hasMore} onMore={part.more} />
        </>
      )}
    </div>
  );
}
