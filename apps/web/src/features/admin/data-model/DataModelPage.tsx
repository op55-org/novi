import "./dataModel.css";
import { metadataRoutes } from "@novi/core";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Outlet, useNavigate, useParams } from "@tanstack/react-router";
import { useState } from "react";
import {
  addressOf,
  allUnread,
  failedReads,
  keptRead,
  tableByIdQuery,
  useListParts,
  useTables,
} from "../../../api/index.ts";
import { t } from "../../../i18n/index.ts";
import {
  ButtonLink,
  EmptyState,
  ErrorState,
  Link,
  LinkList,
  LinkListItem,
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
  isFollowing,
  isForbidden,
  isNotFound,
  SyncSummary,
  useSyncEnd,
} from "../datasources/index.ts";

import { ModelSavesProvider } from "./saves.tsx";
import { TableDetail } from "./TableDetail.tsx";
import { TableList } from "./TableList.tsx";

/** The data model's first page: which data source to describe. */
export function DataModelSourcesPage() {
  const sources = useQuery(datasourcesQuery());
  const kept = keptRead(sources);
  return (
    <AdminDataPage title={t("Data model")} crumbs={[t("Data model")]} unread={kept.unread}>
      <PageHeader title={t("Data model")} />
      {kept.state === "pending" ? (
        <Loading label={t("Loading data sources")}>
          <div className="app-list-skeleton dm-sources">
            {Array.from({ length: 3 }, (_, index) => (
              <div key={index}>
                <Skeleton width={160} />
              </div>
            ))}
          </div>
        </Loading>
      ) : kept.state === "lost" ? (
        isForbidden(kept.error) ? (
          <DataNoAccess />
        ) : (
          <ErrorState
            title={t("Novi could not load the data sources")}
            error={kept.error}
            onRetry={kept.retry}
            retrying={kept.retrying}
          />
        )
      ) : kept.data.datasources.length === 0 ? (
        <EmptyState
          title={t("No data sources yet")}
          action={
            <ButtonLink to="/admin/datasources/new" search={{}} variant="primary">
              {t("Add a data source")}
            </ButtonLink>
          }
        />
      ) : (
        <LinkList label={t("Data sources")} className="dm-sources">
          {kept.data.datasources.map((source) => (
            <LinkListItem
              key={source.id}
              link={
                <Link
                  to="/admin/data-model/$datasourceId"
                  params={{ datasourceId: source.id }}
                  quiet
                />
              }
              name={source.name}
              description={
                source.tableCount === undefined
                  ? source.engineName
                  : `${source.engineName} · ${t("{count} tables", { count: source.tableCount })}`
              }
              meta={<SyncSummary sync={source.sync} />}
            />
          ))}
        </LinkList>
      )}
    </AdminDataPage>
  );
}

/**
 * One source's data model, around its pages: its saves outlive the table
 * shown and the rows opened.
 */
export function DataModelSource() {
  const { datasourceId = "" }: { datasourceId?: string } = useParams({ strict: false });
  return (
    <ModelSavesProvider key={datasourceId} datasourceId={datasourceId}>
      <Outlet />
    </ModelSavesProvider>
  );
}

/** How many tables a part of the list holds. */
const TABLES_PART = 100;

/** One source's tables, and the chosen table beside them. */
export function DataModelPage() {
  const { datasourceId = "", tableId }: { datasourceId?: string; tableId?: string } = useParams({
    strict: false,
  });
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const source = useQuery(datasourceQuery(datasourceId));
  const sources = useQuery(datasourcesQuery());
  // The tables a part at a time, searched on the server for what is typed.
  const [typed, setSearch] = useState<string>();
  const search = typed ?? "";

  const tables = useListParts(
    metadataRoutes.tableList,
    {
      params: { id: datasourceId },
      query: { limit: TABLES_PART, checkKeys: "true" },
    },
    (answer) => answer.tables,
    { search, keep: true },
  );
  // The table chosen, read by its id into its entry, and shown from there as saves change it.
  const opened = useQuery({
    ...tableByIdQuery(queryClient, tableId ?? "", datasourceId),
    enabled: tableId !== undefined,
  });
  const [entry] = useTables(opened.data ? [addressOf(opened.data)] : []);
  const table = tableId === undefined ? undefined : (entry?.data ?? undefined);
  useSyncEnd(datasourceId, source.data?.sync);

  const name = source.data?.name ?? t("Data source");
  const crumbs = [
    <Link key="model" to="/admin/data-model" quiet>
      {t("Data model")}
    </Link>,
    name,
  ];
  // A list that fails once a search is typed says so in its own place, with the page around it.
  const firstRead = tableId === undefined && typed === undefined && tables.items.length === 0;
  const kept = keptRead(source);
  const failure = failedReads([
    kept.state === "lost" ? source : undefined,
    firstRead
      ? { error: tables.firstError, isFetching: tables.refetching, refetch: tables.refetch }
      : undefined,
  ]);
  const error = failure.error;

  const header = (
    <PageHeader
      title={name}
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
            onRetry={failure.retry}
            retrying={source.isRefetching || tables.refetching}
            headingLevel={1}
          />
        )}
      </AdminDataPage>
    );
  }

  if (kept.state !== "shown" || (firstRead && tables.isPending)) {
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

  const detail = kept.data;
  const grouped =
    detail.capabilities?.schemas === true || tables.items.some((each) => each.schema !== null);
  // Not there: the link names no table of this source, or the table is gone since.
  const missing =
    tableId !== undefined &&
    (opened.data === null ||
      (opened.data !== undefined && opened.data.datasourceId !== datasourceId) ||
      entry?.data === null);

  return (
    <AdminDataPage
      title={table ? `${table.displayName} · ${name}` : name}
      crumbs={crumbs}
      width="full"
      unread={allUnread(kept.unread, tables.unread, keptRead(opened).unread)}
    >
      {header}
      {firstRead && !tables.boundary ? (
        <EmptyState
          title={isFollowing(detail.sync) ? t("Sync is reading the tables") : t("No tables yet")}
          description={
            isFollowing(detail.sync)
              ? undefined
              : detail.sync.status === "failed"
                ? t("The last sync failed: {reason}", {
                    reason: detail.sync.lastError ?? t("the server did not say why."),
                  })
                : t("Sync found none this account may read. Check its grants, then sync again.")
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
            schemas={detail.schemas}
            tableCount={detail.tableCount}
            list={tables}
            search={search}
            searching={search.trim() !== ""}
            onSearch={setSearch}
            grouped={grouped}
            selectedId={tableId}
          />
          <div className="dm-detail">
            {isForbidden(opened.error) ? (
              <DataNoAccess />
            ) : table && !missing ? (
              <TableDetail
                key={table.id}
                keyTypes={detail.keyTypes}
                issues={opened.data?.keyIssues}
                datasourceId={datasourceId}
                table={table}
              />
            ) : missing ? (
              <EmptyState
                size="compact"
                title={t("This table is not here")}
                description={t("It may have been removed from the database since the last sync.")}
              />
            ) : tableId !== undefined && opened.isError ? (
              <ErrorState
                size="compact"
                title={t("Novi could not load this table")}
                error={opened.error}
                onRetry={() => void opened.refetch()}
                retrying={opened.isRefetching}
              />
            ) : tableId !== undefined ? (
              <Loading label={t("Loading the table")}>
                <Skeleton width={280} height={28} />
                <div className="ds-gap" />
                <SkeletonText lines={8} />
              </Loading>
            ) : (
              <EmptyState size="compact" title={t("Choose a table")} />
            )}
          </div>
        </div>
      )}
    </AdminDataPage>
  );
}
