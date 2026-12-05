import type { SyncState } from "@novi/core";
import { CircleAlert, CircleCheck, Clock } from "lucide-react";
import type { ReactNode } from "react";
import { formatDateTime, formatRelative } from "../../../i18n/format.ts";
import { t } from "../../../i18n/index.ts";
import { Spinner } from "../../../ui/index.ts";

/** Where a sync stands, as an icon, a short title, and what to know or do. */
export interface SyncWords {
  tone: "neutral" | "success" | "danger";
  icon: ReactNode;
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
        icon: <Clock aria-hidden />,
        title: sync.lastSyncedAt === null ? t("Waiting for its first sync") : t("Waiting to sync"),
        detail: t("Novi will read its tables and fields in a moment."),
      };
    case "running":
      return {
        tone: "neutral",
        icon: <Spinner />,
        title: t("Syncing"),
        detail:
          sync.startedAt === null
            ? t("Reading its tables and fields.")
            : t("Reading its tables and fields since {time}.", {
                time: formatDateTime(sync.startedAt),
              }),
      };
    case "ok":
      return {
        tone: "success",
        icon: <CircleCheck aria-hidden />,
        title:
          sync.lastSyncedAt === null
            ? t("Synced")
            : t("Synced {when}", { when: when(sync.lastSyncedAt) }),
        detail: tableCount === undefined ? null : t("Found {count} tables.", { count: tableCount }),
      };
    case "incomplete":
      return {
        tone: "neutral",
        icon: <Clock aria-hidden />,
        title: t("Sync incomplete"),
        detail: sync.lastError,
      };
    case "failed":
      return {
        tone: "danger",
        icon: <CircleAlert aria-hidden />,
        title: t("Sync failed"),
        detail: [
          sync.lastError ?? t("The server did not say why."),
          sync.lastSyncedAt === null
            ? t("It has not synced yet.")
            : t("The last sync that worked was {when}.", { when: when(sync.lastSyncedAt) }),
        ].join(" "),
      };
  }
}

/** A source's sync in one line, for lists. */
export function SyncSummary({ sync }: { sync: SyncState }) {
  const words = syncWords(sync);
  return (
    <span className="ds-sync-summary" data-tone={words.tone}>
      {words.icon}
      <span>{words.title}</span>
    </span>
  );
}
