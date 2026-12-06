import { type DownloadFormat, errorBodySchema, NoviError } from "@novi/core";
import { t } from "../../i18n/index.ts";

/** The most rows a download holds (the server's download limit). */
export const DOWNLOAD_ROWS = 1_000_000;

/**
 * Downloads every row of a run as a file the browser saves: a download
 * route's answer (`runRoutes.downloadQuestion`, `downloadCard`,
 * `downloadAdHoc`), read whole, then handed to the browser under the name
 * the server gives it. Rejects with what went wrong, in words for the
 * person.
 */
export async function downloadRun(
  url: string,
  body: Record<string, unknown> & { format: DownloadFormat },
  fallbackName: string,
): Promise<void> {
  const { format } = body;
  let response: Response;
  try {
    response = await fetch(url, {
      method: "POST",
      credentials: "same-origin",
      headers: {
        Accept: format === "csv" ? "text/csv" : "application/x-ndjson",
        "Content-Type": "application/json",
        // The server refuses a state-changing request without it, as the API client sends it.
        "X-Novi-Request": "1",
      },
      body: JSON.stringify(body),
    });
  } catch (cause) {
    throw new NoviError(
      "unavailable",
      t("Novi's server could not be reached. Check your connection, then try again."),
      {
        cause,
      },
    );
  }
  if (!response.ok) {
    const body = errorBodySchema.safeParse(await response.json().catch(() => null));
    if (body.success) throw new NoviError(body.data.error.code, body.data.error.message);
    throw new NoviError("internal", t("The download failed. Try again."));
  }
  const blob = await response.blob();
  const name =
    fileName(response.headers.get("Content-Disposition")) ??
    `${fallbackName}.${format === "csv" ? "csv" : "jsonl"}`;
  const link = document.createElement("a");
  link.href = URL.createObjectURL(blob);
  link.download = name;
  document.body.append(link);
  link.click();
  link.remove();
  // The browser has the file once the click is handled.
  window.setTimeout(() => URL.revokeObjectURL(link.href), 10_000);
}

/** The file name a `Content-Disposition` header gives, if any. */
function fileName(header: string | null): string | null {
  if (!header) return null;
  const encoded = /filename\*=UTF-8''([^;]+)/i.exec(header);
  if (encoded?.[1]) {
    try {
      return decodeURIComponent(encoded[1]);
    } catch {
      // Fall through to the plain name.
    }
  }
  const plain = /filename="?([^";]+)"?/i.exec(header);
  return plain?.[1] ?? null;
}
