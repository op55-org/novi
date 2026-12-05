import {
  ADMIN_GROUP_ID,
  type DataGrant,
  type DataLevel,
  type DataPermissions,
  type DataScope,
  type DatasourceSummary,
  datasourceRoutes,
  EVERYONE_GROUP_ID,
  type GroupSummary,
  groupsLiftingPolicy,
  metadataRoutes,
  permissionRoutes,
  type TableMetadata,
  toRelationInfo,
  userRoutes,
} from "@novi/core";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useNavigate, useSearch } from "@tanstack/react-router";
import { Plus, UserSearch, X } from "lucide-react";
import { useMemo, useState } from "react";
import { apiQuery, call } from "../../../api/index.ts";
import { t } from "../../../i18n/index.ts";
import { tRich } from "../../../i18n/rich.tsx";
import {
  Button,
  ButtonLink,
  Combobox,
  EmptyState,
  ErrorState,
  IconButton,
  LoadMore,
  matches,
  Notice,
  Popover,
  PopoverContent,
  PopoverTrigger,
  Select,
  useShownPart,
  useToast,
} from "../../../ui/index.ts";
import { isForbidden } from "../people/data.ts";
import { ListSkeleton, SearchField } from "../people/PeoplePage.tsx";
import { DraftBar } from "./DraftBar.tsx";
import {
  changesBetween,
  dataKey,
  type GrantChange,
  type GrantMap,
  grantMap,
  inheritedLevel,
  rebase,
  type SourceChoice,
  scopeKey,
  sourceChoiceOf,
  withoutScope,
  withRowPolicy,
  withScopeLevel,
  withSourceChoice,
} from "./draft.ts";
import { PermissionsScreen } from "./PermissionsScreen.tsx";
import { RowPolicy } from "./RowPolicy.tsx";
import {
  dataLevelWords,
  grantWords,
  joinNames,
  scopeChoices,
  sourceChoices,
  sourceChoiceWords,
} from "./words.ts";

/** What each group may see and build on a data source, and within it on schemas and tables. */
export function DataPermissionsPage() {
  const search: { source?: string } = useSearch({ strict: false });
  const sources = useQuery(apiQuery(datasourceRoutes.list));
  const list = sources.data?.datasources ?? [];
  const chosen = list.find((source) => source.id === search.source) ?? list[0];
  return (
    <PermissionsScreen view="data">
      {sources.isPending ? (
        <ListSkeleton label={t("Loading data sources")} />
      ) : sources.isError ? (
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
      ) : chosen === undefined ? (
        <EmptyState
          title={t("No data sources yet")}
          action={
            <ButtonLink to="/admin/datasources/new" search={{}} variant="primary">
              {t("Add a data source")}
            </ButtonLink>
          }
        />
      ) : (
        <SourcePermissions key={chosen.id} source={chosen} sources={list} />
      )}
    </PermissionsScreen>
  );
}

/** One source's grants and tables, loaded; then its editor. */
function SourcePermissions({
  source,
  sources,
}: {
  source: DatasourceSummary;
  sources: readonly DatasourceSummary[];
}) {
  const permissions = useQuery(apiQuery(permissionRoutes.data, { params: { id: source.id } }));
  const tables = useQuery(apiQuery(metadataRoutes.tables, { params: { id: source.id } }));
  if (permissions.isPending || tables.isPending) {
    return <ListSkeleton label={t("Loading permissions")} />;
  }
  if (permissions.isError || tables.isError) {
    return (
      <ErrorState
        title={t("Novi could not load the permissions on {source}", { source: source.name })}
        error={permissions.error ?? tables.error}
        onRetry={() => {
          void permissions.refetch();
          void tables.refetch();
        }}
        retrying={permissions.isRefetching || tables.isRefetching}
      />
    );
  }
  return (
    <DataGrantsEditor
      source={source}
      sources={sources}
      initial={permissions.data}
      tables={tables.data.tables}
    />
  );
}

/** The grants as read, and as held while they are changed. */
interface Held {
  revision: number;
  read: GrantMap<DataGrant>;
  held: GrantMap<DataGrant>;
}

