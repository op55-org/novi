import "./browse.css";
import {
  type DatasourceSummary,
  metadataRoutes,
  type RouteResponse,
  type TableSummary,
} from "@novi/core";
import { tableNames } from "@novi/query";
import { Search, X } from "lucide-react";
import { useState } from "react";
import { type ListParts, searchWords, useListsParts, useMe } from "../../api/index.ts";
import { Page } from "../../app/shell/Page.tsx";
import { locale, t } from "../../i18n/index.ts";
import {
  ButtonLink,
  EmptyState,
  ErrorState,
  IconButton,
  Link,
  LinkList,
  LinkListItem,
  Loading,
  LoadMore,
  listEnd,
  PageHeader,
  SkeletonText,
  TextField,
  useListPlace,
} from "../../ui/index.ts";
import { useDatasources } from "../questions/metadata.ts";
import { rememberTable } from "../questions/recent.ts";
import { buildsQuestions, newQuestionSearch } from "../questions/start.ts";

type Tables = ListParts<TableSummary, RouteResponse<typeof metadataRoutes.tableList>>;

/**
 * Browse data: each data source the person may use, and its tables with
 * what they hold and roughly how many rows. A table opens as a new
 * question on it. Nothing here counts rows: the numbers are the engine's
 * own estimates, read when the data source was synced.
 */
export function BrowsePage() {
  const me = useMe();
  const datasources = useDatasources();
  const sources = datasources.data?.datasources ?? [];
  return (
    <Page title={t("Browse data")}>
      <PageHeader title={t("Browse data")} />
      {datasources.isPending ? (
        <Loading label={t("Loading your data")}>
          <SkeletonText lines={6} />
        </Loading>
      ) : datasources.isError ? (
        <ErrorState
          title={t("Novi could not list your data")}
          error={datasources.error}
          onRetry={() => void datasources.refetch()}
          headingLevel={2}
        />
      ) : sources.length === 0 ? (
        <EmptyState
          title={t("No data sources yet")}
          description={me.isAdmin ? undefined : t("An administrator can give you access to data.")}
          action={
            me.isAdmin ? (
              <ButtonLink to="/admin/datasources" variant="primary">
                {t("Add a data source")}
              </ButtonLink>
            ) : null
          }
          headingLevel={2}
        />
      ) : (
        <Sources sources={sources} />
      )}
    </Page>
  );
}

/**
 * The sources over their tables, with a search of every source's tables by
 * name. While words are in the field, only the sources with a table to
 * show for them, or whose answer failed, are listed; when none is, a
 * source whose tables were not all read is named, since the table may be
 * in it.
 */
function Sources({ sources }: { sources: readonly DatasourceSummary[] }) {
  const keep = useListPlace();
  const at = ({ target, currentTarget }: { target: EventTarget; currentTarget: Element }) => {
    if (target instanceof Element) keep(target.closest("a"), currentTarget);
  };
  const [search, setSearch] = useState("");
  const words = searchWords(search);
  const building = sources.filter(buildsQuestions);
  // The tables the person may build on, a part at a time; one may hold none while more remain.
  const lists = useListsParts(
    metadataRoutes.tableList,
    building.map((source) => ({
      params: { id: source.id },
      query: { buildable: "true" as const },
    })),
    (answer) => answer.tables,
    { search },
  );
  const tablesOf = new Map(building.map((source, index) => [source.id, lists[index]]));
  const shown = words
    ? building.filter((source) => {
        const tables = tablesOf.get(source.id);
        return tables && (tables.items.length > 0 || tables.firstError !== null);
      })
    : sources;
  const looking = words !== "" && lists.some((tables) => tables.isPending);
  const unread = building.filter(({ sync }) => mayMissTables(sync)).map((source) => source.name);
  return (
    <>
      {building.length > 0 ? (
        <div className="browse__search">
          <TextField
            className="ui-list-search"
            type="search"
            icon={<Search />}
            value={search}
            onChange={(event) => setSearch(event.target.value)}
            aria-label={t("Search tables")}
            placeholder={t("Search tables")}
            end={
              search ? (
                <IconButton
                  size="compact"
                  variant="quiet"
                  label={t("Clear the search")}
                  icon={<X />}
                  onClick={() => setSearch("")}
                />
              ) : undefined
            }
          />
        </div>
      ) : null}
      {/* biome-ignore lint/a11y/noStaticElementInteractions: tracks the focused or hovered link without adding another control. */}
      <div className="browse" onMouseMove={at} onFocus={at}>
        {shown.map((source) => (
          <Source key={source.id} source={source} tables={tablesOf.get(source.id)} />
        ))}
        {looking ? (
          <Loading label={t("Loading tables")}>
            <SkeletonText lines={3} />
          </Loading>
        ) : null}
      </div>
      <div role="status">
        {words !== "" && !looking && shown.length === 0 ? (
          <p className="browse__note">
            {t("No table matches “{query}”.", { query: words })}
            {unread.length > 0
              ? ` ${t("The list is incomplete: Novi has not read all of {sources}.", {
                  sources: new Intl.ListFormat(locale(), { type: "conjunction" }).format(unread),
                })}`
              : null}
          </p>
        ) : null}
      </div>
    </>
  );
}

