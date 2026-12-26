import { type DatasourceSummary, datasourceRoutes } from "@novi/core";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { Plus, RefreshCw, Settings2, Table2 } from "lucide-react";
import { call, keptRead } from "../../../api/index.ts";
import { useSaveMutation } from "../../../app/saving.tsx";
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

/** The data sources: each one's engine, its last sync, and its tables. */
export function DatasourcesPage() {
  const sources = useQuery(datasourcesQuery());
  const kept = keptRead(sources);
  const add = (
    <ButtonLink to="/admin/datasources/new" search={{}} variant="primary" icon={<Plus />}>
      {t("Add a data source")}
    </ButtonLink>
  );
  return (
    <AdminDataPage title={t("Data sources")} crumbs={[t("Data sources")]} unread={kept.unread}>
      <PageHeader
        title={t("Data sources")}
        actions={sources.data && sources.data.datasources.length > 0 ? add : undefined}
      />
      {kept.state === "pending" ? (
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
        <EmptyState title={t("No data sources yet")} action={add} />
      ) : (
        <DatasourceTable sources={kept.data.datasources} />
      )}
    </AdminDataPage>
  );
}

function DatasourceTable({ sources }: { sources: DatasourceSummary[] }) {
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const toast = useToast();
  const sync = useSaveMutation({
    // The list is one screen, whichever source is synced: each press names its own.
    target: null,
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
            <span>{source.name}</span>
          </Link>
          {source.description ? (
            <span className="app-item-description app-item-description--flush ds-description">
              {source.description}
            </span>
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
