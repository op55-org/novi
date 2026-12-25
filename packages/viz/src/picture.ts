import { NoviError, type ResultSet } from "@novi/core";
import { estimateText, type MeasureText, renderToSVG } from "herceg";
import type {
  Drawing,
  Notice,
  NumberTile,
  ProgressTile,
  StoredSettings,
  TileDrawing,
  TrendTile,
  VisualizationImplementation,
  VizContext,
} from "./contracts.ts";
import { chartToSVG, type Drawn, drawingToSVG, drawWith } from "./draw.ts";
import { linesText, noticeTexts } from "./notices.ts";
import { omissionNotices } from "./omissions.ts";
import { type ResultStats, resultStats } from "./stats.ts";
import { pictureColors, STATIC_FONT } from "./theme.ts";
import { english, type Translate, wordsOf } from "./words.ts";

/**
 * A drawing as a picture: a standalone SVG document of its title, the
 * drawing as it is drawn, and under it what it says of itself
 * (`Drawn.notices`) as text a reader sees, in the drawing's words, and
 * last the instant its data is of (`dataTime`), since a picture leaves the
 * app that could say it. The web
 * app writes it as SVG, or draws it on a canvas for PNG; it runs anywhere,
 * so scheduled reports can write the same.
 *
 * The document says how it looks in presentation attributes alone: no
 * style elements or attributes, no scripts, and nothing that loads from
 * elsewhere, so it draws alike opened by itself, inlined in a page under a
 * strict content security policy, or drawn as an image.
 */

/**
 * The size a picture is laid out at, in CSS pixels: a 16:9 slide's size
 * in points, so on a whole slide a pixel is a point, and its text reads as
 * it does on screen.
 */
export const PICTURE_SIZE = { width: 960, height: 540 } as const;

/** Image pixels per CSS pixel of a picture written as PNG: 1920 by 1080 for a slide. */
export const PICTURE_SCALE = 2;

/** The width in CSS pixels of `text` set at `size` pixels in a weight (400 regular, 650 bold). */
type Measure = (text: string, size: number, weight: number) => number;

/** Herceg's measure of text in a CSS font, as the picture sets its text: its font at a size and weight. */
const inPictureFont =
  (measure: MeasureText): Measure =>
  (text, size, weight) =>
    measure(text, `${weight} ${size}px ${STATIC_FONT}`);

/** How a picture is made. */
export interface PictureOptions {
  /**
   * What it is called: the question's name, or a dashboard card's title.
   * Drawn over the picture unless the settings give a title of their own.
   * Text from a person or a database, written as text.
   */
  title: string;
  /** A report can set the notices and data time as ordinary text beside the image. */
  separateNotes?: boolean;
  /** The mode it is drawn in: the one on screen. */
  theme: "light" | "dark";
  /** BCP 47 locale numbers and dates are written in. */
  locale: string;
  /** Translates the words the drawing writes itself; English when left out. */
  translate?: Translate | undefined;
  /** Its size in CSS pixels, `PICTURE_SIZE` where left out; it grows taller where its words need room. */
  width?: number | undefined;
  height?: number | undefined;
  /**
   * Measures text in a CSS font (Herceg's `MeasureText`), so the title and
   * the notices wrap to the picture's width and the chart lays out its
   * own words alike: in a page, Herceg's `measurer(document)`. Herceg's
   * estimate (`estimateText`) where left out.
   */
  measure?: MeasureText | undefined;
}

/** A picture of a drawing. */
export interface Picture {
  /** A standalone SVG document. */
  svg: string;
  /** The SVG's accessible description as text, including tile values, a chart's goal, and notices. */
  description: string;
  /** Its size in CSS pixels. */
  width: number;
  height: number;
  /** What it says of itself under the drawing, in that order. */
  notices: Notice[];
}

/**
 * Whether a drawing can be written as a picture: charts, tiles, and
 * self-drawn visualizations whose renderer writes SVG. Tables and pivot
 * tables cannot: a picture holds the rows that fit in it, which for most
 * results is not the answer; their rows are downloaded as files instead.
 */
