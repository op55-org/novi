import type { DownloadFormat } from "@novi/core";
import { Download } from "lucide-react";
import { t } from "../../i18n/index.ts";
import type { MenuEntry } from "../../ui/index.ts";
import { useDownloadLimitLabel } from "./download.ts";

/**
 * What a download menu offers, the same wherever an answer is: its rows as
 * a file `download` starts, headed by what can end one, and `picture`, the
 * entries for the drawing on screen (`usePictureMenu`). The file most people
 * want comes first, and the one for programs last. Without `download` only
 * the picture is offered.
 */
export function useDownloadEntries(): (
  download: ((format: DownloadFormat) => void) | null,
  picture: readonly MenuEntry[],
) => MenuEntry[] {
  const limit = useDownloadLimitLabel();
  return (download, picture) => {
    if (download === null) return [...picture];
    const rows = (label: string, format: DownloadFormat): MenuEntry => ({
      label,
      icon: <Download aria-hidden />,
      onSelect: () => download(format),
    });
    const apart: MenuEntry[] = picture.length === 0 ? [] : [{ kind: "separator" }];
    return [
      ...(limit === null ? [] : [{ kind: "label" as const, label: limit }]),
      rows(t("Excel"), "xlsx"),
      rows(t("CSV"), "csv"),
      ...apart,
      ...picture,
      ...apart,
      rows(t("JSON lines"), "jsonl"),
    ];
  };
}
