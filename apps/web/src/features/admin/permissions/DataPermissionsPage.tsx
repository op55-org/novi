import {
  type DataGrant,
  DataGrantIndex,
  type DataLevel,
  type DataPermissions,
  type DataScope,
  type DatasourceSummary,
  datasourceRoutes,
  decidingTables,
  EVERYONE_GROUP_ID,
  type Expr,
  type GrantedPlaces,
  type GroupSummary,
  metadataRoutes,
  PlacedTables,
  permissionRoutes,
  resolveGroupSourceAccess,
  type SourceSchema,
  type TableAccess,
  type TableMetadata,
  type TableSummary,
  toRelationInfo,
  userRoutes,
  widerLevel,
} from "@novi/core";
import { type FunctionSupport, functionSupport, sameExpr, tableNames } from "@novi/query";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useNavigate, useSearch } from "@tanstack/react-router";
import { Plus, UserSearch, X } from "lucide-react";
import { type SyntheticEvent, useContext, useMemo, useState } from "react";
import {
  addressOf,
  apiQuery,
  call,
  isForbidden,
  keptRead,
  tableKey,
  useListParts,
  useTables,
} from "../../../api/index.ts";
import { useUnread } from "../../../app/shell/Page.tsx";
import { useFunctions } from "../../../functions.tsx";
import { joinNames } from "../../../i18n/format.ts";
import { t } from "../../../i18n/index.ts";
import { tRich } from "../../../i18n/rich.tsx";
import {
  Button,
  ButtonLink,
  Combobox,
  EmptyState,
  ErrorState,
  IconButton,
  listEnd,
  Notice,
  Popover,
  PopoverContent,
  PopoverTrigger,
  Select,
  Skeleton,
} from "../../../ui/index.ts";
import { useReportZone } from "../../filters/index.ts";
import { ListSkeleton } from "../people/PeoplePage.tsx";
import type { ClashWords } from "./Clashes.tsx";
import {
  dataKey,
  type GrantChange,
  type GrantMap,
  type SourceChoice,
  scopeKey,
  sourceChoiceOf,
  withChanges,
  withoutScope,
  withRowPolicy,
  withScopeLevel,
  withSourceChoice,
} from "./draft.ts";
import { ExceptionList, type ExceptionWords, useAfterRemoval } from "./ExceptionList.tsx";
import {
  changeLine,
  type EffectContext,
  effectLine,
  effectOf,
  effectWords,
  GoToContext,
  grantTarget,
  type WantedGrant,
} from "./effects.tsx";
import { GrantsEditor, groupNames } from "./GrantsEditor.tsx";
import { mergeDataGrants } from "./merge.ts";
import { PermissionsScreen } from "./PermissionsScreen.tsx";
import {
  AccessWords,
  ConditionWords,
  PolicyChange,
  PolicyWords,
  versionOf,
} from "./PolicyWords.tsx";
import { policyWords, RowPolicy } from "./RowPolicy.tsx";
import { shownChoice, sqlChanges, sqlLine } from "./sql.ts";
import { UploadPermissions } from "./UploadPermissions.tsx";
import { useGrantDraft, useWhileHeld } from "./useGrantDraft.ts";
import { WithEveryone } from "./WithEveryone.tsx";
import {
  dataLevelWords,
  grantWords,
  heldWords,
  scopeChoices,
  sourceChoices,
  sourceChoiceWords,
  sqlAccessWords,
  sqlChangeWords,
} from "./words.ts";

