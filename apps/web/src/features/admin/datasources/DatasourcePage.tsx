import { type DatasourceDetail, datasourceRoutes } from "@novi/core";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useNavigate, useParams } from "@tanstack/react-router";
import { CircleAlert, Database, RefreshCw, Table2, Trash2 } from "lucide-react";
import { type FormEvent, useEffect, useState } from "react";
import { apiQuery, call } from "../../../api/index.ts";
import { t } from "../../../i18n/index.ts";
import {
  Button,
  ButtonLink,
  Card,
  Dialog,
  DialogError,
  DialogFooter,
  EmptyState,
  ErrorState,
  Field,
  Link,
  Loading,
  PageHeader,
  Skeleton,
  SkeletonText,
  TextField,
  useToast,
} from "../../../ui/index.ts";
import { AdminDataPage, DataNoAccess } from "./AdminDataPage.tsx";
import { DatasourceForm } from "./DatasourceForm.tsx";
import {
  datasourceQuery,
  enginesQuery,
  invalidateDatasources,
  isForbidden,
  isNotFound,
  isSyncing,
  useSyncEnd,
} from "./data.ts";
import { syncWords } from "./SyncStatus.tsx";

/**
 * One data source: where its sync stands (followed while it runs), its
 * settings in the engine's form, and removing it.
 */
export function DatasourcePage() {
  const { id = "" }: { id?: string } = useParams({ strict: false });
  const toast = useToast();
  const source = useQuery(datasourceQuery(id));
  const engines = useQuery(enginesQuery());
  useSyncEnd(id, source.data?.sync);

  const title = source.data?.name ?? t("Data source");
  const crumbs = [
    <Link key="sources" to="/admin/datasources" quiet>
      {t("Data sources")}
    </Link>,
    title,
  ];

  if (source.isPending || (source.data && engines.isPending)) {
    return (
      <AdminDataPage title={title} crumbs={crumbs}>
        <Loading label={t("Loading the data source")}>
          <Skeleton width={260} height={28} />
          <div className="ds-gap" />
          <Skeleton height={88} radius="card" />
          <div className="ds-gap" />
          <SkeletonText lines={6} />
        </Loading>
      </AdminDataPage>
    );
  }
  if (source.isError) {
    return (
      <AdminDataPage title={title} crumbs={crumbs}>
        {isForbidden(source.error) ? (
          <DataNoAccess />
        ) : isNotFound(source.error) ? (
          <EmptyState
            icon={<Database />}
            title={t("This data source does not exist")}
            description={t("It may have been removed, or the link is mistyped.")}
            action={
              <ButtonLink to="/admin/datasources" variant="primary">
                {t("See all data sources")}
              </ButtonLink>
            }
            headingLevel={1}
          />
        ) : (
          <ErrorState
            title={t("Novi could not load this data source")}
            error={source.error}
            onRetry={() => void source.refetch()}
            retrying={source.isRefetching}
            headingLevel={1}
          />
        )}
      </AdminDataPage>
    );
  }

  const detail = source.data;
  const engine = engines.data?.engines.find((candidate) => candidate.id === detail.engine);
  return (
    <AdminDataPage title={title} crumbs={crumbs}>
      <PageHeader
        title={detail.name}
        description={detail.engineName}
        actions={
          <>
            <ButtonLink
              to="/admin/data-model/$datasourceId"
              params={{ datasourceId: detail.id }}
              icon={<Table2 />}
            >
              {t("Describe its tables")}
            </ButtonLink>
            <SyncNowButton detail={detail} />
          </>
        }
      />
      <SyncPanel detail={detail} />
      {engine ? (
        <div className="ds-card">
          <DatasourceForm
            key={detail.id}
            engine={engine}
            saved={detail}
            onSaved={() => toast({ tone: "success", title: t("Saved") })}
          />
        </div>
      ) : engines.isError ? (
        <ErrorState
          title={t("Novi could not load this data source's form")}
          error={engines.error}
          onRetry={() => void engines.refetch()}
          retrying={engines.isRefetching}
          size="compact"
        />
      ) : (
        <div className="ds-result" data-tone="danger" role="note">
          <CircleAlert aria-hidden />
          <div>
            <p className="ds-result__title">
              {t("This server cannot connect to {engine}", { engine: detail.engineName })}
            </p>
            <p>
              {t(
                "Its engine is not available here, so its settings cannot be changed and its questions do not run. Whoever runs Novi's server can add the engine back.",
              )}
            </p>
          </div>
        </div>
      )}
      <RemoveCard detail={detail} />
    </AdminDataPage>
  );
}