function DataGrantsEditor({
  source,
  sources,
  initial,
  tables,
}: {
  source: DatasourceSummary;
  sources: readonly DatasourceSummary[];
  initial: DataPermissions;
  tables: readonly TableMetadata[];
}) {
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const toast = useToast();
  const [state, setState] = useState<Held>(() => {
    const read = grantMap(initial.grants, dataKey);
    return { revision: initial.revision, read, held: read };
  });
  const [announcement, setAnnouncement] = useState("");
  const [search, setSearch] = useState("");
  /** Exceptions added here, shown even while they give what the wider grant gives. */
  const [added, setAdded] = useState<ReadonlySet<string>>(new Set());

  const tableById = useMemo(() => new Map(tables.map((table) => [table.id, table])), [tables]);
  const schemas = useMemo(
    () => [...new Set(tables.flatMap((table) => (table.schema === null ? [] : [table.schema])))],
    [tables],
  );
  const people = useQuery(apiQuery(userRoutes.list));
  const attributes = useMemo(
    () =>
      [
        ...new Set((people.data?.users ?? []).flatMap((user) => Object.keys(user.attributes))),
      ].sort(),
    [people.data],
  );

  const groups = useMemo(
    () => initial.groups.filter((group) => group.id !== ADMIN_GROUP_ID),
    [initial.groups],
  );
  const groupName = (id: string) =>
    initial.groups.find((group) => group.id === id)?.name ?? t("A removed group");
  const schemaOf = (tableId: string) => tableById.get(tableId)?.schema ?? null;
  const placeName = (scope: DataScope) => {
    if (scope.kind === "source") return source.name;
    if (scope.kind === "schema") return t("the {schema} schema", { schema: scope.schema });
    const table = tableById.get(scope.tableId);
    if (!table) return t("a removed table");
    return schemas.length > 1 && table.schema
      ? `${table.displayName} (${table.schema})`
      : table.displayName;
  };

  const changes = changesBetween(state.read, state.held);
  // Listed by group, and within a group from the source down to its tables.
  const changeWords = [...changes]
    .sort((a, b) => {
      const one = a.after ?? a.before;
      const two = b.after ?? b.before;
      if (!one || !two) return 0;
      return (
        groupName(one.groupId).localeCompare(groupName(two.groupId)) ||
        scopeOrder(one.scope, schemaOf).localeCompare(scopeOrder(two.scope, schemaOf))
      );
    })
    .map((change) => describeChange(change, groupName, placeName));

  const update = (next: Map<string, DataGrant>, said: string) => {
    setState((current) => ({ ...current, held: next }));
    setAnnouncement(said);
  };

  const save = async () => {
    const saved = await call(permissionRoutes.replaceData, {
      params: { id: source.id },
      body: { revision: state.revision, grants: [...state.held.values()] },
    });
    queryClient.setQueryData(
      apiQuery(permissionRoutes.data, { params: { id: source.id } }).queryKey,
      saved,
    );
    const read = grantMap(saved.grants, dataKey);
    setState({ revision: saved.revision, read, held: read });
    setAdded(new Set());
    toast({ tone: "success", title: t("Saved") });
  };
  const latest = () =>
    queryClient.fetchQuery({
      ...apiQuery(permissionRoutes.data, { params: { id: source.id } }),
      staleTime: 0,
    });

  const found = useMemo(
    () => (search.trim() === "" ? groups : groups.filter((group) => matches(group.name, search))),
    [groups, search],
  );
  const part = useShownPart(found);

  return (
    <>
      <div className="perm-toolbar">
        {sources.length > 1 ? (
          <Select
            aria-label={t("Data source")}
            className="perm-toolbar__source"
            value={source.id}
            onValueChange={(id) =>
              void navigate({ to: "/admin/permissions", search: { source: id } })
            }
            options={sources.map((each) => ({ value: each.id, label: each.name }))}
          />
        ) : null}
        {groups.length > 8 ? (
          <SearchField value={search} onChange={setSearch} label={t("Search groups")} />
        ) : null}
      </div>
      <ul className="perm-list" aria-label={t("Groups on {source}", { source: source.name })}>
        {part.shown.map((group) => (
          <GroupGrants
            key={group.id}
            group={group}
            source={source}
            grants={state.held}
            tables={tables}
            schemas={schemas}
            schemaOf={schemaOf}
            placeName={placeName}
            groupName={groupName}
            attributes={attributes}
            added={added}
            onAdd={(key) => setAdded((current) => new Set(current).add(key))}
            onChange={update}
          />
        ))}
        {search.trim() === "" || matches(t("Administrators"), search) ? (
          <li className="perm-group">
            <p className="perm-sentence">
              {tRich("{group} can do everything", {
                group: <strong className="perm-group__name">{groupName(ADMIN_GROUP_ID)}</strong>,
              })}
            </p>
          </li>
        ) : null}
      </ul>
      <LoadMore hasMore={part.hasMore} onMore={part.more} />
      <p className="visually-hidden" aria-live="polite">
        {announcement}
      </p>
      <DraftBar
        changes={changeWords}
        subject={t("the permissions on {source}", { source: source.name })}
        onSave={save}
        onDiscard={() => {
          const before = state.held;
          setState((current) => ({ ...current, held: current.read }));
          setAdded(new Set());
          toast({
            title: t("Discarded"),
            action: {
              label: t("Undo"),
              onAction: () => setState((current) => ({ ...current, held: before })),
            },
          });
        }}
        onTakeTheirs={async () => {
          const theirs = await latest();
          const read = grantMap(theirs.grants, dataKey);
          setState({ revision: theirs.revision, read, held: read });
          setAdded(new Set());
        }}
        onKeepMine={async () => {
          const theirs = await latest();
          const read = grantMap(theirs.grants, dataKey);
          setState({ revision: theirs.revision, read, held: rebase(read, changes) });
        }}
      />
    </>
  );
}

