import { Image } from "lucide-react";
import { t } from "../../i18n/index.ts";
import type { MenuEntry } from "../../ui/index.ts";
import type { PictureFormat, VisualizationPicture } from "./contracts.ts";

/**
 * A download menu's entries for the drawing on screen as a picture, after
 * its rows: SVG and PNG under their own heading. None where the drawing is
 * not one (`Visualization`'s `onPicture` gave null). `onFailed` hears why
 * a picture could not be written, to say so.
 */
export function pictureEntries(
  picture: VisualizationPicture | null,
  onFailed: (error: unknown) => void,
): MenuEntry[] {
  if (picture === null) return [];
  const save = (format: PictureFormat) => () => {
    picture.save(format).catch(onFailed);
  };
  return [
    { kind: "separator" },
    { kind: "label", label: t(picture.note ?? "Picture of the chart") },
    { label: t("SVG"), icon: <Image aria-hidden />, onSelect: save("svg") },
    { label: t("PNG"), icon: <Image aria-hidden />, onSelect: save("png") },
  ];
}
