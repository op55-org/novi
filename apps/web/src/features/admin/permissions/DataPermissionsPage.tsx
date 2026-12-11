import {
  ADMIN_GROUP_ID,
  type DataGrant,
  type DataLevel,
  type DataPermissions,
  type DataScope,
  type DatasourceSummary,
  datasourceRoutes,
  type GrantedPlaces,
  type GroupSummary,
  metadataRoutes,
  permissionRoutes,
  resolveGroupSourceAccess,
  type SourceSchema,
  type TableSummary,
  toRelationInfo,
  userRoutes,
  widerLevel,
} from "@novi/core";
import { useQuery } from "@tanstack/react-query";
import { useNavigate, useSearch } from "@tanstack/react-router";
import { Plus, UserSearch, X } from "lucide-react";
import { useMemo, useState } from "react";
import { apiQuery, call, useListParts, useTables } from "../../../api/index.ts";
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
  Skeleton,
  useShownPart,
  useToast,
} from "../../../ui/index.ts";
import { isForbidden, useSettled } from "../people/data.ts";
import { ListSkeleton, SearchField } from "../people/PeoplePage.tsx";
import { DraftBar } from "./DraftBar.tsx";
import {
  dataKey,
  type GrantChange,
  type GrantMap,
  type SourceChoice,
  scopeKey,
  sourceChoiceOf,
  withoutScope,
  withRowPolicy,
  withScopeLevel,
  withSourceChoice,
} from "./draft.ts";
import { changeLine, type EffectContext, effectLine, effectOf, grantTarget } from "./effects.tsx";
import { PermissionsScreen } from "./PermissionsScreen.tsx";
import { RowPolicy } from "./RowPolicy.tsx";
import { useGrantDraft } from "./useGrantDraft.ts";
import {
  dataLevelWords,
  grantWords,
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

/** One source's grants, with the tables and schemas they name, loaded; then its editor. */
function SourcePermissions({
  source,
  sources,
}: {
  source: DatasourceSummary;
  sources: readonly DatasourceSummary[];
}) {
  const permissions = useQuery(apiQuery(permissionRoutes.data, { params: { id: source.id } }));
  if (permissions.isPending) {
    return <ListSkeleton label={t("Loading permissions")} />;
  }
  if (permissions.data === undefined) {
    return (
      <ErrorState
        title={t("Novi could not load the permissions on {source}", { source: source.name })}
        error={permissions.error}
        onRetry={() => void permissions.refetch()}
        retrying={permissions.isRefetching}
      />
    );
  }
  return <DataGrantsEditor source={source} sources={sources} initial={permissions.data} />;
}

/** A schema or table chosen for a group's own grant. */
type ChosenPlace =
  | { kind: "schema"; schema: SourceSchema }
  | { kind: "table"; table: TableSummary };

/** How many schemas, and tables, the picker of a new exception reads at a time. */
const PLACES_PART = 50;

function DataGrantsEditor({
  source,
  sources,
  initial,
}: {
  source: DatasourceSummary;
  sources: readonly DatasourceSummary[];
  initial: DataPermissions;
}) {
  const navigate = useNavigate();
  const toast = useToast();
  const draft = useGrantDraft<DataGrant, DataPermissions>({
    initial,
    queryKey: apiQuery(permissionRoutes.data, { params: { id: source.id } }).queryKey,
    keyOf: dataKey,
    read: (signal) => call(permissionRoutes.data, { params: { id: source.id } }, { signal }),
    replace: (body, signal) =>
      call(permissionRoutes.replaceData, { params: { id: source.id }, body }, { signal }),
  });
  const [announcement, setAnnouncement] = useState("");
  const [search, setSearch] = useState("");

  // Places chosen for a new exception: the grants as read name them only once it is saved.
  const [chosen, setChosen] = useState<{
    tables: ReadonlyMap<string, TableSummary>;
    schemas: ReadonlyMap<string, number>;
  }>(() => ({ tables: new Map(), schemas: new Map() }));
  const tableById = useMemo(
    () =>
      new Map<string, TableSummary>([
        ...chosen.tables,
        ...initial.tables.map((table) => [table.id, table] as const),
      ]),
    [chosen.tables, initial.tables],
  );
  const places = useMemo<GrantedPlaces>(
    () => ({
      tables: new Map([...tableById].map(([id, table]) => [id, table.schema])),
      schemas: new Map([
        ...chosen.schemas,
        ...initial.schemas.map((schema) => [schema.name, schema.tableCount] as const),
      ]),
      tableCount: initial.tableCount,
    }),
    [tableById, chosen.schemas, initial.schemas, initial.tableCount],
  );
  const know = (place: ChosenPlace) =>
    setChosen((current) =>
      place.kind === "table"
        ? { ...current, tables: new Map(current.tables).set(place.table.id, place.table) }
        : {
            ...current,
            schemas: new Map(current.schemas).set(place.schema.name, place.schema.tableCount),
          },
    );
  /** A table as the page names it: with its schema where the source has several. */
  const tableWords = (table: TableSummary) =>
    initial.schemaCount > 1 && table.schema
      ? `${table.displayName} (${table.schema})`
      : table.displayName;
  const people = useQuery(apiQuery(userRoutes.attributes));
  const attributes = people.data?.names ?? NO_NAMES;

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
    return table ? tableWords(table) : t("a removed table");
  };

  const effects: EffectContext = {
    datasourceId: source.id,
    places,
    overlaps: initial.overlaps,
    schemaOf,
    groupName,
    placeName,
  };

  const changes = draft.changes;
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
    .map((change) => {
      const grant = change.after ?? change.before;
      const said = describeChange(change, groupName, placeName);
      if (!grant) return said;
      // What it does, over the grants as they would be after the save, against them without it.
      const after = [...draft.held.values()];
      const before = [
        ...after.filter((each) => dataKey(each) !== change.key),
        ...(change.before ? [change.before] : []),
      ];
      const effect = effectOf(effects, grant.groupId, before, after);
      return changeLine(
        effects,
        effect,
        { groupId: grant.groupId, scope: grant.scope, after },
        said,
      );
    });

  const update = (next: Map<string, DataGrant>, said: string) => {
    draft.change(next);
    setAnnouncement(said);
  };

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
            grants={draft.held}
            tableById={tableById}
            schemaOf={schemaOf}
            placeName={placeName}
            tableWords={tableWords}
            attributes={attributes}
            effects={effects}
            onKnow={know}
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
        onSave={async () => {
          await draft.save();
          toast({ tone: "success", title: t("Saved") });
        }}
        onDiscard={() => {
          const undo = draft.discard();
          toast({ title: t("Discarded"), action: { label: t("Undo"), onAction: undo } });
        }}
        onTakeTheirs={draft.takeTheirs}
        onKeepMine={draft.keepMine}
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
  effects: EffectContext;
  group: GroupSummary;
  source: DatasourceSummary;
  grants: GrantMap<DataGrant>;
  /** The tables the grants name, and those chosen for a new exception. */
  tableById: ReadonlyMap<string, TableSummary>;
  schemaOf: (tableId: string) => string | null;
  placeName: (scope: DataScope) => string;
  tableWords: (table: TableSummary) => string;
  attributes: readonly string[];
  /** Keeps a place chosen for a new exception, to name it until the grants read again do. */
  onKnow: (place: ChosenPlace) => void;
  onChange: (next: Map<string, DataGrant>, said: string) => void;
}