/**
 * Whether a source may have tables Novi has not read: its last sync did not
 * read them all, or its first has not ended. One being read again after a
 * sync that did has the tables of that one.
 */
function mayMissTables({ status, lastSyncedAt }: DatasourceSummary["sync"]): boolean {
  return status === "pending" || status === "running" ? lastSyncedAt === null : status !== "ok";
}

const rowFormat = () =>
  new Intl.NumberFormat(locale(), { notation: "compact", maximumFractionDigits: 1 });

/** One source over its tables; `tables` is absent where no question can be built on it. */
function Source({ source, tables }: { source: DatasourceSummary; tables: Tables | undefined }) {
  const listed = tables?.items ?? [];
  const name = tableNames(listed);
  const headingId = `browse-${source.id}`;
  return (
    <section className="browse__source" aria-labelledby={headingId}>
      <header className="browse__source-header">
        <h2 id={headingId}>{source.name}</h2>
        {source.description ? <p>{source.description}</p> : null}
      </header>
      {!source.access.canQuery ? (
        <p className="browse__note">
          {t(
            "You can see saved questions on this data but not build new ones. An administrator can change that.",
          )}
        </p>
      ) : !tables ? (
        <p className="browse__note">{handWrittenOnly(source)}</p>
      ) : tables.isPending ? (
        <Loading label={t("Loading tables")}>
          <SkeletonText lines={3} />
        </Loading>
      ) : tables.firstError ? (
        listEnd({ list: tables, failure: t("Novi could not list this data source's tables") })
      ) : (
        <SyncNote source={source} empty={listed.length === 0} />
      )}
      {listed.length > 0 ? (
        <LinkList label={t("Tables in {source}", { source: source.name })}>
          {listed.map((table) => (
            <LinkListItem
              key={table.id}
              link={
                <Link
                  to="/question/new"
                  search={newQuestionSearch(source.id, table)}
                  quiet
                  onClick={() =>
                    rememberTable({
                      datasourceId: source.id,
                      schema: table.schema,
                      table: table.name,
                    })
                  }
                />
              }
              action={
                table.canManageUpload ? (
                  <ButtonLink
                    variant="quiet"
                    to="/upload"
                    search={{ table: table.id }}
                    aria-label={t("Manage {name}", { name: table.displayName })}
                  >
                    {t("Manage")}
                  </ButtonLink>
                ) : null
              }
              name={name(table).label}
              description={table.description ?? undefined}
              meta={
                table.rowEstimate === null
                  ? undefined
                  : t("About {rows} rows", { rows: rowFormat().format(table.rowEstimate) })
              }
            />
          ))}
        </LinkList>
      ) : null}
      {tables && listed.length > 0 ? <LoadMore boundary={tables.boundary} /> : null}
    </section>
  );
}

/**
 * What a source questions can be built on says of its tables, in one line.
 * Where it shows none (`empty`): they are being read, a sync could not read
 * them, or none is the person's to ask about. Where it shows some: only
 * that a sync did not read them all, so one may be missing. Whoever may
 * mend a failed sync is led to the source's page, which says what went
 * wrong.
 */
function SyncNote({ source, empty }: { source: DatasourceSummary; empty: boolean }) {
  const me = useMe();
  switch (source.sync.status) {
    case "pending":
    case "running":
      return empty ? <p className="browse__note">{t("Reading its tables…")}</p> : null;
    case "ok":
      return empty ? (
        <p className="browse__note">{t("No tables you can ask about here.")}</p>
      ) : null;
    case "incomplete":
    case "unfinished":
    case "failed": {
      const manages = me.isAdmin || me.can.manageDataSources;
      return (
        <p className="browse__note">
          {source.sync.status !== "failed"
            ? t("Novi has not read all of this data source's tables.")
            : empty
              ? t("Novi could not read this data source's tables.")
              : t("Its last sync failed, so new tables may be missing.")}
          {manages ? (
            <>
              {" "}
              <Link to="/admin/datasources/$id" params={{ id: source.id }}>
                {t("See why, and sync it again")}
              </Link>
            </>
          ) : empty ? (
            ` ${t("An administrator can sync it again.")}`
          ) : null}
        </p>
      );
    }
  }
}

/**
 * Why a source the person may query offers no tables to build on: its
 * engine takes only questions written by hand, in the languages the server
 * names, or its engine is not available on this server.
 */
function handWrittenOnly(source: DatasourceSummary): string {
  const names = source.languages?.map((language) => language.displayName) ?? [];
  if (names.length === 0) return t("Questions cannot be built on this data on this server.");
  return t("Questions on this data are written by hand, in {languages}.", {
    languages: new Intl.ListFormat(locale(), { type: "disjunction" }).format(names),
  });
}
