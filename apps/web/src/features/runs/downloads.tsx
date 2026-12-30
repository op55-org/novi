import "./runs.css";
import { EXCEL_LIMITS, type ResultSet } from "@novi/core";
import { X } from "lucide-react";
import { useCallback, useRef, useState, useSyncExternalStore } from "react";
import { formatAsOf } from "../../i18n/format.ts";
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
 * The downloads a page starts, and what is said of each under the answer
 * it was started from (`DownloadNotices`). An answer is the result the
 * runner gave, by its identity: a run again gives another, though it reads
 * the same, and what was said leaves with the one it was said of. Nothing
 * is said of a file that has every row.
 */
export interface Downloads {
  /**
   * Starts a download of `answer`'s rows, as `downloadRun` takes it; what
   * was said of its earlier ones goes. Null where the answer to what is
   * downloaded is not on the page. One that is refused before its file
   * begins says so in a toast. One whose answer is not on the page when it
   * ends or breaks says in a toast what it would have said there. That one
   * and one that another download of its answer has followed say when they
   * were started, for the later file may have the same name.
   */
  start(answer: ResultSet | null, ...request: Parameters<typeof downloadRun>): void;
  /** What is said under `answer`, oldest first: the same array until that changes. */
  said(answer: ResultSet): readonly DownloadNotice[];
  dismiss(answer: ResultSet, id: number): void;
  /** Shows `answer` until the returned function is called; `listener` hears what is said of it change. */
  subscribe(answer: ResultSet, listener: () => void): () => void;
}

const NOTHING: readonly DownloadNotice[] = [];

type Words = Omit<DownloadNotice, "id">;

/** What to say of a download that is over, or null where its file has every row. */
function wordsOf({ file, format, saved, outcome }: EndedDownload): Words | null {
  // One the server says failed is incomplete however its answer ended on the way here.
  if (!saved || outcome?.state === "failed") return brokenWords(file, saved, outcome);
  if (outcome === null) {
    return {
      what: t("Novi could not check whether “{file}” has every row.", { file }),
      todo: t("Download it again to find out."),
    };
  }
  if (outcome.state === "whole") return null;
  const excel = format === "xlsx";
  const todo = {
    rows: () =>
      // Past Excel's own last row no limit of the server's helps.
      excel && outcome.rows >= EXCEL_LIMITS.rows
        ? t("An Excel file holds no more. Download it as CSV.")
        : t("Narrow it with a filter, or ask an administrator to raise the limit."),
    bytes: () => t("Narrow it with a filter, or choose fewer columns."),
    value: () =>
      excel
        ? t("The next row holds a value too long for an Excel file. Download it as CSV.")
        : t("The next row is too large to download. Leave out its largest column."),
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
  const notices = new WeakMap<ResultSet, readonly DownloadNotice[]>();
  /** The latest download of an answer. */
  const latest = new WeakMap<ResultSet, symbol>();
  const shown = new Map<ResultSet, Set<() => void>>();
  let made = 0;
  const said = (answer: ResultSet) => notices.get(answer) ?? NOTHING;
  const say = (answer: ResultSet, next: readonly DownloadNotice[]) => {
    notices.set(answer, next);
    for (const listener of [...(shown.get(answer) ?? [])]) listener();
  };
  return {
    start(answer, ...request) {
      const toast = toaster();
      const began = new Date().toISOString();
      const download = Symbol();
      if (answer !== null) {
        latest.set(answer, download);
        if (said(answer).length > 0) say(answer, NOTHING);
      }
      downloadRun(...request).then(
        (ended) => {
          const words = ended && wordsOf(ended);
          if (!words) return;
          const { what } = words;
          const started = t("Its download started at {time}.", { time: formatAsOf(began) });
          const dated = `${started} ${words.todo}`;
          if (answer !== null && shown.has(answer)) {
            const todo = latest.get(answer) === download ? words.todo : dated;
            say(answer, [...said(answer), { what, todo, id: ++made }]);
          } else toast({ title: what, description: dated, tone: "error" });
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
    dismiss: (answer, id) =>
      say(
        answer,
        said(answer).filter((notice) => notice.id !== id),
      ),
    subscribe(answer, listener) {
      const listeners = shown.get(answer) ?? new Set<() => void>();
      shown.set(answer, listeners.add(listener));
      return () => {
        listeners.delete(listener);
        if (listeners.size === 0) shown.delete(answer);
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
 * What is said of the files downloaded from `answer`, the one shown above
 * it (null while there is none): a line for each that a limit cut or that
 * broke, until it is dismissed, another download of the answer starts, or
 * another answer takes its place.
 */
export function DownloadNotices({
  downloads,
  answer,
}: {
  downloads: Downloads;
  answer: ResultSet | null;
}) {
  const said = useSyncExternalStore(
    useCallback(
      (listener: () => void) =>
        answer === null ? () => undefined : downloads.subscribe(answer, listener),
      [downloads, answer],
    ),
    () => (answer === null ? NOTHING : downloads.said(answer)),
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
            onClick={() => answer !== null && downloads.dismiss(answer, id)}
          />
        </p>
      ))}
    </div>
  );
}
