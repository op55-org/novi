import "./browse.css";
import type { DatasourceSummary } from "@novi/core";
import { useQuery } from "@tanstack/react-query";
import { ChevronRight, Database, Table2 } from "lucide-react";
import { useMe } from "../../api/index.ts";
import { Page } from "../../app/shell/Page.tsx";
import { locale, t } from "../../i18n/index.ts";
import {
  ButtonLink,
  EmptyState,
  ErrorState,
  Link,
  Loading,
  PageHeader,
  SkeletonText,
} from "../../ui/index.ts";
import { tablesQuery, useDatasources } from "../questions/metadata.ts";
import { rememberTable } from "../questions/recent.ts";
import { newQuestionSearch, queryableTables } from "../questions/start.ts";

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
      <PageHeader
        title={t("Browse data")}
        description={t(
          "The data you can ask questions about. Open a table to see its rows and start a question.",
        )}
      />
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
          icon={<Database />}
          title={t("No data sources yet")}
          description={
            me.isAdmin
              ? t("Connect a database and Novi lists its tables here, ready to ask about.")
              : t(
                  "An administrator connects databases and decides who may use them. Ask one to add the data you need.",
                )
          }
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
        <div className="browse">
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
  const tables = useQuery({ ...tablesQuery(source.id), enabled: source.access.canQuery });
  const listed = queryableTables(tables.data?.tables ?? []);
  const headingId = `browse-${source.id}`;
  return (
    <section className="browse__source" aria-labelledby={headingId}>
      <header className="browse__source-header">
        <Database aria-hidden />
        <div>
          <h2 id={headingId}>{source.name}</h2>
          {source.description ? <p>{source.description}</p> : null}
        </div>
      </header>
      {!source.access.canQuery ? (
        <p className="browse__note">
          {t(
            "You can see saved questions on this data, but not build new ones. An administrator can give one of your groups more access.",
          )}
        </p>
      ) : tables.isPending ? (
        <Loading label={t("Loading tables")}>
          <SkeletonText lines={3} />
        </Loading>
      ) : tables.isError ? (
        <ErrorState
          size="compact"
          title={t("Novi could not list this data source's tables")}
          error={tables.error}
          onRetry={() => void tables.refetch()}
          headingLevel={3}
        />
      ) : listed.length === 0 ? (
        <p className="browse__note">
          {source.sync.status === "pending" || source.sync.status === "running"
            ? t("Novi is reading this data source's tables. They appear here when it is done.")
            : t("No tables you can ask about here.")}
        </p>
      ) : (
        <ul className="browse__tables">
          {listed.map((table) => (
            <li key={`${table.schema ?? ""}.${table.name}`}>
              <Link
                className="browse__table"
                data-quiet=""
                to="/question/new"
                search={newQuestionSearch(source.id, table)}
                onClick={() =>
                  rememberTable({
                    datasourceId: source.id,
                    schema: table.schema,
                    table: table.name,
                  })
                }
              >
                <Table2 aria-hidden />
                <span className="browse__table-text">
                  <span className="browse__table-name">{table.displayName}</span>
                  {table.description ? (
                    <span className="browse__table-description">{table.description}</span>
                  ) : null}
                </span>
                {table.rowEstimate !== null ? (
                  <span className="browse__table-rows">
                    {t("About {rows} rows", { rows: rowFormat().format(table.rowEstimate) })}
                  </span>
                ) : null}
                <ChevronRight aria-hidden className="browse__table-go" />
              </Link>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