/** A change as a sentence for the list before saving. */
function describeChange(
  change: GrantChange<DataGrant>,
  groupName: (id: string) => string,
  placeName: (scope: DataScope) => string,
): string {
  const grant = change.after ?? change.before;
  if (!grant) return "";
  const group = groupName(grant.groupId);
  const place = placeName(grant.scope);
  if (!change.after) {
    return grant.scope.kind === "source"
      ? t("{group} {level} on {place}.", {
          group,
          level: dataLevelWords("none"),
          place,
        })
      : t("{group} follows the wider grant on {place}.", { group, place });
  }
  const levelChanged =
    !change.before ||
    grantWords(change.before) !== grantWords(change.after) ||
    change.before.scope.kind !== change.after.scope.kind;
  const policyBefore = change.before?.rowPolicy !== undefined;
  const policyAfter = change.after.rowPolicy !== undefined;
  const parts: string[] = [];
  if (levelChanged) {
    parts.push(t("{group} {level} on {place}.", { group, level: grantWords(change.after), place }));
  }
  if (!policyBefore && policyAfter) {
    parts.push(t("{group} sees only some rows of {place}.", { group, place }));
  } else if (policyBefore && !policyAfter) {
    parts.push(t("{group} sees every row of {place}.", { group, place }));
  } else if (policyBefore && policyAfter && !levelChanged) {
    parts.push(t("{group} sees different rows of {place}.", { group, place }));
  }
  return parts.join(" ");
}

interface GroupGrantsProps {
  group: GroupSummary;
  source: DatasourceSummary;
  grants: GrantMap<DataGrant>;
  tables: readonly TableMetadata[];
  schemas: readonly string[];
  schemaOf: (tableId: string) => string | null;
  placeName: (scope: DataScope) => string;
  groupName: (id: string) => string;
  attributes: readonly string[];
  /** Keys of exceptions added on this screen. */
  added: ReadonlySet<string>;
  onAdd: (key: string) => void;
  onChange: (next: Map<string, DataGrant>, said: string) => void;
}

/**
 * A group's sentence on a source ("Analysts can build questions on
 * Sales"), and under it each schema and table where it differs, with the
 * rows a table's grant shows.
 */
