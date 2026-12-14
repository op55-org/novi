import "./history.css";
import {
  type HistoryEntry,
  type HistoryTarget,
  historyRoutes,
  isNoviError,
  type PastVersion,
} from "@novi/core";
import { changedText, revisionWords } from "@novi/query";
import { useInfiniteQuery, useQuery } from "@tanstack/react-query";
import { type ReactNode, useState } from "react";
import { apiKey, apiQuery, call } from "../../api/index.ts";
import { useLeaveSignal, useOneAtATime } from "../../app/saving.tsx";
import { formatDateTime, formatRelative } from "../../i18n/format.ts";
import { t } from "../../i18n/index.ts";
import {
  Button,
  ConfirmDialog,
  Dialog,
  DialogError,
  ErrorState,
  Loading,
  LoadMore,
  Notice,
  Skeleton,
  useToast,
} from "../../ui/index.ts";

interface Props {
  target: HistoryTarget;
  dirty: boolean;
  close: () => void;
  save: (input: { revision: number; version: number }, signal: AbortSignal) => Promise<void>;
  preview: (version: PastVersion, check: () => void) => ReactNode;
}

function Made({ entry }: { entry: Pick<HistoryEntry, "by" | "at"> }) {
  const exact = formatDateTime(entry.at);
  return (
    <span className="history-made">
      {entry.by?.name ?? t("Former member")} ·{" "}
      <time dateTime={entry.at} title={exact}>
        <span aria-hidden>{formatRelative(entry.at)}</span>
        <span className="visually-hidden">{exact}</span>
      </time>
    </span>
  );
}

function Difference({ query }: { query: NonNullable<HistoryEntry["query"]> }) {
  return (
    <details className="history-difference">
      <summary>{t("Compare queries")}</summary>
      {changedText(query.before, query.after).map(({ start, changed, end }, index) => (
        <div key={index === 0 ? "before" : "after"}>
          <span>{index === 0 ? t("Before") : t("After")}</span>
          <div className={query.native ? "history-sql" : undefined}>
            {start}
            <mark>{changed}</mark>
            {end}
          </div>
        </div>
      ))}
    </details>
  );
}

/** The list and the version chosen from it each own their reads for as long as they are on screen. */
export function History(props: Props) {
  const [chosen, choose] = useState<{ revision: number; version: number } | null>(null);
  const [conflict, setConflict] = useState(false);
  if (chosen)
    return (
      <Version
        {...props}
        chosen={chosen}
        onConflict={() => {
          setConflict(true);
          choose(null);
        }}
      />
    );
  return (
    <List
      target={props.target}
      choose={(revision, version) => choose({ revision, version })}
      close={props.close}
      conflict={conflict}
    />
  );
}