export function drawsAsPicture(drawing: Drawing): boolean {
  return (
    drawing.kind === "chart" ||
    drawing.kind === "tile" ||
    (drawing.kind === "element" && drawing.renderer.toSVG !== undefined)
  );
}

/** Padding around what the picture holds, in CSS pixels. */
const PAD = 24;
/** The title: the type's Title role. */
const TITLE = { size: 20, weight: 650, line: 28, lines: 3 } as const;
/** The settings' description under the title. */
const DESCRIPTION = { size: 14, weight: 400, line: 20, lines: 3 } as const;
/** The notices: the type's Small role. */
const NOTE = { size: 12.5, weight: 400, line: 18 } as const;
/** The least height the drawing keeps, however much is said around it. */
const LEAST_DRAWING = 280;
/**
 * How far a chart's box is set in from the picture's sides: Herceg pads
 * what it draws by about 8 pixels of its own, so its legend and axis
 * start under the title.
 */
const INSET = PAD - 8;

/**
 * A result drawn as a picture with an implementation: drawn as `drawWith`
 * draws it, in one mode for output without a page, at the room the
 * picture leaves it under its title and over its notices. Refuses with
 * `unsupported` what `drawWith` refuses (a column it was saved with is
 * gone, a result it cannot draw) and a drawing that is not written as a
 * picture (`drawsAsPicture`).
 */
export function drawPicture(
  implementation: VisualizationImplementation,
  type: string,
  result: ResultSet,
  stored: StoredSettings,
  options: PictureOptions,
  stats: ResultStats = resultStats(result),
): Picture {
  const width = Math.round(options.width ?? PICTURE_SIZE.width);
  const height = Math.round(options.height ?? PICTURE_SIZE.height);
  const measureText = options.measure ?? estimateText;
  const measure = inPictureFont(measureText);
  const context = (room: number): VizContext => ({
    timeZone: result.timeZone,
    locale: options.locale,
    width: width - 2 * INSET,
    height: room,
    mode: "static",
    theme: options.theme,
    translate: options.translate,
  });
  // Drawn once for what it says, then again at the room its words leave it.
  const first = drawWith(implementation, type, result, stored, context(height), stats);
  if (!drawsAsPicture(first.drawing)) {
    throw new NoviError(
      "unsupported",
      "A table is not written as a picture. Download its rows instead.",
    );
  }
  const inner = width - 2 * PAD;
  const named = settingText(first.settings, "title") || options.title.trim();
  const title = wrap(named, inner, TITLE.size, TITLE.weight, measure, TITLE.lines);
  const about = wrap(
    settingText(first.settings, "description"),
    inner,
    DESCRIPTION.size,
    DESCRIPTION.weight,
    measure,
    DESCRIPTION.lines,
  );
  const header = title.length * TITLE.line + about.length * DESCRIPTION.line;
  const top = header === 0 ? PAD / 2 : PAD + header + PAD / 2;
  const say = wordsOf({ translate: options.translate ?? english(), locale: options.locale });
  const when = dataTime(result, options.locale, say);
  const notesOf = (notices: readonly Notice[]) =>
    (options.separateNotes ? [] : [...noticeTexts(notices), when]).map((text) =>
      wrap(text, inner, NOTE.size, NOTE.weight, measure),
    );
  const notesHeight = (notes: readonly string[][]) =>
    notes.length === 0
      ? 0
      : PAD / 2 +
        notes.reduce((sum, lines) => sum + lines.length * NOTE.line, 0) +
        4 * notes.length;
  const room = Math.max(
    LEAST_DRAWING,
    height - top - notesHeight(notesOf(first.notices)) - PAD / 2,
  );
  const drawn = drawWith(implementation, type, result, stored, context(room), stats);
  const colors = pictureColors(options.theme);

  const parts: string[] = [];
  let y = PAD;
  for (const line of title) {
    parts.push(textAt(PAD, baseline(y, TITLE), line, TITLE, colors.ink));
    y += TITLE.line;
  }
  for (const line of about) {
    parts.push(textAt(PAD, baseline(y, DESCRIPTION), line, DESCRIPTION, colors.muted));
    y += DESCRIPTION.line;
  }
  // A tile's words line up with the title by their own padding; a drawing's by its box.
  const box =
    drawn.drawing.kind === "tile"
      ? { x: 0, y: top, width, height: room }
      : { x: INSET, y: top, width: width - 2 * INSET, height: room };
  const notices = [...drawn.notices];
  parts.push(drawingPart(drawn, result, context(room), box, colors, measureText, say, notices));
  // Only the finished layout knows which axes fit at the picture's width.
  const notes = notesOf(notices);
  const total = Math.max(height, Math.ceil(top + room + notesHeight(notes) + PAD / 2));
  y = top + room + PAD / 2;
  for (const lines of notes) {
    for (const line of lines) {
      parts.push(textAt(PAD, baseline(y, NOTE), line, NOTE, colors.muted));
      y += NOTE.line;
    }
    y += 4;
  }

  const described =
    drawn.drawing.kind === "tile"
      ? [spoken(drawn.drawing, say)]
      : drawn.drawing.kind === "chart"
        ? linesText(drawn.drawing.lines ?? [])
        : [];
  const description = [...described, ...noticeTexts(notices), when].filter(Boolean).join(" ");
  const svg = xmlText(
    [
      `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${total}"`,
      ` viewBox="0 0 ${width} ${total}" role="img"`,
      ` font-family="${escapeText(STATIC_FONT)}" direction="ltr">`,
      named === "" ? "" : `<title>${escapeText(named)}</title>`,
      options.separateNotes || description === "" ? "" : `<desc>${escapeText(description)}</desc>`,
      `<rect width="${width}" height="${total}" fill="${colors.card}"/>`,
      ...parts,
      "</svg>",
    ].join(""),
  );
  checkPicture(svg);
  return { svg, description, width, height: total, notices };
}