function GroupGrants({
  group,
  source,
  grants,
  tables,
  schemas,
  schemaOf,
  placeName,
  groupName,
  attributes,
  added,
  onAdd,
  onChange,
}: GroupGrantsProps) {
  const navigate = useNavigate();
  const choice = sourceChoiceOf(
    grants.get(dataKey({ groupId: group.id, scope: { kind: "source" } })),
  );
  const exceptions = [...grants.values()]
    .filter(
      (grant) =>
        grant.groupId === group.id &&
        grant.scope.kind !== "source" &&
        (added.has(dataKey(grant)) ||
          grant.rowPolicy !== undefined ||
          grant.level !==
            inheritedLevel(
              grants,
              group.id,
              grant.scope as Exclude<DataScope, { kind: "source" }>,
              schemaOf,
            )),
    )
    .sort((a, b) => scopeOrder(a.scope, schemaOf).localeCompare(scopeOrder(b.scope, schemaOf)));

  const setChoice = (next: SourceChoice) =>
    onChange(
      withSourceChoice(grants, group.id, source.id, next),
      t("{group} {level} on {place}. Not saved yet.", {
        group: group.name,
        level: sourceChoiceWords(next),
        place: source.name,
      }),
    );

  return (
    <li className="perm-group">
      <div className="perm-group__head">
        <p className="perm-sentence">
          {tRich("{group} {level} on {place}", {
            group: <strong className="perm-group__name">{group.name}</strong>,
            level: (
              <Select
                size="compact"
                className="perm-level"
                aria-label={t("What {group} may do on {place}", {
                  group: group.name,
                  place: source.name,
                })}
                value={choice}
                onValueChange={(value) => setChoice(value as SourceChoice)}
                options={sourceChoices()}
              />
            ),
            place: source.name,
          })}
        </p>
        <span className="perm-group__actions">
          <AddException
            group={group}
            source={source}
            grants={grants}
            tables={tables}
            schemas={schemas}
            schemaOf={schemaOf}
            placeName={placeName}
            onAdd={(key, next, said) => {
              onAdd(key);
              onChange(next, said);
            }}
          />
          <IconButton
            size="compact"
            label={t("What can one of {group} do?", { group: group.name })}
            icon={<UserSearch />}
            onClick={() =>
              void navigate({ to: "/admin/permissions/access", search: { source: source.id } })
            }
          />
        </span>
      </div>
      {exceptions.length > 0 ? (
        <ul
          className="perm-exceptions"
          aria-label={t("Exceptions for {group}", { group: group.name })}
        >
          {exceptions.map((grant) => (
            <ExceptionRow
              key={dataKey(grant)}
              grant={grant}
              group={group}
              grants={grants}
              place={placeName(grant.scope)}
              table={
                grant.scope.kind === "table"
                  ? tables.find((each) => each.id === (grant.scope as { tableId: string }).tableId)
                  : undefined
              }
              groupName={groupName}
              attributes={attributes}
              onChange={onChange}
            />
          ))}
        </ul>
      ) : null}
    </li>
  );
}

/** Sorts schemas before their tables, and tables by schema. */
function scopeOrder(scope: DataScope, schemaOf: (tableId: string) => string | null): string {
  if (scope.kind === "source") return "";
  if (scope.kind === "schema") return `${scope.schema}\u0000`;
  return `${schemaOf(scope.tableId) ?? ""}\u0001${scope.tableId}`;
}

/** A schema's or table's grant under its group's sentence, with the rows a table's shows. */
function ExceptionRow({
  grant,
  group,
  grants,
  place,
  table,
  groupName,
  attributes,
  onChange,
}: {
  grant: DataGrant;
  group: GroupSummary;
  grants: GrantMap<DataGrant>;
  place: string;
  table: TableMetadata | undefined;
  groupName: (id: string) => string;
  attributes: readonly string[];
  onChange: (next: Map<string, DataGrant>, said: string) => void;
}) {
  const scope = grant.scope as Exclude<DataScope, { kind: "source" }>;
  const relation = useMemo(() => (table ? toRelationInfo(table) : undefined), [table]);
  const lifting =
    table && grant.rowPolicy !== undefined
      ? groupsLiftingPolicy([...grants.values()], grant, {
          tableId: table.id,
          schema: table.schema,
        })
      : [];
  return (
    <li className="perm-exception">
      <div className="perm-exception__head">
        <p className="perm-sentence">
          {tRich("{level} on {place}", {
            level: (
              <Select
                size="compact"
                className="perm-level"
                aria-label={t("What {group} may do on {place}", { group: group.name, place })}
                value={grant.level}
                onValueChange={(value) =>
                  onChange(
                    withScopeLevel(grants, group.id, grant.datasourceId, scope, value as DataLevel),
                    t("{group} {level} on {place}. Not saved yet.", {
                      group: group.name,
                      level: dataLevelWords(value as DataLevel),
                      place,
                    }),
                  )
                }
                options={scopeChoices()}
              />
            ),
            place: <span className="perm-place">{place}</span>,
          })}
        </p>
        <IconButton
          size="compact"
          label={t("Remove the exception for {group} on {place}", { group: group.name, place })}
          icon={<X />}
          onClick={() =>
            onChange(
              withoutScope(grants, group.id, scope),
              t("{group} follows the wider grant on {place}. Not saved yet.", {
                group: group.name,
                place,
              }),
            )
          }
        />
      </div>
      {table && relation && grant.level !== "none" ? (
        <RowPolicy
          label={t("{group} on {place}", { group: group.name, place })}
          policy={grant.rowPolicy}
          relation={relation}
          fields={table.fields}
          attributes={attributes}
          onChange={(policy) =>
            onChange(
              withRowPolicy(grants, group.id, table.id, policy),
              policy === undefined
                ? t("{group} sees every row of {place}. Not saved yet.", {
                    group: group.name,
                    place,
                  })
                : t("{group} sees only some rows of {place}. Not saved yet.", {
                    group: group.name,
                    place,
                  }),
            )
          }
        />
      ) : null}
      {lifting.length > 0 ? (
        <Notice className="perm-lifted" role="note">
          {liftedWords(lifting, groupName, place)}
        </Notice>
      ) : null}
    </li>
  );
}