function SyncNowButton({ detail }: { detail: DatasourceDetail }) {
  const queryClient = useQueryClient();
  const toast = useToast();
  const sync = useMutation({
    mutationFn: () => call(datasourceRoutes.sync, { params: { id: detail.id } }),
    onSuccess: async (state) => {
      queryClient.setQueryData(
        apiQuery(datasourceRoutes.get, { params: { id: detail.id } }).queryKey,
        (current) => (current ? { ...current, sync: state } : current),
      );
      await invalidateDatasources(queryClient);
    },
    onError: (error) =>
      toast({ tone: "error", title: t("Novi could not start a sync"), description: error.message }),
  });
  return (
    <Button
      variant="primary"
      icon={<RefreshCw />}
      loading={sync.isPending}
      disabled={!detail.engineAvailable || isSyncing(detail.sync)}
      onClick={() => sync.mutate()}
    >
      {isSyncing(detail.sync) ? t("Syncing…") : t("Sync now")}
    </Button>
  );
}

/** Where the sync stands, announced as it changes. */
function SyncPanel({ detail }: { detail: DatasourceDetail }) {
  const words = syncWords(detail.sync, detail.tableCount);
  return (
    <section className="ds-sync" data-tone={words.tone} aria-label={t("Sync")}>
      <div className="ds-sync__icon">{words.icon}</div>
      <div className="ds-sync__text" role="status" aria-live="polite">
        <p className="ds-sync__title">{words.title}</p>
        {words.detail ? <p>{words.detail}</p> : null}
        {detail.sync.status === "failed" ? (
          <p>{t("Check the settings below and test the connection, then sync again.")}</p>
        ) : null}
      </div>
    </section>
  );
}

function RemoveCard({ detail }: { detail: DatasourceDetail }) {
  const [open, setOpen] = useState(false);
  return (
    <Card
      className="ds-card ds-danger"
      title={t("Remove this data source")}
      description={t(
        "Questions built on it stop working. Its tables, fields, and what was written about them go with it.",
      )}
      actions={
        <Button variant="danger" icon={<Trash2 />} onClick={() => setOpen(true)}>
          {t("Remove data source")}
        </Button>
      }
    >
      <RemoveDialog detail={detail} open={open} onOpenChange={setOpen} />
    </Card>
  );
}

/** Asks for the source's name to be typed before removing it, and says what stops working. */
function RemoveDialog({
  detail,
  open,
  onOpenChange,
}: {
  detail: DatasourceDetail;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const toast = useToast();
  const [typed, setTyped] = useState("");
  const remove = useMutation({
    mutationFn: () => call(datasourceRoutes.delete, { params: { id: detail.id } }),
    onSuccess: async () => {
      onOpenChange(false);
      toast({ tone: "success", title: t("Removed “{name}”", { name: detail.name }) });
      await navigate({ to: "/admin/datasources" });
      queryClient.removeQueries({
        queryKey: apiQuery(datasourceRoutes.get, { params: { id: detail.id } }).queryKey,
      });
      await invalidateDatasources(queryClient);
    },
  });
  useEffect(() => {
    if (open) {
      setTyped("");
      remove.reset();
    }
  }, [open, remove.reset]);
  const matches = typed.trim() === detail.name;
  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (matches) remove.mutate();
  };
  return (
    <Dialog
      open={open}
      onOpenChange={(next) => (remove.isPending ? undefined : onOpenChange(next))}
      title={t("Remove “{name}”?", { name: detail.name })}
      description={t(
        "Questions built on it stop working, and dashboards show their cards as unavailable; the questions themselves stay. Its tables, fields, and what was written about them, and every group's access to it, are removed. This cannot be undone.",
      )}
    >
      <form className="app-dialog-form" onSubmit={submit} noValidate>
        <Field label={t("Type “{name}” to confirm", { name: detail.name })}>
          <TextField
            value={typed}
            onChange={(event) => setTyped(event.target.value)}
            autoComplete="off"
            spellCheck={false}
          />
        </Field>
        <DialogError error={remove.error} />
        <DialogFooter>
          <Button onClick={() => onOpenChange(false)} disabled={remove.isPending}>
            {t("Cancel")}
          </Button>
          <Button type="submit" variant="danger" disabled={!matches} loading={remove.isPending}>
            {t("Remove data source")}
          </Button>
        </DialogFooter>
      </form>
    </Dialog>
  );
}
