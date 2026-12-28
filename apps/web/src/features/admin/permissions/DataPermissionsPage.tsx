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
  type TableMetadata,
  type TableSummary,
  toRelationInfo,
  userRoutes,
  widerLevel,
} from "@novi/core";
import { type FunctionSupport, functionSupport, tableNames } from "@novi/query";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useNavigate, useSearch } from "@tanstack/react-router";
import { Plus, UserSearch, X } from "lucide-react";
import {
  type ReactNode,
  type SyntheticEvent,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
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
  listEnd,
  matches,
  Notice,
  PART,
  Popover,
  PopoverContent,
  PopoverTrigger,
  Select,
  Skeleton,
  useShownPart,
} from "../../../ui/index.ts";
import { useReportZone } from "../../filters/index.ts";
import { ListSkeleton, SearchField } from "../people/PeoplePage.tsx";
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
import { PermissionsScreen } from "./PermissionsScreen.tsx";
import { policyWords, RowPolicy } from "./RowPolicy.tsx";
import { shownChoice, sqlLine } from "./sql.ts";
import { UploadPermissions } from "./UploadPermissions.tsx";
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
  const kept = keptRead(sources);
  const list = sources.data?.datasources ?? [];
  const chosen = list.find((source) => source.id === search.source) ?? list[0];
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
  const draft = useGrantDraft<DataGrant, DataPermissions>({
    initial,
    queryKey: apiQuery(permissionRoutes.data, { params: { id: source.id } }).queryKey,
    keyOf: dataKey,
    read: (signal) => call(permissionRoutes.data, { params: { id: source.id } }, { signal }),
    replace: (body) => call(permissionRoutes.replaceData, { params: { id: source.id }, body }),
  });
  const [announcement, setAnnouncement] = useState("");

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
  const name = useMemo(
    () => tableNames([...tableById.values()], { showSchema: initial.schemaCount > 1 }),
    [tableById, initial.schemaCount],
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
      overlaps: initial.overlaps,
      schemaOf: (tableId) => tableById.get(tableId)?.schema ?? null,
      groupName: groupNames(initial.groups),
      placeName: (scope) => {
        if (scope.kind === "source") return source.name;
        if (scope.kind === "schema") return t("the {schema} schema", { schema: scope.schema });
        const table = tableById.get(scope.tableId);
        return table ? name(table).label : t("a removed table");
      },
    };
  }, [draft.held, changes, source.id, source.name, places, tableById, name, initial]);
  const { schemaOf, groupName, placeName } = effects;
  const changed = useMemo(() => new Set(changes.map((change) => change.key)), [changes]);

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
      return changeLine(effects, effectOf(effects, grant, change.before), grant, said);
    });

  const update = (next: Map<string, DataGrant>, said: string) => {
    draft.change(next);
    setAnnouncement(said);
  };

  return (
    <GrantsEditor
      draft={draft}
      groups={initial.groups}
      label={t("Groups on {source}", { source: source.name })}
      subject={t("the permissions on {source}", { source: source.name })}
      changes={changeWords}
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
        />
      )}
    </GrantsEditor>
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

  const item = useRef<HTMLLIElement>(null);
  // The place in the list of a row just removed, whose button had the keyboard.
  const removed = useRef<number | null>(null);
  useEffect(() => {
    if (removed.current === null || !item.current) return;
    const at = removed.current;
    removed.current = null;
    const left = item.current.querySelectorAll<HTMLElement>(".perm-exception__head > .ui-button");
    const next =
      left[Math.min(at, left.length - 1)] ??
      item.current.querySelector<HTMLElement>(".perm-differs input") ??
      item.current.querySelector<HTMLElement>(".perm-group__actions button");
    next?.focus();
  }, [exceptions]);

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
              goTo({ groupId: group.id, scope }, { focus: false });
            }}
            onHeld={(scope) => goTo({ groupId: group.id, scope })}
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
          changed={changed}
          effects={effects}
          policyOf={policyOf}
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
                removed.current = index;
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