/**
 * The instant a result's data is of, in words: when the copy it read was
 * taken, for a source Novi copies (`asOf`); else when its data source
 * answered (`computedAt`). Written in the result's zone, which the picture
 * names, so a reader anywhere reads the same instant.
 */
function dataTime(
  result: Pick<ResultSet, "asOf" | "computedAt" | "timeZone">,
  locale: string,
  say: Translate,
): string {
  const instant = new Date(result.asOf ?? result.computedAt);
  if (Number.isNaN(instant.getTime())) return "";
  const options: Intl.DateTimeFormatOptions = {
    year: "numeric",
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
    timeZoneName: "short",
  };
  let when: string;
  try {
    when = new Intl.DateTimeFormat(locale, { ...options, timeZone: result.timeZone }).format(
      instant,
    );
  } catch {
    // A zone this runtime does not know: the instant in UTC, named so.
    when = new Intl.DateTimeFormat(locale, { ...options, timeZone: "UTC" }).format(instant);
  }
  return say("Data as of {when}", { when });
}

/** A text setting of resolved settings, trimmed; empty where there is none. */
function settingText(settings: unknown, key: string): string {
  if (settings === null || typeof settings !== "object" || !(key in settings)) return "";
  const value = (settings as Record<string, unknown>)[key];
  return typeof value === "string" ? value.trim() : "";
}

type Colors = ReturnType<typeof pictureColors>;
type Box = { x: number; y: number; width: number; height: number };

/** The drawing, in its box of the picture. */
function drawingPart(
  drawn: Drawn,
  result: ResultSet,
  context: VizContext,
  box: Box,
  colors: Colors,
  measureText: MeasureText,
  say: Translate,
  notices: Notice[],
): string {
  const measure = inPictureFont(measureText);
  const { drawing } = drawn;
  const size = { width: box.width, height: box.height };
  if (drawing.kind === "chart") {
    // The picture's title is drawn over it, once.
    const { title: _title, ...options } = drawing.options;
    const svg = chartToSVG({ ...drawing, options }, size, measureText, (report) => {
      notices.push(...omissionNotices(report, drawing, result, say));
    });
    return placed(svg, box);
  }
  if (drawing.kind === "tile") return tilePart(drawing, box, colors, measure, say);
  return placed(drawingToSVG(drawn, result, context), box);
}

