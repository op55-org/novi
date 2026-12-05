import "./dataModel.css";
import { useQuery } from "@tanstack/react-query";
import { useNavigate, useParams } from "@tanstack/react-router";
import { Database, Table2 } from "lucide-react";
import { t } from "../../../i18n/index.ts";
import {
  ButtonLink,
  EmptyState,
  ErrorState,
  Link,
  Loading,
  PageHeader,
  Select,
  Skeleton,
  SkeletonText,
} from "../../../ui/index.ts";
import {
  AdminDataPage,
  DataNoAccess,
  datasourceQuery,
  datasourcesQuery,
  isForbidden,
  isNotFound,
  isSyncing,
  SyncSummary,
  tablesQuery,
  useSyncEnd,
} from "../datasources/index.ts";
import { TableDetail } from "./TableDetail.tsx";
import { TableList } from "./TableList.tsx";

/** What the data model is for, under every page's title. */
function about(): string {
  return t(
    "Name tables and fields the way people talk, say what fields mean, and tidy away what nobody needs. Sync never overwrites what you change here: changed values are marked Edited, and Put back returns one to what sync found.",
  );
}

/** The data model's first page: which data source to describe. */
export function DataModelSourcesPage() {
  const sources = useQuery(datasourcesQuery());
  return (
    <AdminDataPage title={t("Data model")} crumbs={[t("Data model")]}>
      <PageHeader title={t("Data model")} description={about()} />
      {sources.isPending ? (
        <Loading label={t("Loading data sources")}>
          <div className="dm-sources">
            {Array.from({ length: 3 }, (_, index) => (
              <Skeleton key={index} height={72} radius="card" />
            ))}
          </div>
        </Loading>
      ) : sources.isError ? (
        isForbidden(sources.error) ? (
          <DataNoAccess />
        ) : (
          <ErrorState
            title={t("Novi could not load the data sources")}
            error={sources.error}
            onRetry={() => void sources.refetch()}
            retrying={sources.isRefetching}
          />
        )
      ) : sources.data.datasources.length === 0 ? (
        <EmptyState
          icon={<Database />}
          title={t("No data sources yet")}
          description={t("Connect a database first; then describe its tables here.")}
          action={
            <ButtonLink to="/admin/datasources/new" search={{}} variant="primary">
              {t("Add a data source")}
            </ButtonLink>
          }
        />
      ) : (
        <ul className="dm-sources" aria-label={t("Data sources")}>
          {sources.data.datasources.map((source) => (
            <li key={source.id}>
              <Link
                to="/admin/data-model/$datasourceId"
                params={{ datasourceId: source.id }}
                className="dm-source"
                quiet
              >
                <span className="dm-source__name">
                  <Database aria-hidden />
                  {source.name}
                </span>
                <span className="dm-source__meta">
                  {source.engineName}
                  {source.tableCount === undefined
                    ? null
                    : ` · ${t("{count} tables", { count: source.tableCount })}`}
                </span>
                <SyncSummary sync={source.sync} />
              </Link>
            </li>
          ))}
        </ul>
      )}
    </AdminDataPage>
  );
}

