import { type DownloadFormat, type ResultSet, settingsRoutes } from "@novi/core";
import { useQuery } from "@tanstack/react-query";
import { apiQuery, file } from "../../api/index.ts";
import { t } from "../../i18n/index.ts";
import type { ColumnSort } from "../visualization/contracts.ts";
import type { KeptView } from "../visualization/keptView.ts";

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
 * What a download menu says of how many rows it writes: the server's
 * download limit, from the instance's description (`settingsRoutes.get`),
 * which it holds downloads to. Null until that has come, and then the menu
 * says nothing of it.
 */
export function useDownloadLimitLabel(): string | null {
  const settings = useQuery(apiQuery(settingsRoutes.get));
  const rows = settings.data?.limits.downloadRows;
  return rows === undefined ? null : t("Download up to {count} rows", { count: rows });
}

/**
 * Downloads every row of a run as a file the browser saves: a download
 * route's answer (`runRoutes.downloadQuestion`, `downloadCard`,
 * `downloadAdHoc`), read whole, then handed to the browser under the name
 * the server gives it. Rejects with what went wrong, in words for the
 * person. The request belongs to the session it was sent in: when that
 * ends first, nothing is saved and nothing is said.
 */
export async function downloadRun(
  url: string,
  body: Record<string, unknown> & { format: DownloadFormat },
  fallbackName: string,
): Promise<void> {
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
}

/** Whether a request was stopped on purpose (its session ended), not refused or lost. */
function ended(error: unknown): boolean {
  return (
    typeof error === "object" && error !== null && "name" in error && error.name === "AbortError"
  );
}
