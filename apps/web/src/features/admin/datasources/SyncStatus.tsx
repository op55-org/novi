import type { SyncState } from "@novi/core";
import { formatRelative } from "../../../i18n/format.ts";
import { t } from "../../../i18n/index.ts";
import { Spinner } from "../../../ui/index.ts";

/** Where a sync stands, in a few words: a short title, and a fact or the reason it failed. */
export interface SyncWords {
  tone: "neutral" | "danger";
  /** A sync is waiting or under way. */
  running: boolean;
  title: string;
  detail: string | null;
}

/**
 * What to say about a sync. `tableCount` is how many tables the source
 * has, when the server says.
 */
export function syncWords(sync: SyncState, tableCount?: number, now = new Date()): SyncWords {
  const when = (iso: string) => formatRelative(iso, now);
  switch (sync.status) {
    case "pending":
      return {
        tone: "neutral",
        running: true,
        title: sync.lastSyncedAt === null ? t("Waiting for its first sync") : t("Waiting to sync"),
        detail: null,
      };
    case "running":
      return { tone: "neutral", running: true, title: t("Syncing"), detail: null };
    case "ok":
      return {
        tone: "neutral",
        running: false,
        title:
          sync.lastSyncedAt === null
            ? t("Synced")
            : t("Synced {when}", { when: when(sync.lastSyncedAt) }),
        detail: tableCount === undefined ? null : t("{count} tables", { count: tableCount }),
      };
    case "incomplete":
      return {
        tone: "neutral",
        running: false,
        title: t("Sync incomplete"),
        detail: sync.lastError,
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
