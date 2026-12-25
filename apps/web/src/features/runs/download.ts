import {
  type DownloadFormat,
  type DownloadOutcome,
  type ResultSet,
  runRoutes,
  settingsRoutes,
  uploadSize,
} from "@novi/core";
import { useQuery } from "@tanstack/react-query";
import { apiQuery, call, file } from "../../api/index.ts";
import { t } from "../../i18n/index.ts";
import type { ColumnSort } from "../visualization/contracts.ts";
import type { KeptView } from "../visualization/keptView.ts";
import { formatDuration } from "./RunStatus.tsx";

/**
 * The order a download of a table that reads on follows, as its route
 * takes it: the sort on screen, and for a table of SQL its answer's sealed
 * columns (`ResultSet.sealedColumns`), which the server reads it by.
 */
export interface DownloadSort {
  sort: ColumnSort[];
  columns?: string;
}

/**
 * How a table on screen is downloaded: in the sort a person gave it where
 * it reads on (`KeptView.downloadSort`), else in the question's own order
 * (undefined). `answer` is the answer the table shows.
 */
export function downloadSortOf(
  view: KeptView | undefined,
  answer: ResultSet | null | undefined,
): DownloadSort | undefined {
  const sort = view?.downloadSort();
  if (sort === undefined) return undefined;
  const columns = answer?.sealedColumns;
  return columns === undefined ? { sort } : { sort, columns };
}

/**
 * What a download menu says of what can end the file: every limit the
 * server holds a download to, from the instance's description
 * (`settingsRoutes.get`). Null until that has come, and then the menu says
 * nothing of it.
 */
export function useDownloadLimitLabel(): string | null {
  const limits = useQuery(apiQuery(settingsRoutes.get)).data?.limits;
  if (limits === undefined) return null;
  return t("Download up to {count} rows, {size} ({rowSize} a row), in {time}", {
    count: limits.downloadRows,
    size: uploadSize(limits.downloadBytes),
    rowSize: uploadSize(limits.downloadRowBytes),
    time: formatDuration(limits.downloadMs),
  });
}

/** A file the browser was given to save. */
export interface SavedDownload {
  /** The name it was saved under. */
  file: string;
  /** How its download ended, as the server says; null where that could not be learned. */
  outcome: DownloadOutcome | null;
}

/**
 * Downloads every row of a run as a file the browser saves: a download
 * route's answer (`runRoutes.downloadQuestion`, `downloadCard`,
 * `downloadAdHoc`), read whole, then handed to the browser under the name
 * the server gives it. The file cannot say whether a limit cut it, so the
 * server is asked once it is saved (`runRoutes.downloadOutcome`). Rejects
 * with what went wrong, in words for the person, where there is no file.
 * The requests belong to the session they were sent in: when that ends
 * first, nothing more is saved or said, and it resolves with nothing.
 */
export async function downloadRun(
  url: string,
  body: Record<string, unknown> & { format: DownloadFormat },
  fallbackName: string,
): Promise<SavedDownload | undefined> {
  const { format } = body;
  let answer: Awaited<ReturnType<typeof file>>;
  try {
    answer = await file(url, body, format === "csv" ? "text/csv" : "application/x-ndjson");
  } catch (error) {
    if (ended(error)) return;
    throw error;
  }
  const link = document.createElement("a");
  link.href = URL.createObjectURL(answer.blob);
  link.download = answer.name ?? `${fallbackName}.${format === "csv" ? "csv" : "jsonl"}`;
  document.body.append(link);
  link.click();
  link.remove();
  // The browser has the file once the click is handled.
  window.setTimeout(() => URL.revokeObjectURL(link.href), 10_000);
  const saved = { file: link.download, outcome: null };
  if (answer.download === null) return saved;
  try {
    const params = { id: answer.download };
    return { ...saved, outcome: await call(runRoutes.downloadOutcome, { params }) };
  } catch (error) {
    return ended(error) ? undefined : saved;
  }
}

/** Whether a request was stopped on purpose (its session ended), not refused or lost. */
function ended(error: unknown): boolean {
  return (
    typeof error === "object" && error !== null && "name" in error && error.name === "AbortError"
  );
}
