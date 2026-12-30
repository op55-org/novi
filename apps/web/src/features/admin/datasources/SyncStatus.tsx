import type { SyncState } from "@novi/core";
import { formatRelative } from "../../../i18n/format.ts";
import { t } from "../../../i18n/index.ts";
import { Spinner } from "../../../ui/index.ts";
import { syncContinues } from "./data.ts";

/** Where a sync stands, in a few words: a short title, and a fact or the reason it failed. */
export interface SyncWords {
  tone: "neutral" | "danger";
  /** A sync is waiting or under way. */
  running: boolean;
  title: string;
  detail: string | null;
}

/** How far an unfinished sync has got, in a few words; null when the server did not say. */
function progressWords(sync: SyncState): string | null {
  const progress = sync.progress;
  if (!progress) return null;
  // A source Novi copies counts the rows it has written.
  if (progress.rows !== undefined) return t("{count} rows read so far", { count: progress.rows });
  return progress.schemas > 0
    ? t("{tables} and {schemas} read so far", {
        tables: t("{count} tables", { count: progress.tables }),
        schemas: t("{count} schemas", { count: progress.schemas }),
      })
    : t("{count} tables read so far", { count: progress.tables });
}

/** How many tables a source has, and the schemas they come from when only some are read. */
export function tableWords(tableCount: number, schemas: readonly string[] | null = null): string {
  return schemas === null
    ? t("{count} tables", { count: tableCount })
    : t("{tables} from {schemas}", {
        tables: t("{count} tables", { count: tableCount }),
        schemas: t("{count} chosen schemas", { count: schemas.length }),
      });
}

/**
 * What to say about a sync. `tableCount` is how many tables the source
 * has, when the server says, and `schemas` the ones it is limited to.
 */
export function syncWords(
  sync: SyncState,
  tableCount?: number,
  now = new Date(),
  schemas: readonly string[] | null = null,
): SyncWords {
  const words = lastSyncWords(sync, tableCount, now, schemas);
  if (sync.job === undefined || words.running) return words;
  const waits = sync.job === "queued";
  // What went wrong last is still what to read; that another sync comes is said with it.
  if (words.tone === "danger") {
    return waits
      ? {
          ...words,
          detail: [words.detail, t("Another sync is waiting to start.")].filter(Boolean).join(" "),
        }
      : words;
  }
  // Taken by a server that has yet to say so on the source, or to end it.
  return {
    ...words,
    running: true,
    title: waits ? t("Waiting to sync") : t("Syncing"),
    detail: null,
  };
}

/** `syncWords` by what the source says alone: of the sync running, or the last there was. */
function lastSyncWords(
  sync: SyncState,
  tableCount: number | undefined,
  now: Date,
  schemas: readonly string[] | null,
): SyncWords {
  const when = (iso: string) => formatRelative(iso, now);
  switch (sync.status) {
    case "pending":
      return {
        tone: "neutral",
        running: true,
        title: sync.lastSyncedAt === null ? t("Waiting for its first sync") : t("Waiting to sync"),
        detail: progressWords(sync),
      };
    case "running":
      return { tone: "neutral", running: true, title: t("Syncing"), detail: progressWords(sync) };
    case "ok":
      return {
        tone: "neutral",
        running: false,
        title:
          sync.lastSyncedAt === null
            ? t("Synced")
            : t("Synced {when}", { when: when(sync.lastSyncedAt) }),
        detail: tableCount === undefined ? null : tableWords(tableCount, schemas),
      };
    case "incomplete":
      // Its time ran out or it was stopped: the server's next pass goes on with it.
      if (syncContinues(sync)) {
        return { tone: "neutral", running: true, title: t("Syncing"), detail: progressWords(sync) };
      }
      // An administrator stopped it: the next sync goes on from where it stopped.
      if (sync.progress?.stoppedBy === "requested") {
        return { tone: "neutral", running: false, title: t("Sync stopped"), detail: null };
      }
      return {
        tone: "danger",
        running: false,
        title: t("Sync stopped"),
        detail: sync.lastError ?? t("The server did not say why."),
      };
    case "unfinished":
      // The round ended before it read every table; what it read is kept.
      return {
        tone: "danger",
        running: false,
        title: t("Sync did not finish"),
        detail: [
          sync.lastError ?? t("The server did not say why."),
          sync.lastSyncedAt === null
            ? null
            : t("The last sync that finished was {when}.", { when: when(sync.lastSyncedAt) }),
        ]
          .filter(Boolean)
          .join(" "),
      };
    case "failed":
      return {
        tone: "danger",
        running: false,
        title: t("Sync failed"),
        detail: [
          sync.lastError ?? t("The server did not say why."),
          sync.lastSyncedAt === null
            ? null
            : t("The last sync that worked was {when}.", { when: when(sync.lastSyncedAt) }),
        ]
          .filter(Boolean)
          .join(" "),
      };
  }
}

/** A source's sync in a few words, for lists and title rows; a spinner while it runs. */
export function SyncSummary({ sync }: { sync: SyncState }) {
  const words = syncWords(sync);
  return (
    <span className="ds-sync-summary" data-tone={words.tone}>
      {words.running ? <Spinner size={14} /> : null}
      <span>{words.title}</span>
    </span>
  );
}
