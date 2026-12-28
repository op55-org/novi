import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const FONTS = new URL("../../fonts/", import.meta.url);

/** These are the only fonts available to the rasterizer. */
export const fontFiles = ["latin", "latin-ext"].map((part) =>
  fileURLToPath(new URL(`atkinson-hyperlegible-next-${part}-wght-normal.ttf`, FONTS)),
);

// Both packaged faces have Unicode format 4 cmaps. In each segment a
// nonzero range offset counts bytes from its own word to the glyph array.
// Glyph zero is .notdef, including when applying a delta wraps to zero.
function addFace(file: string, covered: Uint8Array) {
  const data = readFileSync(file);
  const word = (at: number) => data.readUInt16BE(at);
  for (let i = 0; i < word(4); i++) {
    const record = 12 + i * 16;
    if (data.toString("ascii", record, record + 4) !== "cmap") continue;
    const map = data.readUInt32BE(record + 8);
    for (let j = 0; j < word(map + 2); j++) {
      const entry = map + 4 + 8 * j;
      const table = map + data.readUInt32BE(entry + 4);
      if (word(entry) !== 0 || word(table) !== 4) continue;
      const length = word(table + 6);
      for (let offset = 0; offset < length; offset += 2) {
        const end = table + 14 + offset;
        const start = end + length + 2;
        const delta = word(start + length);
        const range = start + 2 * length;
        const distance = word(range);
        for (let code = word(start); code <= word(end); code++) {
          const glyph = distance ? word(range + distance + 2 * (code - word(start))) : code;
          if ((!distance || glyph) && (glyph + delta) & 0xffff) covered[code] = 1;
        }
      }
      return;
    }
  }
}

let coverage: Uint8Array | undefined;
/** Read the cmaps once on the server. Each worker gets a copy of the same bitmap. */
export function fontCoverage() {
  if (!coverage) {
    coverage = new Uint8Array(65536);
    for (const file of fontFiles) addFace(file, coverage);
  }
  return coverage;
}

/** Checked SVG can contain numeric references as well as literal text. */
export function canDraw(coverage: Uint8Array, svg: string) {
  // drawPicture has checked this markup. A title or description is metadata,
  // read by the mail client or screen reader, never rasterized into pixels.
  const text = svg.replace(/<(title|desc)\b[^>]*>[^<]*<\/\1>/g, "");
  if (!coveredText(coverage, text)) return false;
  for (const match of text.matchAll(/&#(x[\da-fA-F]+|\d+);/g)) {
    const ref = match[1] ?? "";
    if (!coverage[ref.startsWith("x") ? Number.parseInt(ref.slice(1), 16) : Number(ref)])
      return false;
  }
  return true;
}

/** Check the full labels too, including any the layout elides. */
export function coveredText(coverage: Uint8Array, text: string) {
  for (const character of text) {
    const code = character.codePointAt(0);
    if (code === undefined || (code >= 32 && !coverage[code])) return false;
  }
  return true;
}