/** What an exception's row says, to search it by: its place, and everything with it. */
function exceptionWords(
  effects: EffectContext,
  policyOf: (grant: DataGrant) => string,
  grant: DataGrant,
) {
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

/** What a search finds in a group's exceptions, by their keys. */
interface Found {
  search: string;
  /** The list it was looked for in. */
  exceptions: readonly DataGrant[];
  /** Those whose place it names, listed first, and those that say it otherwise. */
  named: ReadonlySet<string>;
  other: ReadonlySet<string>;
  /** Those it found before the grants changed, and finds no longer. */
  past: ReadonlySet<string>;
}

const NOTHING_FOUND = {
  named: new Set<string>(),
  other: new Set<string>(),
  past: new Set<string>(),
};

/**
 * A group's exceptions, a part at a time: a group may have one on each of
 * thousands of tables. A list longer than one part has a search over all of
 * them, by what their rows say now. One it found that no longer says it
 * stays only while its change is not saved, or the keyboard is in it.
 * `wanted` is drawn wherever it is, by a search for its place where it is
 * not drawn.
 */
function ExceptionList({
  group,
  exceptions,
  changed,
  effects,
  policyOf,
  wanted,
  children,
}: {
  group: GroupSummary;
  exceptions: readonly DataGrant[];
  changed: ReadonlySet<string>;
  effects: EffectContext;
  policyOf: (grant: DataGrant) => string;
  wanted: WantedGrant | null;
  children: (
    grant: DataGrant,
    index: number,
    onVisit: (event: SyntheticEvent) => void,
  ) => ReactNode;
}) {
  const box = useRef<HTMLDivElement>(null);
  const [state, setState] = useState<Found>(() => ({ search: "", exceptions, ...NOTHING_FOUND }));
  const [editing, held] = useRowInUse(exceptions.length > PART);
  const find = (search: string, before?: Found): Found => {
    const named = new Set<string>();
    const other = new Set<string>();
    if (search.trim() !== "") {
      for (const grant of exceptions) {
        const words = exceptionWords(effects, policyOf, grant);
        if (matches(words.place, search)) named.add(dataKey(grant));
        else if (matches(words.all, search)) other.add(dataKey(grant));
      }
    }
    const past = new Set(before ? [...before.named, ...before.other, ...before.past] : []);
    for (const key of [...named, ...other]) past.delete(key);
    return { search, exceptions, named, other, past };
  };
  /** The rows of what was found, as the grants are now. */
  const rowsOf = ({ search, named, other, past }: Found): readonly DataGrant[] => {
    if (search.trim() === "") return exceptions;
    const kept = (key: string) => past.has(key) && (changed.has(key) || key === editing);
    return [
      ...exceptions.filter((grant) => named.has(dataKey(grant))),
      ...exceptions.filter((grant) => other.has(dataKey(grant)) || kept(dataKey(grant))),
    ];
  };

  let found = state;
  if (state.exceptions !== exceptions) {
    found = find(state.search, state);
    setState(found);
  }
  const rows = useMemo(() => rowsOf(found), [found, exceptions, changed, editing]);
  const part = useShownPart(rows, found.search);
  // The row in use stays drawn where others came before it meanwhile.
  const behind = rows.slice(part.shown.length).find((grant) => dataKey(grant) === editing);
  const drawn = behind ? [...part.shown, behind] : part.shown;
  const [went, setWent] = useState<WantedGrant | null>(null);
  if (wanted !== went) {
    setWent(wanted);
    const at = (list: readonly DataGrant[]) =>
      list.findIndex((grant) => dataKey(grant) === wanted?.target);
    const grant = exceptions[at(exceptions)];
    if (grant && at(part.shown) === -1) {
      const next = find(effects.placeName(grant.scope));
      setState(next);
      part.reach(at(rowsOf(next)), next.search);
    }
  }
  // Once here the search stays, so clearing it in a list grown short leaves the keyboard in it.
  const [long, setLong] = useState(false);
  if (exceptions.length > PART && !long) setLong(true);
  const total = exceptions.length;
  return (
    <div className="perm-differs" ref={box}>
      {long ? (
        <SearchField
          value={found.search}
          onChange={(search) => setState(find(search))}
          label={t("Search {group}'s different access", { group: group.name })}
          count={
            found.search.trim() === ""
              ? t("{count} tables and schemas", { count: total })
              : t("{count} of {total} tables and schemas", { count: rows.length, total })
          }
        />
      ) : null}
      {rows.length === 0 ? (
        <EmptyState
          title={t("No table or schema matches “{search}”", { search: found.search.trim() })}
          action={
            <Button
              onClick={() => {
                setState(find(""));
                // The button goes with the words, and would take the focus with it.
                box.current?.querySelector("input")?.focus();
              }}
            >
              {t("Clear the search")}
            </Button>
          }
          size="compact"
        />
      ) : (
        <ul
          className="perm-exceptions"
          aria-label={t("Where {group}'s access differs", { group: group.name })}
        >
          {drawn.map((grant, index) => children(grant, index, held(dataKey(grant))))}
        </ul>
      )}
      {total > PART ? (
        <LoadMore
          hasMore={part.hasMore}
          onMore={part.more}
          onlyPressed
          status={
            rows.length > PART
              ? t("Showing {count} of {total}", { count: drawn.length, total: rows.length })
              : undefined
          }
        />
      ) : null}
    </div>
  );
}

/**
 * The key of the row the keyboard is in, or in something the row opened,
 * and what each row is given to say so. It is kept while the window itself
 * has no focus, so what is being typed there is not lost, and until the
 * keyboard or a press is elsewhere on the page. Told only of a list that is
 * `long`: every row of a short one is drawn whatever is done.
 */
function useRowInUse(
  long: boolean,
): [string | null, (key: string) => (event: SyntheticEvent) => void] {
  const [key, setKey] = useState<string | null>(null);
  const inRow = useRef<Event | null>(null);
  useEffect(() => {
    if (key === null) return;
    // Rows hear it first: what a row opened is outside it in the page, not in React.
    const moved = (event: Event) => {
      if (inRow.current !== event) setKey(null);
    };
    document.addEventListener("focusin", moved);
    document.addEventListener("pointerdown", moved);
    return () => {
      document.removeEventListener("focusin", moved);
      document.removeEventListener("pointerdown", moved);
    };
  }, [key]);
  return [
    key,
    (row) => (event) => {
      if (!long) return;
      inRow.current = event.nativeEvent;
      setKey(row);
    },
  ];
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
  /** The keyboard came to the row, or to something it opened. */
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
  const read = entry?.data ?? undefined;
  const relation = useMemo(() => (read ? toRelationInfo(read) : undefined), [read]);
  // What it does while it stands: the grants as held, against them without it.
  const effect = effectOf(effects, grant, undefined);
  const same = effect.kind === "own";
  const line = effectLine(effects, effect, grant);
  return (
    <li className="perm-exception" onFocus={onVisit} onPointerDown={onVisit}>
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