/**
 * A group's sentence on a source ("Analysts can build questions on
 * Sales"), and under it each of its grants on a schema or table, with the
 * rows a table's grant shows. Every stored grant is listed: one that gives
 * what the wider grant gives is marked so, and is the administrator's to
 * remove.
 */
function GroupGrants({
  effects,
  group,
  source,
  grants,
  tableById,
  schemaOf,
  placeName,
  tableWords,
  attributes,
  onKnow,
  onChange,
}: GroupGrantsProps) {
  const navigate = useNavigate();
  const choice = sourceChoiceOf(
    grants.get(dataKey({ groupId: group.id, scope: { kind: "source" } })),
  );
  // What the group's grants come to, as the server decides it: an exception or a row policy
  // keeps SQL from a group whose grant on the source gives it.
  const whole = resolveGroupSourceAccess([...grants.values()], group.id, source.id);
  const sqlTaken = choice === "native" && !whole.native;
  const all = [...grants.values()];
  const exceptions = all
    .filter((grant) => grant.groupId === group.id && grant.scope.kind !== "source")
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
      <div
        className="perm-group__head"
        data-grant={grantTarget({ groupId: group.id, scope: { kind: "source" } })}
      >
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
                shown={sqlTaken ? sourceChoiceWords("query") : undefined}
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
            tableWords={tableWords}
            onKnow={onKnow}
            onAdd={onChange}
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
      {sqlTaken ? (
        <p className="perm-group__note">
          {whole.loweredBy.every((grant) => grant.rowPolicy !== undefined)
            ? t("A row policy takes away SQL.")
            : t("Different access to a table takes away SQL.")}
        </p>
      ) : null}
      {exceptions.length > 0 ? (
        <ul
          className="perm-exceptions"
          aria-label={t("Where {group}'s access differs", { group: group.name })}
        >
          {exceptions.map((grant) => (
            <ExceptionRow
              key={dataKey(grant)}
              grant={grant}
              group={group}
              grants={grants}
              effects={effects}
              place={placeName(grant.scope)}
              table={grant.scope.kind === "table" ? tableById.get(grant.scope.tableId) : undefined}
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

/**
 * A schema's or table's grant under its group's sentence, with the rows a
 * table's shows, and what it does while it stands: marked when it gives
 * what the group's wider grant gives, and said in a line when a wider grant
 * in a group that holds the same people does.
 */
function ExceptionRow({
  grant,
  group,
  grants,
  effects,
  place,
  table,
  attributes,
  onChange,
}: {
  grant: DataGrant;
  group: GroupSummary;
  grants: GrantMap<DataGrant>;
  effects: EffectContext;
  place: string;
  table: TableSummary | undefined;
  attributes: readonly string[];
  onChange: (next: Map<string, DataGrant>, said: string) => void;
}) {
  const scope = grant.scope as Exclude<DataScope, { kind: "source" }>;
  // Its fields, for the rows it shows, read as any table's are, once it gives the table.
  const limits = table !== undefined && grant.level !== "none";
  const [entry] = useTables(
    limits ? [{ datasourceId: table.datasourceId, schema: table.schema, table: table.name }] : [],
  );
  const read = entry?.data ?? undefined;
  const relation = useMemo(() => (read ? toRelationInfo(read) : undefined), [read]);
  // What it does while it stands: the grants as held, against them without it.
  const held = [...grants.values()];
  const effect = effectOf(
    effects,
    group.id,
    held.filter((each) => dataKey(each) !== dataKey(grant)),
    held,
  );
  const same = effect.kind === "own";
  const line = effectLine(effects, effect, { groupId: group.id, scope, after: held });
  return (
    <li className="perm-exception">
      <div className="perm-exception__head" data-grant={grantTarget(grant)}>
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
          {same ? <span className="perm-exception__same">{t("Changes nothing")}</span> : null}
        </p>
        <IconButton
          size="compact"
          label={t("Remove {group}'s different access to {place}", { group: group.name, place })}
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
      {!limits ? null : entry === undefined || entry.isPending ? (
        <Skeleton className="perm-policy" width={160} height={20} />
      ) : entry.isError ? (
        <p className="perm-policy" role="status">
          {t("Novi could not read {table}.", { table: place })}{" "}
          <Button size="compact" variant="quiet" onClick={() => void entry.refetch()}>
            {t("Retry")}
          </Button>
        </p>
      ) : read && relation ? (
        <RowPolicy
          label={t("{group} on {place}", { group: group.name, place })}
          policy={grant.rowPolicy}
          relation={relation}
          fields={read.fields}
          attributes={attributes}
          onChange={(policy) =>
            onChange(
              withRowPolicy(grants, group.id, read.id, policy),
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
      {line ? (
        <Notice className="perm-lifted" role="note">
          {line}
        </Notice>
      ) : null}
    </li>
  );
}

/**
 * Adds a schema's or table's own grant under a group's sentence. Its
 * choices are the source's schemas, then its tables, each read a part at a
 * time with the search, once the picker opens.
 */
function AddException({
  group,
  source,
  grants,
  tableWords,
  onKnow,
  onAdd,
}: {
  group: GroupSummary;
  source: DatasourceSummary;
  grants: GrantMap<DataGrant>;
  tableWords: (table: TableSummary) => string;
  onKnow: (place: ChosenPlace) => void;
  onAdd: (next: Map<string, DataGrant>, said: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const [place, setPlace] = useState<ChosenPlace | null>(null);
  const [level, setLevel] = useState<DataLevel>("view");
  const [search, setSearch] = useState("");
  const words = useSettled(search.trim().slice(0, 200));
  const query = { limit: PLACES_PART, ...(words === "" ? {} : { q: words }) };
  const schemas = useListParts(
    permissionRoutes.dataSchemas,
    { params: { id: source.id }, query },
    (answer) => answer.schemas,
    { enabled: open },
  );
  const tables = useListParts(
    metadataRoutes.tableList,
    { params: { id: source.id }, query },
    (answer) => answer.tables,
    { enabled: open },
  );
  const taken = new Set(
    [...grants.values()]
      .filter((grant) => grant.groupId === group.id)
      .map((grant) => scopeKey(grant.scope)),
  );
  const found: ChosenPlace[] = [
    ...schemas.items.map((schema) => ({ kind: "schema" as const, schema })),
    ...tables.items.map((table) => ({ kind: "table" as const, table })),
  ];
  const places = new Map(
    found
      .filter((each) => !taken.has(scopeKey(scopeOf(each))))
      .map((each) => [scopeKey(scopeOf(each)), each]),
  );
  // The place chosen stays a choice while the search changes.
  if (place !== null) places.set(scopeKey(scopeOf(place)), place);
  const options = [...places].map(([value, each]) =>
    each.kind === "schema"
      ? {
          value,
          label: t("The {schema} schema", { schema: each.schema.name }),
          group: t("Schemas"),
        }
      : {
          value,
          label: each.table.displayName,
          description: each.table.schema ?? undefined,
          keywords: each.table.name,
          group: t("Tables"),
        },
  );
  const choose = (value: string) => {
    const next = places.get(value);
    if (next === undefined) return;
    setPlace(next);
    const wider = widerLevel(
      [...grants.values()],
      group.id,
      source.id,
      scopeOf(next),
      next.kind === "table" ? next.table.schema : null,
    );
    setLevel(wider === "view" ? "none" : "view");
  };
  const close = () => {
    setOpen(false);
    setPlace(null);
    setSearch("");
  };
  // A first part that failed is said once, for both lists; a later one by its Show more.
  const failed =
    (schemas.error !== null && !schemas.moreFailed) ||
    (tables.error !== null && !tables.moreFailed);
  const more = schemas.hasMore ? schemas : tables;
  return (
    <Popover
      open={open}
      onOpenChange={(next) => {
        if (next) setOpen(true);
        else close();
      }}
    >
      <PopoverTrigger asChild>
        <IconButton
          size="compact"
          label={t("Different access to a table or schema for {group}", { group: group.name })}
          icon={<Plus />}
        />
      </PopoverTrigger>
      <PopoverContent
        className="perm-add__panel"
        aria-label={t("Different access for {group}", { group: group.name })}
      >
        <form
          className="perm-condition"
          onSubmit={(event) => {
            event.preventDefault();
            if (place === null) return;
            const scope = scopeOf(place);
            const next = withScopeLevel(grants, group.id, source.id, scope, level);
            onKnow(place);
            onAdd(
              next,
              t("{group} {level} on {place}. Not saved yet.", {
                group: group.name,
                level: dataLevelWords(level),
                place:
                  place.kind === "table"
                    ? tableWords(place.table)
                    : t("the {schema} schema", { schema: place.schema.name }),
              }),
            );
            close();
          }}
        >
          <Combobox
            aria-label={t("Schema or table")}
            value={place === null ? null : scopeKey(scopeOf(place))}
            onValueChange={choose}
            options={options}
            placeholder={t("Choose a schema or table")}
            searchLabel={t("Search tables")}
            emptyText={
              schemas.isPending || tables.isPending
                ? t("Looking for tables…")
                : failed
                  ? t("Novi could not read the tables.")
                  : t("No table or schema matches.")
            }
            onSearch={setSearch}
            more={
              failed ? (
                <p className="perm-add__failed" role="status">
                  {options.length > 0 ? `${t("Novi could not read the tables.")} ` : null}
                  <Button
                    size="compact"
                    variant="quiet"
                    onClick={() => {
                      if (schemas.error !== null) schemas.refetch();
                      if (tables.error !== null) tables.refetch();
                    }}
                  >
                    {t("Retry")}
                  </Button>
                </p>
              ) : (
                <LoadMore
                  hasMore={more.hasMore}
                  onMore={more.loadMore}
                  loading={more.loadingMore}
                  failed={more.moreFailed}
                />
              )
            }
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

/** Where a chosen place's grant is. */
function scopeOf(place: ChosenPlace): Exclude<DataScope, { kind: "source" }> {
  return place.kind === "schema"
    ? { kind: "schema", schema: place.schema.name }
    : { kind: "table", tableId: place.table.id };
}

const NO_NAMES: readonly string[] = [];