/** Why a row policy does nothing for some people, in a line. */
function liftedWords(ids: readonly string[], groupName: (id: string) => string, place: string) {
  if (ids.includes(EVERYONE_GROUP_ID)) {
    return t("Does nothing: {group} sees every row of {place}.", {
      group: groupName(EVERYONE_GROUP_ID),
      place,
    });
  }
  const groups = ids.map(groupName);
  return t("Does nothing for people also in {groups}, which sees every row of {place}.", {
    groups: joinNames(groups),
    place,
    count: groups.length,
  });
}

/** Adds a schema's or table's own grant under a group's sentence. */
function AddException({
  group,
  source,
  grants,
  tables,
  schemas,
  schemaOf,
  placeName,
  onAdd,
}: {
  group: GroupSummary;
  source: DatasourceSummary;
  grants: GrantMap<DataGrant>;
  tables: readonly TableMetadata[];
  schemas: readonly string[];
  schemaOf: (tableId: string) => string | null;
  placeName: (scope: DataScope) => string;
  onAdd: (key: string, next: Map<string, DataGrant>, said: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const [place, setPlace] = useState<string | null>(null);
  const [level, setLevel] = useState<DataLevel>("view");
  const taken = new Set(
    [...grants.values()]
      .filter((grant) => grant.groupId === group.id)
      .map((grant) => scopeKey(grant.scope)),
  );
  const options = [
    ...schemas.map((schema) => ({
      value: `schema:${schema}`,
      label: t("The {schema} schema", { schema }),
      group: t("Schemas"),
    })),
    ...tables.map((table) => ({
      value: `table:${table.id}`,
      label: table.displayName,
      description: table.schema ?? undefined,
      keywords: table.name,
      group: t("Tables"),
    })),
  ].filter((option) => !taken.has(option.value));
  const scopeFor = (value: string): Exclude<DataScope, { kind: "source" }> =>
    value.startsWith("schema:")
      ? { kind: "schema", schema: value.slice("schema:".length) }
      : { kind: "table", tableId: value.slice("table:".length) };
  const choose = (value: string) => {
    setPlace(value);
    setLevel(
      inheritedLevel(grants, group.id, scopeFor(value), schemaOf) === "view" ? "none" : "view",
    );
  };
  if (options.length === 0) return null;
  return (
    <Popover
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        if (!next) setPlace(null);
      }}
    >
      <PopoverTrigger asChild>
        <IconButton
          size="compact"
          label={t("Add an exception for {group}", { group: group.name })}
          icon={<Plus />}
        />
      </PopoverTrigger>
      <PopoverContent
        className="perm-add__panel"
        aria-label={t("An exception for {group}", { group: group.name })}
      >
        <form
          className="perm-condition"
          onSubmit={(event) => {
            event.preventDefault();
            if (place === null) return;
            const scope = scopeFor(place);
            const next = withScopeLevel(grants, group.id, source.id, scope, level);
            onAdd(
              dataKey({ groupId: group.id, scope }),
              next,
              t("{group} {level} on {place}. Not saved yet.", {
                group: group.name,
                level: dataLevelWords(level),
                place: placeName(scope),
              }),
            );
            setOpen(false);
            setPlace(null);
          }}
        >
          <Combobox
            aria-label={t("Schema or table")}
            value={place}
            onValueChange={choose}
            options={options}
            placeholder={t("Choose a schema or table")}
            searchLabel={t("Search tables")}
          />
          <Select
            aria-label={t("What {group} may do there", { group: group.name })}
            size="compact"
            value={level}
            onValueChange={(value) => setLevel(value as DataLevel)}
            options={scopeChoices()}
          />
          <div className="perm-condition__actions">
            <Button type="submit" variant="primary" size="compact" disabled={place === null}>
              {t("Add")}
            </Button>
          </div>
        </form>
      </PopoverContent>
    </Popover>
  );
}
