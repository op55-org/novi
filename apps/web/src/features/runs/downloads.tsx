import "./runs.css";
import { X } from "lucide-react";
import { useCallback, useRef, useState, useSyncExternalStore } from "react";
import { t } from "../../i18n/index.ts";
import { errorMessage, IconButton, useToast } from "../../ui/index.ts";
import { downloadRun, type EndedDownload } from "./download.ts";

/** What is said of a file that is not, or may not be, all of its answer. */
interface DownloadNotice {
  id: number;
  /** What the file holds, naming it, or why there is none. */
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
   * said there of earlier ones goes. One that is refused before its file
   * begins says so in a toast. One whose place is no longer on the page
   * when it ends or breaks says in a toast what it would have said there.
   */
  start(place: string, ...request: Parameters<typeof downloadRun>): void;
  /** What is said at `place`, oldest first: the same array until that changes. */
  said(place: string): readonly DownloadNotice[];
  dismiss(place: string, id: number): void;
  /** Shows `place` until the returned function is called; `listener` hears what is said there change. */
  subscribe(place: string, listener: () => void): () => void;
}

const NOTHING: readonly DownloadNotice[] = [];

type Words = Omit<DownloadNotice, "id">;

/** What to say of a download that is over, or null where its file has every row. */
function wordsOf({ file, saved, outcome }: EndedDownload): Words | null {
  // One the server says failed is incomplete however its answer ended on the way here.
  if (!saved || outcome?.state === "failed") return brokenWords(file, saved, outcome);
  if (outcome === null) {
    return {
      what: t("Novi could not check whether “{file}” has every row.", { file }),
      todo: t("Download it again to find out."),
    };
  }
  if (outcome.state === "whole") return null;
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

/**
 * What to say of a file that broke before its end: that it is incomplete,
 * then why, after how many rows, and what to do, by the code its download
 * failed with. Where the server knows of no failure (it wrote the file to
 * its end, was killed, or does not say), it is the connection that broke.
 */
function brokenWords(file: string, saved: boolean, outcome: EndedDownload["outcome"]): Words {
  const incomplete = saved
    ? t("“{file}” is incomplete.", { file })
    : t("“{file}” is incomplete and was not saved.", { file });
  const said = (why: string, todo: string): Words => ({ what: `${incomplete} ${why}`, todo });
  if (outcome?.state !== "failed") {
    return said(t("The connection to Novi closed before its end."), t("Download it again."));
  }
  const count = outcome.rows;
  switch (outcome.code) {
    case "query-timeout":
      return said(
        t("Its download reached the time limit after {count} rows.", { count }),
        t("Narrow it with a filter, or ask an administrator to raise the limit."),
      );
    case "query-cancelled":
      return said(
        t("Its download was stopped after {count} rows.", { count }),
        t("Download it again."),
      );
    case "datasource-unavailable":
      return said(
        t("Its data source stopped answering after {count} rows.", { count }),
        t("Download it again. If that fails too, ask an administrator to check the data source."),
      );
    case "query-failed":
      return said(
        t("Its data source stopped with an error after {count} rows.", { count }),
        t("Download it again, or narrow it with a filter."),
      );
    default:
      return said(
        t("Its download failed after {count} rows.", { count }),
        t("Download it again. If that fails too, tell an administrator."),
      );
  }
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
        (ended) => {
          const words = ended && wordsOf(ended);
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
 * a limit cut or that broke, until it is dismissed or another download
 * starts there.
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