/** A standalone SVG document as an element of another, at a box's place and size. */
function placed(svg: string, box: Box): string {
  const start = svg.indexOf("<svg");
  if (start === -1)
    throw new NoviError("internal", "A drawing written as SVG has no <svg> element.");
  const open = /^<svg\b([^>]*)>/.exec(svg.slice(start));
  if (open === null) throw new NoviError("internal", "A drawing's SVG could not be read.");
  const attributes = (open[1] ?? "")
    .replace(/\s(x|y|width|height)="[^"]*"/g, "")
    .replace(/\s(x|y|width|height)='[^']*'/g, "");
  const at = `<svg x="${box.x}" y="${box.y}" width="${box.width}" height="${box.height}"`;
  return `${at}${attributes}>${svg.slice(start + open[0].length)}`;
}

/** A tile written as SVG: the number as large as its box allows, its words, and its line or bar. */
function tilePart(
  drawing: TileDrawing,
  box: Box,
  colors: Colors,
  measure: Measure,
  say: Translate,
): string {
  const { tile } = drawing;
  const inner = box.width - 2 * PAD;
  const largest = tile.type === "number" ? 96 : 72;
  const valueSize = fitted(tile.text, inner, Math.min(largest, box.height * 0.32), measure);
  const value = { size: valueSize, weight: 650, line: Math.round(valueSize * 1.15) };
  const label = { size: 18, weight: 400, line: 26 };
  const small = { size: 14, weight: 400, line: 20 };
  const strong = { size: 14, weight: 650, line: 20 };
  const parts: string[] = [];
  const blocks = tileBlocks(tile, value.line, label.line, small.line, box.height);
  let y = box.y + Math.max(PAD, (box.height - blocks.total) / 2);
  parts.push(textAt(box.x + PAD, baseline(y, value), tile.text, value, colors.ink));
  y += value.line + 4;
  const labelText = tile.type === "trend" ? `${tile.label} · ${tile.period}` : tile.label;
  parts.push(
    textAt(
      box.x + PAD,
      baseline(y, label),
      ellipsized(labelText, inner, label, measure),
      label,
      colors.muted,
    ),
  );
  y += label.line;
  if (tile.type === "trend") {
    if (tile.changeText !== null) {
      y += 6;
      const tone = tile.good === null ? colors.muted : tile.good ? colors.good : colors.bad;
      parts.push(arrow(box.x + PAD, y + 2, tile.direction, tone));
      const at = box.x + PAD + 22;
      parts.push(textAt(at, baseline(y, strong), tile.changeText, strong, tone));
      if (tile.previousText !== null) {
        const versus = say("vs. {value} in {period}", {
          value: tile.previousText,
          period: tile.previousPeriod ?? "",
        });
        const after = at + measure(tile.changeText, strong.size, strong.weight) + 8;
        parts.push(textAt(after, baseline(y, small), versus, small, colors.muted));
      }
      y += small.line;
    }
    if (tile.sparkline !== null && blocks.line > 0) {
      y += 12;
      const line = renderToSVG({ ...tile.sparkline, width: inner, height: blocks.line });
      parts.push(placed(line, { x: box.x + PAD, y, width: inner, height: blocks.line }));
    }
  } else if (tile.type === "progress") {
    y += 10;
    const share = tile.share === null ? 0 : Math.max(0, Math.min(1, tile.share));
    parts.push(
      `<rect x="${box.x + PAD}" y="${y}" width="${inner}" height="12" rx="4" fill="${colors.well}"/>`,
    );
    if (share > 0) {
      parts.push(
        `<rect x="${box.x + PAD}" y="${y}" width="${round(inner * share)}" height="12" rx="4" fill="${escapeText(tile.color)}"/>`,
      );
    }
    y += 12 + 8;
    const reached = tile.share !== null && tile.share >= 1;
    const words = reached
      ? say("{share} of the goal of {goal}: reached", {
          share: tile.shareText,
          goal: tile.goalText,
        })
      : say("{share} of the goal of {goal}", { share: tile.shareText, goal: tile.goalText });
    parts.push(textAt(box.x + PAD, baseline(y, small), words, small, colors.muted));
  }
  return parts.join("");
}

