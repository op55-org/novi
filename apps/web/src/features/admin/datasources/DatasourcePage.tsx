import { type CopyState, type DatasourceDetail, datasourceRoutes } from "@novi/core";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useNavigate, useParams } from "@tanstack/react-router";
import { Ellipsis, RefreshCw, Square } from "lucide-react";
import { type FormEvent, useEffect, useState } from "react";
import { allUnread, call, keptRead } from "../../../api/index.ts";
import { useSaveMutation } from "../../../app/saving.tsx";
import { dataAsOf, formatAsOf, formatRelative } from "../../../i18n/format.ts";
import { t } from "../../../i18n/index.ts";
import {
  Button,
  ButtonLink,
  Dialog,
  DialogError,
  DialogFooter,
  EmptyState,
  ErrorState,
  Field,
  IconButton,
  Link,
  Loading,
  Menu,
  Notice,
  PageHeader,
  Skeleton,
  SkeletonText,
  TextField,
  useToast,
} from "../../../ui/index.ts";
import { useReportZone } from "../../filters/index.ts";
import { formatDuration } from "../../runs/index.ts";
import { AdminDataPage, DataNoAccess } from "./AdminDataPage.tsx";
import { DatasourceForm } from "./DatasourceForm.tsx";
import {
  datasourceQuery,
  enginesQuery,
  invalidateDatasources,
  isFollowing,
  useSyncEnd,
} from "./data.ts";
import { SyncSummary, syncWords } from "./SyncStatus.tsx";

/**
 * One data source: where its sync stands (followed while it runs) in its
 * title row, its settings in the engine's form, and removing it from the
 * title row's menu.
 */
export function DatasourcePage() {
  const { id = "" }: { id?: string } = useParams({ strict: false });
  const toast = useToast();
  /** The source whose removal is under way, which is not read again: it may be gone. */
  const [leaving, setLeaving] = useState<string | null>(null);
  const source = useQuery({ ...datasourceQuery(id), enabled: leaving !== id });
  const engines = useQuery(enginesQuery());
  useSyncEnd(id, source.data?.sync);
  const kept = keptRead(source);
  const keptEngines = keptRead(engines);

  const title = source.data?.name ?? t("Data source");
  const crumbs = [
    <Link key="sources" to="/admin/datasources" quiet>
      {t("Data sources")}
    </Link>,
    title,
  ];

  if (kept.state === "pending" || (kept.state === "shown" && keptEngines.state === "pending")) {
    return (
      <AdminDataPage title={title} crumbs={crumbs}>
        <Loading label={t("Loading the data source")}>
          <Skeleton width={260} height={28} />
          <div className="ds-gap" />
          <SkeletonText lines={6} />
        </Loading>
      </AdminDataPage>
    );
  }
  if (kept.state === "lost") {
    return (
      <AdminDataPage title={title} crumbs={crumbs}>
        {kept.why === "forbidden" ? (
          <DataNoAccess />
        ) : kept.why === "not-found" ? (
          <EmptyState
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
            error={kept.error}
            onRetry={kept.retry}
            retrying={kept.retrying}
            headingLevel={1}
          />
        )}
      </AdminDataPage>
    );
  }

  const detail = kept.data;
  const engine = engines.data?.engines.find((candidate) => candidate.id === detail.engine);
  return (
    <AdminDataPage
      title={title}
      crumbs={crumbs}
      unread={allUnread(kept.unread, keptEngines.unread)}
    >
      <DatasourceHeader
        managed={!!engine?.synced?.managedFiles}
        detail={detail}
        onLeaving={setLeaving}
      />
      <div className="ds-page">
        {syncWords(detail.sync).tone === "danger" ? (
          <Notice tone="danger" role="status" title={syncWords(detail.sync).title}>
            {syncWords(detail.sync).detail}{" "}
            {t("Check the settings below and test the connection, then sync again.")}
          </Notice>
        ) : null}
        {detail.sync.status === "ok" && detail.sync.lastError !== null ? (
          <Notice role="status" title={t("Some of this data source could not be read")}>
            {detail.sync.lastError}
          </Notice>
        ) : null}
        {engine ? (
          <DatasourceForm
            key={detail.id}
            engine={engine}
            saved={detail}
            onSaved={() => toast({ tone: "success", title: t("Saved") })}
          />
        ) : engines.isError ? (
          <ErrorState
            title={t("Novi could not load this data source's form")}
            error={engines.error}
            onRetry={() => void engines.refetch()}
            retrying={engines.isRefetching}
            size="compact"
          />
        ) : (
          <Notice
            tone="danger"
            role="note"
            title={t("This server cannot connect to {engine}", { engine: detail.engineName })}
          >
            {t("Its questions do not run. Whoever runs Novi's server can add the engine back.")}
          </Notice>
        )}
      </div>
    </AdminDataPage>
  );
}