function List({
  target,
  close,
  choose,
  conflict,
}: Pick<Props, "target" | "close"> & {
  choose: (revision: number, version: number) => void;
  conflict: boolean;
}) {
  const history = useInfiniteQuery({
    queryKey: apiKey(historyRoutes.list, { params: target }),
    initialPageParam: null as string | null,
    queryFn: ({ pageParam, signal }) =>
      call(
        historyRoutes.list,
        { params: target, query: pageParam ? { cursor: pageParam } : {} },
        { signal },
      ),
    getNextPageParam: (page) => page.nextCursor,
    retry: false,
    staleTime: 0,
    gcTime: 0,
  });
  const entries = history.data?.pages.flatMap((page) => page.entries) ?? [];
  const current = entries[0]?.revision;
  const denied =
    isNoviError(history.error) && ["forbidden", "not-found"].includes(history.error.code);
  return (
    <Dialog
      open
      title={t("History")}
      size="medium"
      onOpenChange={(open) => {
        if (!open) close();
      }}
    >
      {conflict ? (
        <Notice role="alert">
          {t("Someone saved changes. Check the latest version before restoring.")}
        </Notice>
      ) : null}
      {history.isPending ? (
        <Loading>
          <Skeleton height={180} />
        </Loading>
      ) : history.isError && (!history.isFetchNextPageError || denied) ? (
        <ErrorState
          title={t("History is unavailable")}
          error={history.error}
          onRetry={() => void history.refetch()}
        />
      ) : (
        <div className="history-list">
          <ol>
            {entries.map((entry) => (
              <li key={entry.revision}>
                <button
                  type="button"
                  className="history-row"
                  disabled={!entry.available || entry.revision === current}
                  onClick={() => {
                    if (current) choose(current, entry.revision);
                  }}
                >
                  <span className="history-meta">
                    <Made entry={entry} />
                    {entry.revision === current ? t("Current") : null}
                  </span>
                  <span>{revisionWords(entry).join(" · ")}</span>
                </button>
                {entry.query ? <Difference query={entry.query} /> : null}
              </li>
            ))}
          </ol>
          <LoadMore
            boundary={
              history.hasNextPage
                ? {
                    state: history.isFetchNextPageError
                      ? "failed"
                      : history.isFetchingNextPage
                        ? "loading"
                        : "ready",
                    ask: () => void history.fetchNextPage(),
                  }
                : null
            }
          />
          {!history.hasNextPage && entries.at(-1)?.revision !== 1 ? (
            <p className="history-made">{t("Earlier history is not kept")}</p>
          ) : null}
        </div>
      )}
    </Dialog>
  );
}

function Version({
  target,
  chosen,
  dirty,
  save,
  close,
  onConflict,
  preview,
}: Props & { chosen: { revision: number; version: number }; onConflict: () => void }) {
  const read = useQuery({
    ...apiQuery(historyRoutes.get, { params: { ...target, version: chosen.version } }),
    gcTime: 0,
    staleTime: 0,
    retry: false,
  });
  const [asking, setAsking] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const once = useOneAtATime();
  const held = once.isPending(target.id);
  const leaving = useLeaveSignal();
  const toast = useToast();
  const version =
    read.isSuccess && read.data.revision === chosen.version && read.data.kind === target.kind
      ? read.data
      : null;
  const check = () => void read.refetch({ cancelRefetch: false });
  const restore = () =>
    once.run(target.id, async () => {
      if (!version?.canRestore) return;
      const signal = leaving();
      setError(null);
      try {
        await save(chosen, signal);
        if (signal.aborted) return;
        toast({ title: t("Version restored"), tone: "success" });
        close();
      } catch (caught) {
        if (signal.aborted) return;
        if (isNoviError(caught) && caught.code === "conflict") {
          onConflict();
          return;
        }
        setError(caught);
        if (isNoviError(caught) && ["forbidden", "not-found"].includes(caught.code)) check();
      }
    });
  const name = version?.kind === "question" ? version.question.name : version?.dashboard.name;
  return (
    <Dialog
      open
      held={held}
      title={name ?? t("Past version")}
      size="window"
      onOpenChange={(open) => {
        if (!open) close();
      }}
    >
      <div className="history-bar">
        {version ? (
          <span>
            {t("Past version")} · <Made entry={version} />
          </span>
        ) : null}
        <div>
          <Button disabled={held} variant="quiet" onClick={close}>
            {t("Back to now")}
          </Button>
          {version?.canRestore ? (
            <Button
              loading={held}
              variant="primary"
              onClick={() => (dirty ? setAsking(true) : void restore())}
            >
              {t("Restore this version")}
            </Button>
          ) : null}
        </div>
      </div>
      <DialogError error={error} />
      {read.isPending ? (
        <Loading>
          <Skeleton height={200} />
        </Loading>
      ) : version ? (
        preview(version, check)
      ) : (
        <ErrorState title={t("This version is out of date")} error={read.error} onRetry={check} />
      )}
      {asking && version ? (
        <ConfirmDialog
          open
          onOpenChange={setAsking}
          title={t("Discard your changes?")}
          description={t("Restoring this version discards your unsaved changes.")}
          confirmLabel={t("Discard and restore")}
          onConfirm={restore}
        />
      ) : null}
    </Dialog>
  );
}
