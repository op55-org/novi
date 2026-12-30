import { Image } from "lucide-react";
import { useState } from "react";
import { t } from "../../i18n/index.ts";
import { errorMessage, type MenuEntry, useToast } from "../../ui/index.ts";
import type { PictureFormat, VisualizationPicture } from "./contracts.ts";

/**
 * The drawing on screen as a picture, in a download menu: `onPicture` for
 * the `Visualization` that draws it, and the menu's `entries`, PNG and SVG
 * under their own heading. None where the drawing is not
 * a picture (`onPicture` was given null), or where what is drawn is not
 * `current`. A picture that cannot be written is said in a toast.
 */
export function usePictureMenu(): {
  onPicture: (picture: VisualizationPicture | null) => void;
  entries: (current: boolean) => MenuEntry[];
} {
  const toast = useToast();
  const [picture, onPicture] = useState<VisualizationPicture | null>(null);
  const save = (format: PictureFormat) => () => {
    picture?.save(format).catch((error: unknown) =>
      toast({
        title: t("Novi could not make the picture"),
        description: errorMessage(error),
        tone: "error",
      }),
    );
  };
  return {
    onPicture,
    entries: (current) =>
      picture === null || !current
        ? []
        : [
            { kind: "label", label: t(picture.note ?? "Picture of the chart") },
            { label: t("PNG"), icon: <Image aria-hidden />, onSelect: save("png") },
            { label: t("SVG"), icon: <Image aria-hidden />, onSelect: save("svg") },
          ],
  };
}