/** What each group may see and build on a data source, and within it on schemas and tables. */
export function DataPermissionsPage() {
  const search: { source?: string } = useSearch({ strict: false });
  const sources = useQuery(apiQuery(datasourceRoutes.list));
  const kept = keptRead(sources);
  const list = sources.data?.datasources ?? [];
  // Without a source in the address it is the first, and stays that one whatever is added before it.
  const [first, setFirst] = useState<string | null>(null);
  const named = list.find((source) => source.id === search.source);
  const chosen = named ?? list.find((source) => source.id === first) ?? list[0];
  if (named === undefined && chosen !== undefined && chosen.id !== first) setFirst(chosen.id);
  return (
    <PermissionsScreen view="data" actions={<UploadPermissions />} unread={kept.unread}>
      {kept.state === "pending" ? (
        <ListSkeleton label={t("Loading data sources")} />
      ) : kept.state === "lost" ? (
        isForbidden(kept.error) ? (
          <EmptyState title={t("You don't have access to permissions")} />
        ) : (
          <ErrorState
            title={t("Novi could not load the data sources")}
            error={kept.error}
            onRetry={kept.retry}
            retrying={kept.retrying}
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
  const permissions = keptRead(
    useQuery(apiQuery(permissionRoutes.data, { params: { id: source.id } })),
  );
  useUnread(permissions.unread);
  if (permissions.state === "pending") {
    return <ListSkeleton label={t("Loading permissions")} />;
  }
  if (permissions.state === "lost") {
    return (
      <ErrorState
        title={t("Novi could not load the permissions on {source}", { source: source.name })}
        error={permissions.error}
        onRetry={permissions.retry}
        retrying={permissions.retrying}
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

/** What a read of a source's grants names, by a key of its own. */
type DataName =
  | { kind: "group"; group: GroupSummary }
  | { kind: "table"; table: TableSummary }
  | { kind: "schema"; schema: SourceSchema };

function* namesIn(read: DataPermissions): Generator<readonly [string, DataName]> {
  for (const group of read.groups) yield [`group:${group.id}`, { kind: "group", group }];
  for (const table of read.tables) yield [`table:${table.id}`, { kind: "table", table }];
  for (const schema of read.schemas) yield [`schema:${schema.name}`, { kind: "schema", schema }];
}

/** The names of one kind. */
const named = <K extends DataName["kind"]>(names: ReadonlyMap<string, DataName>, kind: K) =>
  [...names.values()].filter((name): name is Extract<DataName, { kind: K }> => name.kind === kind);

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
  // Places chosen for a new exception: the grants as read name them only once it is saved.
  const [chosen, setChosen] = useState<{
    tables: ReadonlyMap<string, TableSummary>;
    schemas: ReadonlyMap<string, number>;
  }>(() => ({ tables: new Map(), schemas: new Map() }));
  const draft = useGrantDraft<DataGrant, DataPermissions, DataName>({
    initial,
    queryKey: apiQuery(permissionRoutes.data, { params: { id: source.id } }).queryKey,
    keyOf: dataKey,
    namesIn,
    merge: (versions, names) => {
      const schemas = new Map(named(names, "table").map(({ table }) => [table.id, table.schema]));
      return mergeDataGrants(
        versions,
        (id) => schemas.get(id) ?? chosen.tables.get(id)?.schema ?? null,
      );
    },
    read: (signal) => call(permissionRoutes.data, { params: { id: source.id } }, { signal }),
    replace: (body) => call(permissionRoutes.replaceData, { params: { id: source.id }, body }),
  });
  const { shown, names } = draft;
  const [announcement, setAnnouncement] = useState("");
  const tableById = useMemo(
    () =>
      new Map<string, TableSummary>([
        ...chosen.tables,
        ...named(names, "table").map(({ table }) => [table.id, table] as const),
      ]),
    [chosen.tables, names],
  );
  const places = useMemo<GrantedPlaces>(
    () => ({
      tables: new Map([...tableById].map(([id, table]) => [id, table.schema])),
      schemas: new Map([
        ...chosen.schemas,
        ...named(names, "schema").map(({ schema }) => [schema.name, schema.tableCount] as const),
      ]),
      tableCount: shown.tableCount,
    }),
    [tableById, chosen.schemas, names, shown.tableCount],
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
  const name = useMemo(
    () => tableNames([...tableById.values()], { showSchema: shown.schemaCount > 1 }),
    [tableById, shown.schemaCount],
  );
  const tableWords = (table: TableSummary) => name(table).label;
  const people = useQuery(apiQuery(userRoutes.attributes));
  const attributes = people.data?.names ?? NO_NAMES;

  const changes = draft.changes;
  // The same until the grants or what names them change: each group's list is kept with it.
  const effects = useMemo<EffectContext>(() => {
    const held = [...draft.held.values()];
    const replaced = changes.flatMap((change) => change.before ?? []);
    return {
      datasourceId: source.id,
      grants: new DataGrantIndex(held),
      tables: new PlacedTables(decidingTables([...held, ...replaced], source.id, places)),
      overlaps: shown.overlaps,
      schemaOf: (tableId) => tableById.get(tableId)?.schema ?? null,
      groupName: groupNames(named(names, "group").map(({ group }) => group)),
      placeName: (scope) => {
        if (scope.kind === "source") return source.name;
        if (scope.kind === "schema") return t("the {schema} schema", { schema: scope.schema });
        const table = tableById.get(scope.tableId);
        return table ? name(table).label : t("a removed table");
      },
    };
  }, [draft.held, changes, source.id, source.name, places, tableById, name, names, shown]);
  const { schemaOf, groupName, placeName } = effects;
  const tableOf = ({ scope }: Pick<DataGrant, "scope">) =>
    scope.kind === "table" ? tableById.get(scope.tableId) : undefined;
  /** What a group's people get on a place, beside the `versions` of it. */
  const accessWords = (
    group: string,
    scope: DataScope,
    access: TableAccess,
    versions: readonly TableAccess[],
  ) => (
    <AccessWords
      group={group}
      place={placeName(scope)}
      access={access}
      isTable={scope.kind === "table"}
      versions={versions.map(({ rows }) => (rows === "all" ? [] : rows))}
      table={tableOf({ scope })}
    />
  );
  // As they are saved: what each change is a change of.
  const savedGrants = useMemo(() => {
    const undone = changes.map(({ key, before }) => ({ key, before: undefined, after: before }));
    return new DataGrantIndex([...withChanges(draft.held, undone).values()]);
  }, [draft.held, changes]);
  const changed = useMemo(() => new Set(changes.map((change) => change.key)), [changes]);

  // Listed by group, and within a group from the source down to its tables.
  const gone = new Set(draft.gone);
  const sql = sqlChanges(savedGrants, effects.grants, changes, source.id);
  const changeWords = changes
    .filter((change) => !gone.has(change))
    .sort((a, b) => {
      const one = a.after ?? a.before;
      const two = b.after ?? b.before;
      if (!one || !two) return 0;
      return (
        groupName(one.groupId).localeCompare(groupName(two.groupId)) ||
        scopeOrder(one.scope, schemaOf).localeCompare(scopeOrder(two.scope, schemaOf))
      );
    })
    .map((change, at, sorted) => {
      const grant = change.after ?? change.before;
      const said = describeChange(change, groupName, placeName, effects);
      if (!grant) return said;
      const { before, after } = change;
      const policy =
        sameExpr(before?.rowPolicy, after?.rowPolicy) || after?.level === "none" ? null : (
          <PolicyChange
            before={before && before.level !== "none" ? { policy: before.rowPolicy } : null}
            after={after ? { policy: after.rowPolicy } : null}
            table={tableOf(grant)}
          />
        );
      // SQL follows from all of a group's changes together: said once, under the last of them.
      const isLast = !sorted.slice(at + 1).some((later) => groupOf(later) === grant.groupId);
      const sqlNow = isLast ? sql.get(grant.groupId) : undefined;
      // What it does, over the grants as they would be after the save, against them without it.
      return (
        <>
          {changeLine(effects, effectOf(effects, grant, change.before), grant, said, policy)}
          <WithEveryone
            effects={effects}
            before={savedGrants}
            change={grant}
            changes={changes}
            words={(names, on, access) => accessWords(names, on, access, [access])}
          />
          {sqlNow ? (
            <span className="perm-review__more">
              {t("{group} {level} on {place}.", {
                group: groupName(grant.groupId),
                level: sqlChangeWords(sqlNow),
                place: source.name,
              })}
            </span>
          ) : null}
        </>
      );
    });
  const what = (group: string, scope: DataScope) =>
    t("What {group} may do on {place}", { group, place: placeName(scope) });
  const versionsOf = (policies: readonly (Expr | undefined)[]) => policies.map(versionOf);
  const clashWords: ClashWords<DataGrant> = {
    what: ({ groupId, scope }) => what(groupName(groupId), scope),
    whole: (groupIds) => what(joinNames(groupIds.map(groupName)), { kind: "source" }),
    place: (grant, groupId) =>
      grant.groupId === groupId
        ? placeName(grant.scope)
        : t("{group} on {place}", {
            group: groupName(grant.groupId),
            place: placeName(grant.scope),
          }),
    gives: (grant, at, versions) => {
      if (grant === undefined) {
        return at.scope.kind === "source" ? dataLevelWords("none") : t("follows the wider grant");
      }
      if (grant.rowPolicy === undefined) return grantWords(grant);
      return tRich("{level}, {rows}", {
        level: grantWords(grant),
        rows: (
          <PolicyWords
            policy={grant.rowPolicy}
            versions={versionsOf(versions.map((each) => each?.rowPolicy))}
            table={tableOf(grant)}
          />
        ),
      });
    },
    rows: {
      of: ({ groupId, scope }) =>
        t("Rows of {what}", {
          what: t("{group} on {place}", { group: groupName(groupId), place: placeName(scope) }),
        }),
      policy: (policy, at, versions) => (
        <PolicyWords policy={policy} versions={versionsOf(versions)} table={tableOf(at)} />
      ),
      condition: (condition, at, versions) => (
        <ConditionWords
          policies={[condition]}
          versions={versionsOf(versions)}
          table={tableOf(at)}
        />
      ),
    },
    reach: ({ groupId, ...reach }, side) => {
      const group = groupName(groupId);
      if (reach.on === "sql") {
        const level = sqlAccessWords(reach.gets[side]);
        return t("{group} {level} on {place}", { group, level, place: source.name });
      }
      return accessWords(group, reach.on, reach.gets[side], Object.values(reach.gets));
    },
  };

  const update = (next: Map<string, DataGrant>, said: string) => {
    draft.change(next);
    setAnnouncement(said);
  };

  return (
    <GrantsEditor
      draft={draft}
      groups={shown.groups}
      label={t("Groups on {source}", { source: source.name })}
      subject={t("the permissions on {source}", { source: source.name })}
      changes={changeWords}
      goneWords={(change) => {
        const group = groupName((change.after ?? change.before)?.groupId ?? "");
        return `${describeChange(change, groupName, placeName)} ${t("{name} was deleted.", { name: group })}`;
      }}
      words={clashWords}
      said={announcement}
      source={
        sources.length > 1 ? (
          <Select
            aria-label={t("Data source")}
            className="perm-toolbar__source"
            value={source.id}
            onValueChange={(id) =>
              void navigate({ to: "/admin/permissions", search: { source: id } })
            }
            options={sources.map((each) => ({ value: each.id, label: each.name }))}
          />
        ) : null
      }
    >
      {(group, wanted) => (
        <GroupGrants
          key={group.id}
          wanted={wanted}
          group={group}
          source={source}
          grants={draft.held}
          changed={changed}
          tableById={tableById}
          tableWords={tableWords}
          attributes={attributes}
          effects={effects}
          onKnow={know}
          onChange={update}
          onSay={setAnnouncement}
        />
      )}
    </GrantsEditor>
  );
}

/** Whether a group has a grant on something inside the place of one of its grants. */
const hasGrantInside = (
  { grants, schemaOf }: Pick<EffectContext, "grants" | "schemaOf">,
  { groupId, datasourceId, scope: place }: DataGrant,
): boolean =>
  grants
    .ofGroup(groupId, datasourceId)
    .some(({ scope }) =>
      place.kind === "source"
        ? scope.kind !== "source"
        : place.kind === "schema" &&
          scope.kind === "table" &&
          schemaOf(scope.tableId) === place.schema,
    );

/** Whose grant a change is of. */
const groupOf = ({ before, after }: GrantChange<DataGrant>) => (after ?? before)?.groupId;

/**
 * A change as a sentence for the list before saving. Where the group has
 * grants inside the place among `proposed`, the grants after the save, the
 * change is of the rest of it, and gives writing SQL only if they all do.
 */
function describeChange(
  change: GrantChange<DataGrant>,
  groupName: (id: string) => string,
  placeName: (scope: DataScope) => string,
  proposed?: Pick<EffectContext, "grants" | "schemaOf">,
): string {
  const grant = change.after ?? change.before;
  if (!grant) return "";
  const group = groupName(grant.groupId);
  const named = placeName(grant.scope);
  const place =
    proposed && hasGrantInside(proposed, grant)
      ? t("the rest of {place}", { place: named })
      : named;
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
    const { groupId, datasourceId } = grant;
    const writes =
      !proposed || resolveGroupSourceAccess(proposed.grants, groupId, datasourceId).native;
    const level = grantWords(writes ? change.after : { ...change.after, native: false });
    parts.push(t("{group} {level} on {place}.", { group, level, place }));
  }
  if (!policyBefore && policyAfter) {
    parts.push(t("{group} sees only some rows of {place}.", { group, place }));
  } else if (policyBefore && !policyAfter && change.after.level !== "none") {
    parts.push(t("{group} sees every row of {place}.", { group, place }));
  } else if (policyBefore && policyAfter && !levelChanged) {
    parts.push(t("{group} sees different rows of {place}.", { group, place }));
  }
  return parts.join(" ");
}

interface GroupGrantsProps {
  /** A grant of the group's to draw, wherever it is in its list. */
  wanted: WantedGrant | null;
  effects: EffectContext;
  group: GroupSummary;
  source: DatasourceSummary;
  grants: GrantMap<DataGrant>;
  /** The keys of the grants with a change not saved yet. */
  changed: ReadonlySet<string>;
  /** The tables the grants name, and those chosen for a new exception. */
  tableById: ReadonlyMap<string, TableSummary>;
  tableWords: (table: TableSummary) => string;
  attributes: readonly string[];
  /** Keeps a place chosen for a new exception, to name it until the grants read again do. */
  onKnow: (place: ChosenPlace) => void;
  onChange: (next: Map<string, DataGrant>, said: string) => void;
  /** Says something that changed nothing, for whoever hears the page. */
  onSay: (said: string) => void;
}

/**
 * A group's sentence on a source ("Analysts can build questions on
 * Sales"), and under it each of its grants on a schema or table, with the
 * rows a table's grant shows. Every stored grant is listed: one that gives
 * what the wider grant gives is marked so, and is the administrator's to
 * remove.
 */
function GroupGrants({
  wanted,
  effects,
  group,
  source,
  grants,
  changed,
  tableById,
  tableWords,
  attributes,
  onKnow,
  onChange,
  onSay,
}: GroupGrantsProps) {
  const navigate = useNavigate();
  const supports = useMemo(
    () =>
      source.functions ? functionSupport(source.functions, source.functionsWithheld) : undefined,
    [source.functions, source.functionsWithheld],
  );
  const choice = sourceChoiceOf(
    grants.get(dataKey({ groupId: group.id, scope: { kind: "source" } })),
  );
  // What the group's grants come to, as the server decides it: an exception or a row policy
  // keeps SQL from a group whose grant on the source gives it.
  const whole = resolveGroupSourceAccess(effects.grants, group.id, source.id);
  const shown = shownChoice(choice, whole);
  const everyone = effects.groupName(EVERYONE_GROUP_ID);
  const line = sqlLine(effects.grants, { group, source, everyone });
  const exceptions = useMemo(
    () =>
      effects.grants
        .ofGroup(group.id, source.id)
        .filter((grant) => grant.scope.kind !== "source")
        .map((grant) => ({ grant, order: scopeOrder(grant.scope, effects.schemaOf) }))
        .sort((a, b) => a.order.localeCompare(b.order))
        .map(({ grant }) => grant),
    [effects, group.id, source.id],
  );
  const goTo = useContext(GoToContext);
  const policyOf = usePolicyWords(tableById, supports);

  const { item, removed } = useAfterRemoval(exceptions);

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
    <li className="perm-group" ref={item}>
      <div
        className="perm-group__head"
        data-grant={dataKey({ groupId: group.id, scope: { kind: "source" } })}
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
                shown={shown === choice ? undefined : sourceChoiceWords(shown)}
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
            onAdd={(next, scope, said) => {
              onChange(next, said);
              // Shown where the list would not draw it; the keyboard stays with the picker's button.
              goTo(grantTarget({ groupId: group.id, scope }), { focus: false });
            }}
            onHeld={(scope) => {
              onSay(heldWords(group.name, effects.placeName(scope)));
              goTo(grantTarget({ groupId: group.id, scope }));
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
      {line === null ? null : <p className="perm-group__note">{line}</p>}
      {exceptions.length > 0 ? (
        <ExceptionList
          group={group}
          exceptions={exceptions}
          keyOf={dataKey}
          wordsOf={(grant) => exceptionWords(effects, policyOf, grant)}
          counted={(total, found) =>
            found === undefined
              ? t("{count} tables and schemas", { count: total })
              : t("{count} of {total} tables and schemas", { count: found, total })
          }
          unmatched={(search) => t("No table or schema matches “{search}”", { search })}
          changed={changed}
          wanted={wanted}
        >
          {(grant, index, onVisit) => (
            <ExceptionRow
              key={dataKey(grant)}
              grant={grant}
              group={group}
              grants={grants}
              effects={effects}
              place={effects.placeName(grant.scope)}
              table={grant.scope.kind === "table" ? tableById.get(grant.scope.tableId) : undefined}
              supports={supports}
              attributes={attributes}
              onVisit={onVisit}
              onChange={onChange}
              onRemove={(next, said) => {
                removed(index);
                onChange(next, said);
              }}
            />
          )}
        </ExceptionList>
      ) : null}
    </li>
  );
}

/**
 * What a grant's row policy says, to search it by, once worked out: with
 * the table's fields where the page holds them, and else as far as the
 * policy tells.
 */
function usePolicyWords(
  tableById: ReadonlyMap<string, TableSummary>,
  supports: FunctionSupport | undefined,
): (grant: DataGrant) => string {
  const queryClient = useQueryClient();
  const functions = useFunctions();
  const timeZone = useReportZone(undefined);
  return useMemo(() => {
    const said = new WeakMap<Expr, { read: TableMetadata | undefined; words: string }>();
    return ({ rowPolicy, scope }) => {
      if (rowPolicy === undefined || scope.kind !== "table") return "";
      const table = tableById.get(scope.tableId);
      const read =
        table &&
        (queryClient.getQueryData<TableMetadata | null>(tableKey(addressOf(table))) ?? undefined);
      const before = said.get(rowPolicy);
      if (before && before.read === read) return before.words;
      const words = policyWords(rowPolicy, read, { functions, supports, timeZone });
      said.set(rowPolicy, { read, words });
      return words;
    };
  }, [queryClient, tableById, functions, supports, timeZone]);
}

/** What an exception's row says, to search it by. */
function exceptionWords(
  effects: EffectContext,
  policyOf: (grant: DataGrant) => string,
  grant: DataGrant,
): ExceptionWords {
  const place = effects.placeName(grant.scope);
  const effect = effectOf(effects, grant, undefined);
  return {
    place,
    all: [
      t("{level} on {place}", { level: dataLevelWords(grant.level), place }),
      effect.kind === "own" ? t("Changes nothing") : "",
      policyOf(grant),
      effectWords(effects, effect, grant)?.text ?? "",
    ].join(" "),
  };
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
  supports,
  attributes,
  onVisit,
  onChange,
  onRemove,
}: {
  grant: DataGrant;
  group: GroupSummary;
  grants: GrantMap<DataGrant>;
  effects: EffectContext;
  place: string;
  table: TableSummary | undefined;
  supports: FunctionSupport | undefined;
  attributes: readonly string[];
  /** Told when the keyboard or a press comes into the row, or into what it opened. */
  onVisit: (event: SyntheticEvent) => void;
  onChange: (next: Map<string, DataGrant>, said: string) => void;
  /** A change that takes this row away. */
  onRemove: (next: Map<string, DataGrant>, said: string) => void;
}) {
  const scope = grant.scope as Exclude<DataScope, { kind: "source" }>;
  // Its fields, for the rows it shows, read as any table's are, once it gives the table.
  const limits = table !== undefined && grant.level !== "none";
  const [entry] = useTables(
    limits ? [{ datasourceId: table.datasourceId, schema: table.schema, table: table.name }] : [],
  );
  const fields = entry && keptRead(entry);
  useUnread(fields?.state === "shown" ? fields.unread : undefined);
  const read = useWhileHeld(fields?.state === "shown" ? (fields.data ?? undefined) : undefined);
  const relation = useMemo(() => (read ? toRelationInfo(read) : undefined), [read]);
  // What it does while it stands: the grants as held, against them without it.
  const effect = effectOf(effects, grant, undefined);
  const same = effect.kind === "own";
  const line = effectLine(effects, effect, grant);
  return (
    <li className="perm-exception" onFocus={onVisit} onPointerDown={onVisit}>
      <div className="perm-exception__head" data-grant={dataKey(grant)}>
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
            onRemove(
              withoutScope(grants, group.id, scope),
              t("{group} follows the wider grant on {place}. Not saved yet.", {
                group: group.name,
                place,
              }),
            )
          }
        />
      </div>
      {!limits ? null : read && relation ? (
        <RowPolicy
          label={t("{group} on {place}", { group: group.name, place })}
          policy={grant.rowPolicy}
          relation={relation}
          fields={read.fields}
          supports={supports}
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
      ) : fields === undefined || fields.state === "pending" ? (
        <Skeleton className="perm-policy" width={160} height={20} />
      ) : fields.state === "lost" ? (
        <p className="perm-policy" role="status">
          {t("Novi could not read {table}.", { table: place })}{" "}
          <Button size="compact" variant="quiet" onClick={fields.retry}>
            {t("Retry")}
          </Button>
        </p>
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
  onHeld,
}: {
  group: GroupSummary;
  source: DatasourceSummary;
  grants: GrantMap<DataGrant>;
  tableWords: (table: TableSummary) => string;
  onKnow: (place: ChosenPlace) => void;
  onAdd: (next: Map<string, DataGrant>, scope: DataScope, said: string) => void;
  /** The place chosen has a grant of the group's by now, someone else's: it is not replaced. */
  onHeld: (scope: DataScope) => void;
}) {
  const [open, setOpen] = useState(false);
  const [place, setPlace] = useState<ChosenPlace | null>(null);
  const [level, setLevel] = useState<DataLevel>("view");
  const [search, setSearch] = useState("");

  const query = { limit: PLACES_PART };
  const schemas = useListParts(
    permissionRoutes.dataSchemas,
    { params: { id: source.id }, query },
    (answer) => answer.schemas,
    { enabled: open, search },
  );
  const tables = useListParts(
    metadataRoutes.tableList,
    { params: { id: source.id }, query },
    (answer) => answer.tables,
    { enabled: open, search },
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
  const name = tableNames(tables.items, { showSchema: true });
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
          description: name(each.table).detail,
          keywords: each.table.name,
          group: t("Tables"),
        },
  );
  const [chosenLabel, setChosenLabel] = useState<string>();
  const choose = (value: string) => {
    const next = places.get(value);
    if (next === undefined) return;
    setChosenLabel(next.kind === "table" ? name(next.table).label : undefined);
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
  const groups = [
    {
      group: t("Schemas"),
      end: listEnd({ list: schemas, failure: t("Schemas could not be listed.") }),
    },
    {
      group: t("Tables"),
      end: listEnd({ list: tables, failure: t("Novi could not read the tables.") }),
    },
  ];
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
          className="ui-list-target ui-list-square"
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
            if (taken.has(scopeKey(scope))) {
              close();
              onHeld(scope);
              return;
            }
            const next = withScopeLevel(grants, group.id, source.id, scope, level);
            onKnow(place);
            onAdd(
              next,
              scope,
              t("{group} {level} on {place}. Not saved yet.", {
                group: group.name,
                level: dataLevelWords(level),
                place:
                  place.kind === "table"
                    ? (chosenLabel ?? tableWords(place.table))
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
            emptyText={t("No table or schema matches.")}
            currentLabel={
              place?.kind === "table"
                ? (chosenLabel ?? tableWords(place.table))
                : place
                  ? t("The {schema} schema", { schema: place.schema.name })
                  : undefined
            }
            onSearch={setSearch}
            groups={groups}
          />
          <Select
            aria-label={t("What {group} may do there", { group: group.name })}
            size="compact"
            value={level}
            onValueChange={(value) => setLevel(value as DataLevel)}
            options={scopeChoices()}
          />
          <div className="perm-condition__actions">
            <Button
              className="ui-list-target ui-list-square"
              type="submit"
              variant="primary"
              size="compact"
              disabled={place === null}
            >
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