/** One source's tables, and the chosen table beside them. */
export function DataModelPage() {
  const { datasourceId = "", tableId }: { datasourceId?: string; tableId?: string } = useParams({
    strict: false,
  });
  const navigate = useNavigate();
  const source = useQuery(datasourceQuery(datasourceId));
  const sources = useQuery(datasourcesQuery());
  const tables = useQuery(tablesQuery(datasourceId));
  useSyncEnd(datasourceId, source.data?.sync);

  const name = source.data?.name ?? t("Data source");
  const crumbs = [
    <Link key="model" to="/admin/data-model" quiet>
      {t("Data model")}
    </Link>,
    name,
  ];
  const error = source.error ?? tables.error;

  const header = (
    <PageHeader
      title={name}
      description={about()}
      actions={
        sources.data && sources.data.datasources.length > 1 ? (
          <Select
            aria-label={t("Data source")}
            value={datasourceId}
            onValueChange={(id) =>
              void navigate({ to: "/admin/data-model/$datasourceId", params: { datasourceId: id } })
            }
            options={sources.data.datasources.map((candidate) => ({
              value: candidate.id,
              label: candidate.name,
            }))}
          />
        ) : undefined
      }
    />
  );

  if (error) {
    return (
      <AdminDataPage title={name} crumbs={crumbs}>
        {isForbidden(error) ? (
          <DataNoAccess />
        ) : isNotFound(error) ? (
          <EmptyState
            icon={<Database />}
            title={t("This data source does not exist")}
            description={t("It may have been removed, or the link is mistyped.")}
            action={
              <ButtonLink to="/admin/data-model" variant="primary">
                {t("Choose a data source")}
              </ButtonLink>
            }
            headingLevel={1}
          />
        ) : (
          <ErrorState
            title={t("Novi could not load this data source's tables")}
            error={error}
            onRetry={() => {
              void source.refetch();
              void tables.refetch();
            }}
            retrying={source.isRefetching || tables.isRefetching}
            headingLevel={1}
          />
        )}
      </AdminDataPage>
    );
  }

  if (source.data === undefined || tables.data === undefined) {
    return (
      <AdminDataPage title={name} crumbs={crumbs} width="full">
        <Loading label={t("Loading tables")}>
          <Skeleton width={240} height={28} />
          <div className="dm-layout dm-layout--loading">
            <div className="dm-list">
              <Skeleton height={32} radius="control" />
              {Array.from({ length: 6 }, (_, index) => (
                <Skeleton key={index} height={56} />
              ))}
            </div>
            <div>
              <Skeleton width={280} height={28} />
              <div className="ds-gap" />
              <SkeletonText lines={8} />
            </div>
          </div>
        </Loading>
      </AdminDataPage>
    );
  }

  const detail = source.data;
  const list = tables.data.tables;
  const grouped =
    detail.capabilities?.schemas === true || list.some((table) => table.schema !== null);
  const table =
    tableId === undefined ? undefined : list.find((candidate) => candidate.id === tableId);

  return (
    <AdminDataPage
      title={table ? `${table.displayName} · ${name}` : name}
      crumbs={crumbs}
      width="full"
    >
      {header}
      {list.length === 0 ? (
        <EmptyState
          icon={<Table2 />}
          title={isSyncing(detail.sync) ? t("Sync is reading the tables") : t("No tables yet")}
          description={
            isSyncing(detail.sync)
              ? t("They appear here when the sync ends. This page follows it.")
              : detail.sync.status === "failed"
                ? t("The last sync failed: {reason}", {
                    reason: detail.sync.lastError ?? t("the server did not say why."),
                  })
                : t(
                    "Sync found no tables this account may read. Check the account's grants in the database, then sync again.",
                  )
          }
          action={
            <ButtonLink to="/admin/datasources/$id" params={{ id: datasourceId }}>
              {t("Open its settings")}
            </ButtonLink>
          }
        />
      ) : (
        <div className="dm-layout" data-has-table={tableId === undefined ? undefined : ""}>
          <TableList
            datasourceId={datasourceId}
            tables={list}
            grouped={grouped}
            selectedId={tableId}
          />
          <div className="dm-detail">
            {table ? (
              <TableDetail key={table.id} datasourceId={datasourceId} table={table} tables={list} />
            ) : tableId !== undefined ? (
              <EmptyState
                icon={<Table2 />}
                size="compact"
                title={t("This table is not here")}
                description={t("It may have been removed from the database since the last sync.")}
              />
            ) : (
              <EmptyState
                icon={<Table2 />}
                size="compact"
                title={t("Choose a table")}
                description={t("Its name, description, and fields open here.")}
              />
            )}
          </div>
        </div>
      )}
    </AdminDataPage>
  );
}