/**
 * The source's name, its engine and where its sync stands (announced as it
 * changes), and its actions: once its tables are read, a question about it
 * first, then describing its tables, a sync, and removing it.
 */
function DatasourceHeader({
  detail,
  managed,
  onLeaving,
}: {
  managed: boolean;
  detail: DatasourceDetail;
  onLeaving: (id: string | null) => void;
}) {
  const [removing, setRemoving] = useState(false);
  const [startingOver, setStartingOver] = useState(false);
  const words = syncWords(detail.sync, detail.tableCount, undefined, detail.schemas);
  const asked = detail.sync.lastSyncedAt !== null && (detail.tableCount ?? 0) > 0;
  // The zone this source's results are in, so its copy's age reads as their times do.
  const reportZone = useReportZone(undefined, detail.timeZone ?? undefined);
  return (
    <>
      <PageHeader
        title={detail.name}
        description={
          <span className="ds-facts">
            <span>{detail.engineName}</span>
            <span role="status" aria-live="polite">
              {words.tone === "danger" ? null : <SyncSummary sync={detail.sync} />}
            </span>
            {words.tone === "danger" || words.detail === null ? null : <span>{words.detail}</span>}
            {detail.copy?.asOf ? (
              <span>{dataAsOf({ asOf: detail.copy.asOf, timeZone: reportZone })}</span>
            ) : null}
          </span>
        }
        actions={
          <>
            {/* Once its tables are read, what the person came for first: a question about it. */}
            {asked ? (
              <ButtonLink to="/browse" hash={`browse-${detail.id}`} variant="primary">
                {t("Ask a question")}
              </ButtonLink>
            ) : null}
            <ButtonLink to="/admin/data-model/$datasourceId" params={{ datasourceId: detail.id }}>
              {t("Describe its tables")}
            </ButtonLink>
            {detail.copy !== null && isFollowing(detail.sync) ? (
              <StopSyncButton detail={detail} />
            ) : (
              <SyncNowButton detail={detail} />
            )}
            {managed ? null : (
              <Menu
                align="end"
                trigger={<IconButton variant="quiet" label={t("More")} icon={<Ellipsis />} />}
                entries={[
                  // A copy in any state can be made again from the service.
                  ...(detail.copy === null
                    ? []
                    : [{ label: t("Start the copy over"), onSelect: () => setStartingOver(true) }]),
                  {
                    label: t("Remove data source"),
                    danger: true,
                    onSelect: () => setRemoving(true),
                  },
                ]}
              />
            )}
          </>
        }
      />
      {detail.copy === null ? null : <CopyRun copy={detail.copy} sync={detail.sync} />}
      <RemoveDialog
        detail={detail}
        open={removing}
        onOpenChange={setRemoving}
        onLeaving={onLeaving}
      />
      {detail.copy === null ? null : (
        <StartOverDialog detail={detail} open={startingOver} onOpenChange={setStartingOver} />
      )}
    </>
  );
}

/**
 * A synced source's last sync of its copy, in one quiet line: when it
 * ended, how long it took, what it wrote and sent, and how it ended when
 * it did not make a new copy.
 */
function CopyRun({ copy, sync }: { copy: CopyState; sync: DatasourceDetail["sync"] }) {
  const run = copy.lastRun;
  if (copy.waitUntil !== null) {
    return (
      <p className="ds-copy-run" role="status">
        {t("The service asked Novi to wait. The sync goes on at {when}.", {
          when: formatAsOf(copy.waitUntil),
        })}
      </p>
    );
  }
  if (run === null) return null;
  const took = formatDuration(Date.parse(run.endedAt) - Date.parse(run.startedAt));
  const facts = [
    t("Last sync {when}", { when: formatRelative(run.endedAt) }),
    t("took {duration}", { duration: took }),
    t("{count} rows", { count: run.rows }),
    t("{count} requests", { count: run.requests }),
  ];
  return (
    <p className="ds-copy-run">
      {facts.join(" · ")}
      {sync.progress?.stoppedBy === "requested" && sync.lastError ? (
        <span className="ds-copy-run__said">{sync.lastError}</span>
      ) : null}
      {run.note ? <span className="ds-copy-run__said">{run.note}</span> : null}
    </p>
  );
}

/**
 * Asks before starting a synced source's copy over: the copy is let go
 * and made again from the service, and questions wait for it.
 */