/** How tall a tile's parts are, and the height its line takes, in its box. */
function tileBlocks(
  tile: NumberTile | TrendTile | ProgressTile,
  value: number,
  label: number,
  small: number,
  height: number,
): { total: number; line: number } {
  let total = value + 4 + label;
  if (tile.type === "progress") total += 10 + 12 + 8 + small;
  if (tile.type !== "trend") return { total, line: 0 };
  if (tile.changeText !== null) total += 6 + small;
  if (tile.sparkline === null) return { total, line: 0 };
  const line = Math.max(0, Math.min(140, height - 2 * PAD - total - 12));
  return { total: total + (line > 0 ? 12 + line : 0), line };
}

/** A trend's arrow, as Lucide draws "trending-up" and "trending-down" (ISC License), 16 pixels square. */
function arrow(x: number, y: number, direction: TrendTile["direction"], color: string): string {
  const paths =
    direction === "up"
      ? ["M22 7 13.5 15.5 8.5 10.5 2 17", "M16 7h6v6"]
      : direction === "down"
        ? ["M22 17 13.5 8.5 8.5 13.5 2 7", "M16 17h6v-6"]
        : ["M5 12h14"];
  const drawn = paths.map((d) => `<path d="${d}"/>`).join("");
  return `<g transform="translate(${x} ${y}) scale(0.6667)" fill="none" stroke="${color}" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${drawn}</g>`;
}

/** What a tile says, in one sentence: its picture's description. */
function spoken({ tile }: TileDrawing, say: Translate): string {
  switch (tile.type) {
    case "number":
      return `${tile.label} ${tile.text}`;
    case "trend": {
      const change =
        tile.changeText === null
          ? ""
          : say(", {change} against {previous} in {period}", {
              change: tile.changeText,
              previous: tile.previousText ?? "",
              period: tile.previousPeriod ?? "",
            });
      return `${tile.label} ${tile.text} ${say("in {period}", { period: tile.period })}${change}`;
    }
    case "progress":
      return say("{label} {value}, {share} of the goal of {goal}", {
        label: tile.label,
        value: tile.text,
        share: tile.shareText,
        goal: tile.goalText,
      });
  }
}

/** The largest size, up to `most`, at which `text` fits `width` in the bold weight. */
function fitted(text: string, width: number, most: number, measure: Measure): number {
  let size = Math.max(20, Math.floor(most));
  while (size > 20 && measure(text, size, 650) > width) size -= 2;
  return size;
}

/** Where text of a role sits: its baseline in a line starting at `top`. */
function baseline(top: number, role: { size: number; line: number }): number {
  return round(top + role.line / 2 + role.size * 0.35);
}

/** One line of text, as text. */
function textAt(
  x: number,
  y: number,
  text: string,
  role: { size: number; weight: number },
  fill: string,
): string {
  const weight = role.weight === 400 ? "" : ` font-weight="${role.weight}"`;
  return `<text x="${round(x)}" y="${round(y)}" font-size="${role.size}"${weight} fill="${fill}">${escapeText(text)}</text>`;
}

function round(value: number): number {
  return Math.round(value * 100) / 100;
}

/**
 * Text broken into lines no wider than `width`: at spaces, and inside a
 * word only where the word alone is wider. Past `most` lines, the last one
 * ends with an ellipsis.
 */
export function wrap(
  text: string,
  width: number,
  size: number,
  weight: number,
  measure: Measure,
  most = Number.POSITIVE_INFINITY,
): string[] {
  const fits = (line: string) => measure(line, size, weight) <= width;
  const lines: string[] = [];
  for (const paragraph of text.split("\n")) {
    const words = paragraph.split(/\s+/).filter((word) => word !== "");
    let line = "";
    for (const word of words) {
      const next = line === "" ? word : `${line} ${word}`;
      if (fits(next)) {
        line = next;
        continue;
      }
      if (line !== "") lines.push(line);
      // A word wider than a line is broken where it must be, a character at least to a line.
      let rest = Array.from(word);
      while (rest.length > 1 && !fits(rest.join(""))) {
        let cut = rest.length - 1;
        while (cut > 1 && !fits(rest.slice(0, cut).join(""))) cut--;
        lines.push(rest.slice(0, cut).join(""));
        rest = rest.slice(cut);
      }
      line = rest.join("");
    }
    if (line !== "") lines.push(line);
  }
  if (lines.length <= most) return lines;
  const kept = lines.slice(0, most);
  const last = kept.length - 1;
  kept[last] = withEllipsis(kept[last] ?? "", width, { size, weight }, measure);
  return kept;
}

