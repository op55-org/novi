import "./subscriptions.css";
import { subscriptionRoutes as routes, type SubscriptionRow } from "@novi/core";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { apiKey, apiQuery, call, keptRead, useMe } from "../../api/index.ts";
import { useSubmit } from "../../app/saving.tsx";
import { useUnread } from "../../app/shell/Page.tsx";
import { formatDateTime } from "../../i18n/format.ts";
import { t } from "../../i18n/index.ts";
import {
  Button,
  ConfirmDialog,
  DialogError,
  ErrorState,
  Link,
  Loading,
  SkeletonText,
} from "../../ui/index.ts";
import { scheduleWords } from "./Schedule.tsx";
import { Subscribe } from "./Subscribe.tsx";

/** Owners manage delivery. Other recipients can stop their own copy. */
export function Subscriptions({ admin = false }: { admin?: boolean }) {
  const [pages, setPages] = useState<string[]>([]);
  const cursor = pages.at(-1);
  const read = useQuery({
    ...apiQuery(admin ? routes.all : routes.list, { query: { cursor } }),
    refetchInterval: (query) =>
      query.state.data?.subscriptions.some((r) => r.running) ? 3000 : false,
  });
  const kept = keptRead(read);
  useUnread(kept.unread);
  const me = useMe();
  const status = useQuery({
    ...apiQuery(routes.status),
    enabled: !admin && read.data?.subscriptions.length === 0,
  });
  return (
    <section className="reports" aria-label={t("Subscriptions")}>
      <h2>{admin ? t("All subscriptions") : t("Subscriptions")}</h2>
      {kept.state === "lost" ? (
        <ErrorState
          title={t("Could not load subscriptions")}
          error={kept.error}
          onRetry={kept.retry}
          retrying={kept.retrying}
        />
      ) : kept.state === "shown" ? (
        kept.data.subscriptions.length ? (
          kept.data.subscriptions.map((row) => <Row key={row.id} row={row} />)
        ) : (
          <p>
            {!admin && status.data?.ready === false ? (
              me.isAdmin ? (
                <Link to="/admin/subscriptions">{t("Set up and test delivery in Admin")}</Link>
              ) : (
                t("Ask an administrator to set up delivery.")
              )
            ) : (
              t("No subscriptions yet.")
            )}
          </p>
        )
      ) : (
        <Loading label={t("Loading subscriptions")}>
          <SkeletonText lines={2} />
        </Loading>
      )}
      {pages.length || read.data?.nextCursor ? (
        <div className="reports__actions">
          {pages.length ? (
            <Button size="compact" onClick={() => setPages(pages.slice(0, -1))}>
              {t("Previous")}
            </Button>
          ) : null}
          {read.data?.nextCursor ? (
            <Button
              size="compact"
              onClick={() => {
                const next = read.data?.nextCursor;
                if (next) setPages([...pages, next]);
              }}
            >
              {t("Next")}
            </Button>
          ) : null}
        </div>
      ) : null}
    </section>
  );
}
/** What it sends, by the name its report goes by: two tabs of a dashboard are two reports. */
const reportName = ({ name, tab }: SubscriptionRow) => (tab ? `${name} — ${tab}` : name);

function Row({ row }: { row: SubscriptionRow }) {
  const client = useQueryClient();
  const submit = useSubmit();
  const me = useMe();
  const [edit, setEdit] = useState<SubscriptionRow | null>(null);
  const [stop, setStop] = useState<SubscriptionRow | null>(null);
  const refresh = async () => {
    await Promise.all(
      [routes.all, routes.list, routes.options, routes.status].map((route) =>
        client.invalidateQueries({ queryKey: apiKey(route) }),
      ),
    );
  };
  function change(action: "send" | "pause" | "resume" | "leave" | "join") {
    const body = { revision: row.revision, action };
    void submit.run(
      ({ signal }) => call(routes.change, { params: { id: row.id }, body }, { signal }),
      { settle: refresh, done: () => {} },
    );
  }
  const name = reportName(row);
  const label = `${name} · ${scheduleWords(row.schedule)} · ${row.owner.name}`;
  const action = (text: string) => `${text} · ${label}`;
  return (
    <article className="reports__row" aria-label={label}>
      <strong>{name}</strong>
      <span>
        {scheduleWords(row.schedule)} · {row.owner.name}
        {row.manage
          ? row.recipients === 1
            ? t(" · 1 recipient")
            : t(" · {count} recipients", { count: row.recipients })
          : null}
      </span>
      <span className="reports__detail">
        {row.paused ??
          (row.running
            ? t("Sending…")
            : (row.result ?? (row.lastAt ? t("Last delivery") : t("Not sent yet"))))}
        {row.lastAt ? ` · ${formatDateTime(row.lastAt)}` : null}
      </span>
      {row.paused && row.result ? <span>{row.result}</span> : null}
      {!row.ready ? (
        <span>
          {me.isAdmin
            ? t("Set up and test delivery in Admin.")
            : t("Ask an administrator to set up delivery.")}
        </span>
      ) : null}
      <div className="reports__actions">
        {row.manage ? (
          <>
            {row.ready && !row.paused ? (
              <Button
                size="compact"
                disabled={submit.busy || row.running}
                aria-label={action(t("Send now"))}
                onClick={() => change("send")}
              >
                {t("Send now")}
              </Button>
            ) : null}
            {row.editable && row.ready ? (
              <Button
                size="compact"
                disabled={submit.busy}
                aria-label={action(t("Edit"))}
                onClick={() => setEdit(row)}
              >
                {t("Edit")}
              </Button>
            ) : null}
            <Button
              size="compact"
              disabled={submit.busy || (!!row.paused && !row.canResume)}
              aria-label={action(row.canResume ? t("Resume") : t("Pause"))}
              onClick={() => change(row.canResume ? "resume" : "pause")}
            >
              {row.canResume ? t("Resume") : t("Pause")}
            </Button>
            <Button
              size="compact"
              variant="quiet"
              disabled={submit.busy}
              aria-label={action(t("Stop"))}
              onClick={() => setStop(row)}
            >
              {t("Stop")}
            </Button>
          </>
        ) : null}
        {row.stopped ? (
          <Button
            size="compact"
            disabled={submit.busy}
            aria-label={action(t("Receive again"))}
            onClick={() => change("join")}
          >
            {t("Receive again")}
          </Button>
        ) : null}
        {row.receiving ? (
          <Button
            size="compact"
            variant="quiet"
            disabled={submit.busy}
            aria-label={action(t("Stop receiving"))}
            onClick={() => change("leave")}
          >
            {t("Stop receiving")}
          </Button>
        ) : null}
      </div>
      {submit.error ? <DialogError error={submit.error} /> : null}
      {edit ? <Subscribe item={edit.item} edit={edit} close={() => setEdit(null)} /> : null}
      {stop ? (
        <ConfirmDialog
          open
          onOpenChange={(open) => {
            if (!open) setStop(null);
          }}
          title={t("Stop “{name}”?", { name: reportName(stop) })}
          description={t("Everyone will stop receiving this subscription.")}
          confirmLabel={t("Stop")}
          tone="danger"
          onConfirm={async () => {
            await call(routes.change, {
              params: { id: stop.id },
              body: { revision: stop.revision, action: "stop" },
            });
            await refresh();
          }}
        />
      ) : null}
    </article>
  );
}
