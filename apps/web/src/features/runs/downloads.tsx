import "./runs.css";
import { X } from "lucide-react";
import { useCallback, useRef, useState, useSyncExternalStore } from "react";
import { t } from "../../i18n/index.ts";
import { errorMessage, IconButton, useToast } from "../../ui/index.ts";
import { downloadRun, type SavedDownload } from "./download.ts";

/** What is said of a file that is not, or may not be, all of its answer. */
interface DownloadNotice {
  id: number;
  /** What the file holds, naming it. */
  what: string;
  /** What to do about it. */
  todo: string;
}

/**
 * The downloads a page starts, and what is said of each where it was
 * started: a place of the page's own naming (a card, the page's answer)
 * that shows its `DownloadNotices`. Nothing is said of a file that has
 * every row. Each notice names its file, so one that comes late, after
 * another download was started there, still speaks of its own.
 */
export interface Downloads {
  /**
   * Starts a download from `place`, as `downloadRun` takes it; what was
   * said there of files already saved goes. One that gives no file says so
   * in a toast. One whose place is no longer on the page when it ends says
   * in a toast what it would have said there.
   */
  start(place: string, ...request: Parameters<typeof downloadRun>): void;
  /** What is said at `place`, oldest first: the same array until that changes. */
  said(place: string): readonly DownloadNotice[];
  dismiss(place: string, id: number): void;
  /** Shows `place` until the returned function is called; `listener` hears what is said there change. */
  subscribe(place: string, listener: () => void): () => void;
}

const NOTHING: readonly DownloadNotice[] = [];

/** What to say of a file saved, or null where it has every row. */
function wordsOf({ file, outcome }: SavedDownload): Omit<DownloadNotice, "id"> | null {
  if (outcome === null) {
    return {
      what: t("Novi could not check whether “{file}” has every row.", { file }),
      todo: t("Download it again to find out."),
    };
  }
  if (outcome.state === "whole") return null;
  if (outcome.state === "failed") {
    return {
      what: t("“{file}” is not whole: its download was stopped.", { file }),
      todo: t("Download it again."),
    };
  }
  const todo = {
    rows: () => t("Narrow it with a filter, or ask an administrator to raise the limit."),
    bytes: () => t("Narrow it with a filter, or choose fewer columns."),
    value: () => t("The next row is too large to download. Leave out its largest column."),
  };
  return {
    what: t("“{file}” has {count} rows; the answer has more.", { file, count: outcome.rows }),
    todo: todo[outcome.cut](),
  };
}

/** `toaster` gives the toast of whoever is on the page now, which a download keeps from its start. */
function createDownloads(toaster: () => ReturnType<typeof useToast>): Downloads {
  const notices = new Map<string, readonly DownloadNotice[]>();
  const shown = new Map<string, Set<() => void>>();
  let made = 0;
  const said = (place: string) => notices.get(place) ?? NOTHING;
  const say = (place: string, next: readonly DownloadNotice[]) => {
    notices.set(place, next);
    for (const listener of [...(shown.get(place) ?? [])]) listener();
  };
  return {
    start(place, ...request) {
      const toast = toaster();
      if (said(place).length > 0) say(place, NOTHING);
      downloadRun(...request).then(
        (saved) => {
          const words = saved && wordsOf(saved);
          if (!words) return;
          if (shown.has(place)) say(place, [...said(place), { ...words, id: ++made }]);
          else toast({ title: words.what, description: words.todo, tone: "error" });
        },
        (error: unknown) =>
          toast({
            title: t("Novi could not download this question"),
            description: errorMessage(error),
            tone: "error",
          }),
      );
    },
    said,
    dismiss: (place, id) =>
      say(
        place,
        said(place).filter((notice) => notice.id !== id),
      ),
    subscribe(place, listener) {
      const listeners = shown.get(place) ?? new Set<() => void>();
      shown.set(place, listeners.add(listener));
      return () => {
        listeners.delete(listener);
        if (listeners.size === 0) shown.delete(place);
      };
    },
  };
}

/** The downloads of the page that calls this, for as long as it is shown. */
export function useDownloads(): Downloads {
  const toast = useToast();
  const latest = useRef(toast);
  latest.current = toast;
  const [downloads] = useState(() => createDownloads(() => latest.current));
  return downloads;
}

/**
 * What is said of the files downloaded from `place`: a line for each that
 * a limit cut, until it is dismissed or another download starts there.
 */
export function DownloadNotices({ downloads, place }: { downloads: Downloads; place: string }) {
  const said = useSyncExternalStore(
    useCallback((listener: () => void) => downloads.subscribe(place, listener), [downloads, place]),
    () => downloads.said(place),
  );
  // Always there, so what comes into it is announced.
  return (
    <div className="run-downloads" role="status">
      {said.map(({ id, what, todo }) => (
        <p key={id}>
          <span>
            {what} {todo}
          </span>
          <IconButton
            size="compact"
            variant="quiet"
            label={t("Dismiss")}
            icon={<X />}
            onClick={() => downloads.dismiss(place, id)}
          />
        </p>
      ))}
    </div>
  );
}