/** Text cut short with an ellipsis where it is wider than `width`. */
function ellipsized(
  text: string,
  width: number,
  role: { size: number; weight: number },
  measure: Measure,
): string {
  return measure(text, role.size, role.weight) <= width
    ? text
    : withEllipsis(text, width, role, measure);
}

/** Text ending with an ellipsis, cut as short as it must be to fit `width` so. */
function withEllipsis(
  text: string,
  width: number,
  role: { size: number; weight: number },
  measure: Measure,
): string {
  let kept = Array.from(text);
  const written = () => `${kept.join("").trimEnd()}…`;
  while (kept.length > 0 && measure(written(), role.size, role.weight) > width) {
    kept = kept.slice(0, -1);
  }
  return written();
}

/**
 * Text as SVG text content or an attribute's value: markup escaped, and
 * the characters XML does not allow left out, so no text from a person or
 * a database can make a picture's markup, or break it.
 */
function xmlText(text: string): string {
  return text.replace(
    // biome-ignore lint/suspicious/noControlCharactersInRegex: these are the characters XML refuses.
    /[\u0000-\u0008\u000B\u000C\u000E-\u001F￾￿]|[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g,
    "",
  );
}

/** XML-safe text for a label or a quoted attribute. */
export function escapeText(text: string) {
  return xmlText(text)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

// The vocabulary of Herceg's static SVG renderer and Novi's picture writer.
const pictureElements = new Set([
  "svg",
  "title",
  "desc",
  "defs",
  "clipPath",
  "g",
  "rect",
  "path",
  "circle",
  "line",
  "text",
  "tspan",
  "linearGradient",
  "stop",
  "image",
]);

/** Check the markup of a static picture before download or rasterization. */
export function checkPicture(svg: string): void {
  // Read one tag at a time, including quoted '>' characters. Text between
  // tags and labels can describe markup without becoming markup themselves.
  const element = /<\/?([A-Za-z]+)(?=[\s/>])/y;
  const attribute = /\s+([\w:.-]+)\s*=\s*(?:"([^"<]*)"|'([^'<]*)')/y;
  const end = /\s*\/?>/y;
  for (let at = svg.indexOf("<"); at >= 0; at = svg.indexOf("<", end.lastIndex)) {
    element.lastIndex = at;
    const tag = element.exec(svg)?.[1];
    if (!tag || !pictureElements.has(tag)) refuse();
    end.lastIndex = element.lastIndex;
    for (;;) {
      attribute.lastIndex = end.lastIndex;
      if (end.test(svg)) break;
      const match = attribute.exec(svg);
      if (!match?.[1]) refuse();
      end.lastIndex = attribute.lastIndex;
      const key = match[1];
      const value = match[2] ?? match[3] ?? "";
      if (key === "xmlns") {
        if (value !== "http://www.w3.org/2000/svg") refuse();
        continue;
      }
      if (key === "xmlns:xlink") {
        if (value !== "http://www.w3.org/1999/xlink") refuse();
        continue;
      }
      if (key.includes(":") && key !== "xlink:href") refuse();
      const name = key === "xlink:href" ? "href" : key;
      if (
        /^on/i.test(name) ||
        /^style$/i.test(name) ||
        (/^href$/i.test(name) && !/^(?:#|data:image\/(?:png|jpeg|webp);base64,)/i.test(value)) ||
        (/@import|url\(\s*["']?(?!#)|\\/i.test(value) && !/^aria-|^data-/i.test(name))
      )
        refuse();
    }
  }
  function refuse(): never {
    throw new NoviError(
      "unsupported",
      "This visualization draws something a picture cannot hold, so it is not written as one.",
    );
  }
}
