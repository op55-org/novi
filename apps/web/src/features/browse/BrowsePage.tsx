import "./browse.css";
import { type DatasourceSummary, metadataRoutes } from "@novi/core";
import { tableNames } from "@novi/query";
import { useListParts, useMe } from "../../api/index.ts";
import { Page } from "../../app/shell/Page.tsx";
import { locale, t } from "../../i18n/index.ts";
import {
  ButtonLink,
  EmptyState,
  ErrorState,
  Link,
  LinkList,
  LinkListItem,
  Loading,
  LoadMore,
  listEnd,
  PageHeader,
  SkeletonText,
  useListPlace,
} from "../../ui/index.ts";
import { useDatasources } from "../questions/metadata.ts";
import { rememberTable } from "../questions/recent.ts";
import { buildsQuestions, newQuestionSearch } from "../questions/start.ts";

/**
 * Browse data: each data source the person may use, and its tables with
 * what they hold and roughly how many rows. A table opens as a new
 * question on it. Nothing here counts rows: the numbers are the engine's
 * own estimates, read when the data source was synced.
 */
export function BrowsePage() {
  const me = useMe();
  const keep = useListPlace();
  const at = ({ target, currentTarget }: { target: EventTarget; currentTarget: Element }) => {
    if (target instanceof Element) keep(target.closest("a"), currentTarget);
  };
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
        // biome-ignore lint/a11y/noStaticElementInteractions: tracks the focused or hovered link without adding another control.
        <div className="browse" onMouseMove={at} onFocus={at}>
          {sources.map((source) => (
            <Source key={source.id} source={source} />
          ))}
        </div>
      )}
    </Page>
  );
}

const rowFormat = () =>
  new Intl.NumberFormat(locale(), { notation: "compact", maximumFractionDigits: 1 });

function Source({ source }: { source: DatasourceSummary }) {
  // The tables the person may build on, a part at a time; one may hold none while more remain.
  const tables = useListParts(
    metadataRoutes.tableList,
    { params: { id: source.id }, query: { buildable: "true" } },
    (answer) => answer.tables,
    { enabled: buildsQuestions(source) },
  );
  const listed = tables.items;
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
      ) : !buildsQuestions(source) ? (
        <p className="browse__note">{handWrittenOnly(source)}</p>
      ) : tables.isPending ? (
        <Loading label={t("Loading tables")}>
          <SkeletonText lines={3} />
        </Loading>
      ) : tables.firstError ? (
        listEnd({ list: tables, failure: t("Novi could not list this data source's tables") })
      ) : listed.length === 0 ? (
        <p className="browse__note">
          {source.sync.status === "pending" || source.sync.status === "running"
            ? t("Reading its tables…")
            : t("No tables you can ask about here.")}
        </p>
      ) : (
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
      )}
      {buildsQuestions(source) && listed.length > 0 ? (
        <LoadMore boundary={tables.boundary} />
      ) : null}
    </section>
  );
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
