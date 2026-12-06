import type { DownloadFormat } from "@novi/core";
import { file } from "../../api/index.ts";

/** The most rows a download holds (the server's download limit). */
export const DOWNLOAD_ROWS = 1_000_000;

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
