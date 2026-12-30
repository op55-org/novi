import {
  type DownloadFormat,
  type DownloadOutcome,
  type InstanceLimits,
  NoviError,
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
 * (`settingsRoutes.get`). Null until that has come, and where `answer`, the
 * answer on screen to what would be downloaded, is whole and within the
 * rows of a file: the file then holds what is seen.
 */
export function useDownloadLimitLabel(): (
  answer: Pick<ResultSet, "truncated" | "rowCount"> | null,
) => string | null {
  const limits = useQuery(apiQuery(settingsRoutes.get)).data?.limits;
  return (answer) =>
    limits === undefined ||
    (answer !== null && !answer.truncated && answer.rowCount <= limits.downloadRows)
      ? null
      : limitsWords(limits);
}

const limitsWords = (limits: InstanceLimits): string =>
  t("Download up to {count} rows, {size} ({rowSize} a row), in {time}", {
    count: limits.downloadRows,
    size: uploadSize(limits.downloadBytes),
    rowSize: uploadSize(limits.downloadRowBytes),
    time: formatDuration(limits.downloadMs),
  });

/** A download whose file began, once it has ended or broken. */
export interface EndedDownload {
  /** The file's name. */
  file: string;
  /** Whether the browser was given it to save: only a file read to its end is. */
  saved: boolean;
  /** How the download ended, as the server says; null where that could not be learned. */
  outcome: DownloadOutcome | null;
}

/**
 * How long to wait before asking again how a download ended while the
 * server cannot answer: a restart, which breaks its downloads, takes
 * seconds.
 */
const ASK_AGAIN_MS = [1_000, 2_000, 4_000, 8_000];

/** The type of file each format is, as a route is asked for it. */
const TYPES: Record<DownloadFormat, string> = {
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  csv: "text/csv",
  jsonl: "application/jsonl",
};

/**
 * Downloads every row of a run as a file the browser saves: a download
 * route's answer (`runRoutes.downloadQuestion`, `downloadCard`,
 * `downloadAdHoc`), read whole, then handed to the browser under the name
 * the server gives it. One that breaks before its end is not saved, so
 * nobody takes a part for the file. Neither the file nor the break says
 * why it holds what it does, so the server is asked once it is over
 * (`runRoutes.downloadOutcome`). Rejects with what went wrong, in words for
 * the person, where no file began. The requests belong to the session they
 * were sent in: when that ends first, nothing more is saved or said, and it
 * resolves with nothing.
 */
export async function downloadRun(
  url: string,
  body: Record<string, unknown> & { format: DownloadFormat },
  fallbackName: string,
): Promise<EndedDownload | undefined> {
  const { format } = body;
  try {
    const answer = await file(url, body, TYPES[format]);
    const name = answer.name ?? `${fallbackName}.${format}`;
    if (answer.blob !== null) save(answer.blob, name);
    return {
      file: name,
      saved: answer.blob !== null,
      outcome: answer.download === null ? null : await outcomeOf(answer.download, answer.signal),
    };
  } catch (error) {
    if (ended(error)) return;
    throw error;
  }
}

/** Hands the browser a file to save as `name`. */
function save(blob: Blob, name: string): void {
  const link = document.createElement("a");
  link.href = URL.createObjectURL(blob);
  link.download = name;
  document.body.append(link);
  link.click();
  link.remove();
  // The browser has the file once the click is handled.
  window.setTimeout(() => URL.revokeObjectURL(link.href), 10_000);
}

/**
 * How download `id` ended, as the server says, asked again for a while
 * where it cannot be reached or is starting; null where it does not say.
 * Rejects only once `session` has ended.
 */
async function outcomeOf(id: string, session: AbortSignal): Promise<DownloadOutcome | null> {
  for (const wait of [...ASK_AGAIN_MS, null]) {
    session.throwIfAborted();
    try {
      return await call(runRoutes.downloadOutcome, { params: { id } }, { signal: session });
    } catch (error) {
      if (ended(error)) throw error;
      const later = error instanceof NoviError && error.code === "unavailable";
      if (!later || wait === null) return null;
    }
    await new Promise((resolve) => window.setTimeout(resolve, wait));
  }
  return null;
}

/** Whether a request was stopped on purpose (its session ended), not refused or lost. */
function ended(error: unknown): boolean {
  return (
    typeof error === "object" && error !== null && "name" in error && error.name === "AbortError"
  );
}
