import { NoviError, type ResultSet } from "@novi/core";
import {
  drawPicture,
  type MeasureText,
  PICTURE_SCALE,
  type Picture,
  type ResultStats,
  STATIC_FONT,
  type StoredSettings,
  type VisualizationImplementation,
} from "@novi/viz";
import { locale, t } from "../../../i18n/index.ts";
import type { PictureFormat } from "../contracts.ts";

/**
 * A drawing on screen written as a picture and handed to the browser to
 * save: the result and settings drawn, at a slide's size, in the mode on
 * screen (`drawPicture`), as SVG or as PNG drawn from that SVG on a
 * canvas. Made in the browser; nothing is sent anywhere.
 */
export async function savePicture(
  drawing: {
    implementation: VisualizationImplementation;
    type: string;
    result: ResultSet;
    settings: StoredSettings;
    stats: ResultStats;
    /** The question's or card's name: the picture's title and its file's name. */
    name: string;
  },
  format: PictureFormat,
): Promise<void> {
  const picture = drawPicture(
    drawing.implementation,
    drawing.type,
    drawing.result,
    drawing.settings,
    {
      title: drawing.name,
      theme: shownTheme(),
      locale: locale(),
      translate: t,
      measure: measurer(),
    },
    drawing.stats,
  );
  const file =
    format === "svg" ? new Blob([picture.svg], { type: "image/svg+xml" }) : await pngOf(picture);
  save(file, pictureFileName(drawing.name, format));
}

/** The mode the page shows: the one a person chose, else the system's. */
function shownTheme(): "light" | "dark" {
  const chosen = document.documentElement.dataset.theme;
  if (chosen === "light" || chosen === "dark") return chosen;
  return window.matchMedia?.("(prefers-color-scheme: dark)").matches ? "dark" : "light";
}

/**
 * Text measured on a canvas in the picture's font, a little wide: the
 * page has the font a canvas measures with, and a picture opened
 * elsewhere may draw in one it falls back to. An estimate where the
 * browser gives no canvas.
 */
function measurer(): MeasureText | undefined {
  const context = document.createElement("canvas").getContext("2d");
  if (!context) return undefined;
  return (text, size, weight) => {
    context.font = `${weight} ${size}px ${STATIC_FONT}`;
    return context.measureText(text).width * 1.04;
  };
}

/**
 * The picture as a PNG at `PICTURE_SCALE` image pixels per CSS pixel: the
 * SVG, made that large, drawn as an image (from a `blob:` address, which
 * the page's content security policy allows for images) on a canvas.
 */
async function pngOf(picture: Picture): Promise<Blob> {
  const { width, height } = picture;
  const scaled = {
    width: Math.round(width * PICTURE_SCALE),
    height: Math.round(height * PICTURE_SCALE),
  };
  // The picture's own size is on its root; larger, the browser draws its vectors at that size.
  const svg = picture.svg.replace(
    ` width="${width}" height="${height}"`,
    ` width="${scaled.width}" height="${scaled.height}"`,
  );
  const address = URL.createObjectURL(new Blob([svg], { type: "image/svg+xml" }));
  try {
    const image = new Image();
    image.src = address;
    await image.decode();
    const canvas = document.createElement("canvas");
    canvas.width = scaled.width;
    canvas.height = scaled.height;
    const context = canvas.getContext("2d");
    if (!context) throw unwritable();
    context.drawImage(image, 0, 0, scaled.width, scaled.height);
    return await new Promise<Blob>((done, fail) =>
      canvas.toBlob((blob) => (blob ? done(blob) : fail(unwritable())), "image/png"),
    );
  } catch (error) {
    throw error instanceof NoviError ? error : unwritable();
  } finally {
    URL.revokeObjectURL(address);
  }
}

function unwritable(): NoviError {
  return new NoviError(
    "internal",
    t("This browser could not draw the picture as PNG. Download it as SVG instead."),
  );
}

/** Hands a file to the browser to save under `name`. */
function save(file: Blob, name: string): void {
  const link = document.createElement("a");
  link.href = URL.createObjectURL(file);
  link.download = name;
  document.body.append(link);
  link.click();
  link.remove();
  // The browser has the file once the click is handled.
  window.setTimeout(() => URL.revokeObjectURL(link.href), 10_000);
}

/** The most characters a file's name takes from the question's, as a download of its rows does. */
const MAX_NAME = 120;

/**
 * A picture's file name from the question's or card's name: what a file
 * system refuses taken out, "Chart" where nothing is left.
 */
export function pictureFileName(name: string, format: PictureFormat): string {
  const cleaned =
    name
      .replace(/[\p{Cc}\\/:*?"<>|]+/gu, " ")
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, MAX_NAME)
      .trim() || t("Chart");
  return `${cleaned}.${format}`;
}
