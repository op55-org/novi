import { type DatasourceSummary, datasourceRoutes } from "@novi/core";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { Database, Plus, RefreshCw, Settings2, Table2 } from "lucide-react";
import { call } from "../../../api/index.ts";
import { t } from "../../../i18n/index.ts";
import {
  Badge,
  ButtonLink,
  EmptyState,
  ErrorState,
  Link,
  Loading,
  type MenuEntry,
  PageHeader,
  Skeleton,
  Table,
  type TableColumn,
  useToast,
} from "../../../ui/index.ts";
import { AdminDataPage, DataNoAccess } from "./AdminDataPage.tsx";
import { datasourcesQuery, invalidateDatasources, isForbidden } from "./data.ts";
import { SyncSummary } from "./SyncStatus.tsx";

/** What a data source is, for an installation that has none of its own yet. */
function introText(): string {
  return t(
    "A data source is a database Novi reads: PostgreSQL, MySQL, or a DuckDB or SQLite file. Once it is connected, Novi lists its tables and fields, and people can ask questions of them. You need the database's address, its name, and an account that can only read it.",
  );
}

/** The data sources: each one's engine, its last sync, and its tables. */
export function DatasourcesPage() {
  const sources = useQuery(datasourcesQuery());
  const add = (
    <ButtonLink to="/admin/datasources/new" search={{}} variant="primary" icon={<Plus />}>
      {t("Add a data source")}
    </ButtonLink>
  );
  return (
    <AdminDataPage title={t("Data sources")} crumbs={[t("Data sources")]}>
      <PageHeader
        title={t("Data sources")}
        description={t(
          "The databases Novi reads. Connect one, test it, and see what its sync found.",
        )}
        actions={sources.data && sources.data.datasources.length > 0 ? add : undefined}
      />
      {sources.isPending ? (
        <Loading label={t("Loading data sources")}>
          <div className="app-list-skeleton">
            {Array.from({ length: 3 }, (_, index) => (
              <div key={index}>
                <Skeleton width={180} />
                <Skeleton width={80} />
              </div>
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
          tone="mimosa"
          title={t("No data sources yet")}
          description={introText()}
          action={add}
        />
      ) : (
        <>
          {sources.data.datasources.length === 1 ? (
            <EmptyState
              className="ds-intro"
              icon={<Database />}
              tone="mimosa"
              size="compact"
              title={t("Connect your own data")}
              description={introText()}
            />
          ) : null}
          <DatasourceTable sources={sources.data.datasources} />
        </>
      )}
    </AdminDataPage>
  );
}

function DatasourceTable({ sources }: { sources: DatasourceSummary[] }) {
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const toast = useToast();
  const sync = useMutation({
    mutationFn: (source: DatasourceSummary) =>
      call(datasourceRoutes.sync, { params: { id: source.id } }),
    onSuccess: async (_, source) => {
      await invalidateDatasources(queryClient);
      toast({ tone: "success", title: t("Syncing “{name}”", { name: source.name }) });
    },
    onError: (error, source) =>
      toast({
        tone: "error",
        title: t("Novi could not sync “{name}”", { name: source.name }),
        description: error.message,
      }),
  });

  const columns: TableColumn<DatasourceSummary>[] = [
    {
      key: "name",
      header: t("Name"),
      rowHeader: true,
      cell: (source) => (
        <>
          <Link
            to="/admin/datasources/$id"
            params={{ id: source.id }}
            className="app-item-link"
            quiet
          >
            <Database aria-hidden />
            <span>{source.name}</span>
          </Link>
          {source.description ? (
            <span className="app-item-description ds-description">{source.description}</span>
          ) : null}
        </>
      ),
    },
    {
      key: "engine",
      header: t("Engine"),
      hideOnPhone: true,
      cell: (source) =>
        source.engineAvailable ? (
          source.engineName
        ) : (
          <span className="ds-engine-missing">
            {source.engineName} <Badge tone="danger">{t("Not available on this server")}</Badge>
          </span>
        ),
    },
    {
      key: "sync",
      header: t("Last sync"),
      cell: (source) => <SyncSummary sync={source.sync} />,
    },
    {
      key: "tables",
      header: t("Tables"),
      align: "end",
      hideOnPhone: true,
      cell: (source) =>
        source.tableCount === undefined ? (
          <span className="app-item-meta">—</span>
        ) : (
          <span className="app-item-meta">{t("{count} tables", { count: source.tableCount })}</span>
        ),
    },
  ];

  const actions = (source: DatasourceSummary): MenuEntry[] => [
    {
      label: t("Settings"),
      icon: <Settings2 />,
      onSelect: () => void navigate({ to: "/admin/datasources/$id", params: { id: source.id } }),
    },
    {
      label: t("Describe its tables"),
      icon: <Table2 />,
      onSelect: () =>
        void navigate({
          to: "/admin/data-model/$datasourceId",
          params: { datasourceId: source.id },
        }),
    },
    {
      label: t("Sync now"),
      icon: <RefreshCw />,
      disabled: !source.engineAvailable,
      onSelect: () => sync.mutate(source),
    },
  ];

  return (
    <Table
      caption={t("Data sources")}
      columns={columns}
      rows={sources}
      rowKey={(source) => source.id}
      rowLabel={(source) => source.name}
      rowActions={actions}
      density="comfortable"
    />
  );
}