function StartOverDialog({
  detail,
  open,
  onOpenChange,
}: {
  detail: DatasourceDetail;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const queryClient = useQueryClient();
  const toast = useToast();
  const startOver = useSaveMutation({
    target: detail.id,
    mutationFn: () => call(datasourceRoutes.startCopyOver, { params: { id: detail.id } }),
    onSuccess: async () => {
      onOpenChange(false);
      toast({
        tone: "success",
        title: t("Making the copy of “{name}” again", { name: detail.name }),
      });
      await invalidateDatasources(queryClient);
    },
  });
  useEffect(() => {
    if (open) startOver.reset();
  }, [open, startOver.reset]);
  return (
    <Dialog
      open={open}
      onOpenChange={onOpenChange}
      held={startOver.isPending}
      title={t("Start the copy of “{name}” over?", { name: detail.name })}
      description={t(
        "Novi lets go of its copy and any sync under way, and reads the service again from the beginning. Questions on it wait until the new copy is made.",
      )}
    >
      <DialogError error={startOver.error} />
      <DialogFooter>
        <Button onClick={() => onOpenChange(false)} disabled={startOver.isPending}>
          {t("Cancel")}
        </Button>
        <Button
          variant="danger"
          loading={startOver.isPending}
          onClick={() => (startOver.isPending ? undefined : startOver.mutate())}
        >
          {t("Start the copy over")}
        </Button>
      </DialogFooter>
    </Dialog>
  );
}

/** Stops a synced source's sync under way; what it wrote is kept for the next sync to go on from. */
function StopSyncButton({ detail }: { detail: DatasourceDetail }) {
  const queryClient = useQueryClient();
  const toast = useToast();
  const stop = useSaveMutation({
    target: detail.id,
    mutationFn: () => call(datasourceRoutes.stopSync, { params: { id: detail.id } }),
    onSuccess: async () => {
      await invalidateDatasources(queryClient);
    },
    onError: (error) =>
      toast({
        tone: "error",
        title: t("Novi could not stop the sync"),
        description: error.message,
      }),
  });
  // Asked: the sync stops within a batch, and the button says so until it has.
  const asked = detail.copy?.stopping === true;
  return (
    <Button
      icon={<Square />}
      loading={stop.isPending}
      disabled={asked}
      onClick={() => (stop.isPending || asked ? undefined : stop.mutate())}
    >
      {asked ? t("Stopping…") : t("Stop sync")}
    </Button>
  );
}

function SyncNowButton({ detail }: { detail: DatasourceDetail }) {
  const queryClient = useQueryClient();
  const toast = useToast();
  const sync = useSaveMutation({
    target: detail.id,
    mutationFn: () => call(datasourceRoutes.sync, { params: { id: detail.id } }),
    onSuccess: async () => {
      await invalidateDatasources(queryClient);
    },
    onError: (error) =>
      toast({ tone: "error", title: t("Novi could not start a sync"), description: error.message }),
  });
  return (
    <Button
      icon={<RefreshCw />}
      loading={sync.isPending}
      disabled={!detail.engineAvailable || isFollowing(detail.sync)}
      onClick={() => sync.mutate()}
    >
      {isFollowing(detail.sync) ? t("Syncing…") : t("Sync now")}
    </Button>
  );
}

/**
 * Asks for the source's name to be typed before removing it, and says what
 * stops working. `onLeaving` is told the source's id while it is being
 * removed, and null where that failed.
 */
function RemoveDialog({
  detail,
  open,
  onOpenChange,
  onLeaving,
}: {
  detail: DatasourceDetail;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onLeaving: (id: string | null) => void;
}) {
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const toast = useToast();
  const [typed, setTyped] = useState("");
  const remove = useSaveMutation({
    target: detail.id,
    mutationFn: async () => {
      onLeaving(detail.id);
      await queryClient.cancelQueries({ queryKey: datasourceQuery(detail.id).queryKey });
      return call(datasourceRoutes.delete, { params: { id: detail.id } });
    },
    onError: () => onLeaving(null),
    onSuccess: async () => {
      onOpenChange(false);
      toast({ tone: "success", title: t("Removed “{name}”", { name: detail.name }) });
      await navigate({ to: "/admin/datasources" });
      queryClient.removeQueries({
        queryKey: datasourceQuery(detail.id).queryKey,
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
      onOpenChange={onOpenChange}
      held={remove.isPending}
      title={t("Remove “{name}”?", { name: detail.name })}
      description={t(
        "Questions built on it stop working. Its tables, fields, what was written about them, and every group's access to it are removed. This cannot be undone.",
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
