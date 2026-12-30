import { createRequire } from "node:module";
import { crc32, inflateRawSync } from "node:zlib";

/** What is read here of an XML document. */
interface Element {
  getAttribute(name: string): string | null;
  getElementsByTagName(name: string): ArrayLike<Element>;
  textContent: string | null;
}

// Required, for its types bring the browser's into the whole package.
const { DOMParser } = createRequire(import.meta.url)("@xmldom/xmldom") as {
  DOMParser: new (options: {
    errorHandler: Record<"warning" | "error" | "fatalError", (message: string) => void>;
  }) => { parseFromString(text: string, type: string): { documentElement: Element } };
};

/**
 * Reads an Excel file back as a spreadsheet does: by its ZIP directory, then
 * each part as XML, then each cell as the type it says it is of (ECMA-376
 * part 1, 18.3.1.4 and 18.18.11). What the format does not allow throws.
 */

/** A cell: a date is the serial number it is stored as, with the format that shows it. */
export interface Cell {
  type: "text" | "number" | "boolean";
  value: string | number | boolean;
  /** Its number format, where it has one of its own. */
  format?: string;
  bold?: true;
}

export interface Workbook {
  sheet: string;
  /** The names in the header row. */
  header: string[];
  /** The rows after it, each cell by its place; a missing cell is null. */
  rows: (Cell | null)[][];
  /** The columns' widths, in characters. */
  widths: number[];
  /** How many rows stay in view. */
  frozen: number;
}

/** The entries of a ZIP file, by name, each checked against what its header and the directory say. */
export function unzip(file: Buffer): Map<string, Buffer> {
  const end = file.lastIndexOf(Buffer.from("PK\x05\x06", "latin1"));
  if (end < 0) throw new Error("The file has no ZIP directory: it is cut short.");
  const entries = new Map<string, Buffer>();
  let at = file.readUInt32LE(end + 16);
  for (let left = file.readUInt16LE(end + 10); left > 0; left--) {
    if (file.readUInt32LE(at) !== 0x02014b50) throw new Error("The directory is broken.");
    const [crc, compressed, size] = [16, 20, 24].map((field) => file.readUInt32LE(at + field));
    const [named, extra, comment] = [28, 30, 32].map((field) => file.readUInt16LE(at + field));
    const start = file.readUInt32LE(at + 42);
    const name = file.toString("utf8", at + 46, at + 46 + (named ?? 0));
    if (file.readUInt32LE(start) !== 0x04034b50)
      throw new Error(`${name} is not where it is said.`);
    // The version, the flags, and the method are the same in both places.
    if (!file.subarray(start + 4, start + 10).equals(file.subarray(at + 6, at + 12))) {
      throw new Error(`The header of ${name} differs from the directory.`);
    }
    const from = start + 30 + file.readUInt16LE(start + 26) + file.readUInt16LE(start + 28);
    const data = file.subarray(from, from + (compressed ?? 0));
    const content = file.readUInt16LE(at + 10) === 8 ? inflateRawSync(data) : data;
    if (content.length !== size || crc32(content) !== crc) throw new Error(`${name} is damaged.`);
    entries.set(name, content);
    at += 46 + (named ?? 0) + (extra ?? 0) + (comment ?? 0);
  }
  return entries;
}

function xml(content: Buffer | undefined, name: string): Element {
  if (content === undefined) throw new Error(`The file has no ${name}.`);
  const fault = (message: string) => {
    throw new Error(`${name}: ${message}`);
  };
  const text = new TextDecoder("utf-8", { fatal: true }).decode(content);
  const { documentElement } = new DOMParser({
    errorHandler: { warning: fault, error: fault, fatalError: fault },
  }).parseFromString(text, "application/xml");
  return documentElement;
}

const all = (within: Element, name: string): Element[] =>
  Array.from(within.getElementsByTagName(name));

/** Text as `ST_Xstring` has it, its escapes read. */
const unescaped = (text: string): string =>
  text.replace(/_x([0-9a-fA-F]{4})_/g, (_, code: string) =>
    String.fromCharCode(Number.parseInt(code, 16)),
  );

function place(reference: string): { column: number; row: number } {
  const [, letters = "", row] = /^([A-Z]+)(\d+)$/.exec(reference) ?? [];
  const column = [...letters].reduce((sum, letter) => sum * 26 + letter.charCodeAt(0) - 64, 0);
  return { column: column - 1, row: Number(row) };
}

export function readWorkbook(file: Buffer): Workbook {
  const parts = unzip(file);
  // Each part is named in the package's list of types, and leads on to the next.
  const types = all(xml(parts.get("[Content_Types].xml"), "[Content_Types].xml"), "Override");
  for (const type of types) {
    const part = type.getAttribute("PartName")?.slice(1) ?? "";
    if (!parts.has(part)) throw new Error(`The file names ${part}, and has none.`);
  }
  const workbook = xml(parts.get("xl/workbook.xml"), "xl/workbook.xml");
  const styles = xml(parts.get("xl/styles.xml"), "xl/styles.xml");
  const formats = new Map([
    ["49", "@"],
    ["1", "0"],
  ]);
  for (const format of all(styles, "numFmt")) {
    formats.set(format.getAttribute("numFmtId") ?? "", format.getAttribute("formatCode") ?? "");
  }
  const bold = all(styles, "font").map((font) => all(font, "b").length > 0);
  const looks = all(all(styles, "cellXfs")[0] as Element, "xf").map((look) => ({
    format: formats.get(look.getAttribute("numFmtId") ?? ""),
    bold: bold[Number(look.getAttribute("fontId"))] === true,
  }));
  const sheet = xml(parts.get("xl/worksheets/sheet1.xml"), "the sheet");

  const views = all(workbook, "workbookView").length;
  if (!(Number(all(sheet, "sheetView")[0]?.getAttribute("workbookViewId")) < views)) {
    throw new Error("The sheet's view is of a window the workbook has not.");
  }

  const rows = all(sheet, "row").map((row, index) => {
    if (Number(row.getAttribute("r")) !== index + 1) throw new Error("The rows are out of order.");
    const cells: (Cell | null)[] = [];
    for (const cell of all(row, "c")) {
      const at = place(cell.getAttribute("r") ?? "");
      if (at.row !== index + 1 || at.column < cells.length) throw new Error("A cell is misplaced.");
      while (cells.length < at.column) cells.push(null);
      const type = cell.getAttribute("t") || "n";
      const look = looks[Number(cell.getAttribute("s") || 0)];
      const shown = {
        ...(look?.format === undefined ? {} : { format: look.format }),
        ...(look?.bold ? { bold: true as const } : {}),
      };
      if (all(cell, "f").length > 0) throw new Error("A cell is a formula.");
      if (type === "inlineStr") {
        const text = all(cell, "t")[0] as Element;
        const raw = text.textContent ?? "";
        // A reader drops the blanks at a text's ends unless it says to keep them.
        const kept = text.getAttribute("xml:space") === "preserve" ? raw : raw.trim();
        cells.push({ type: "text", value: unescaped(kept), ...shown });
      } else {
        const text = all(cell, "v")[0]?.textContent ?? "";
        if (type === "b") cells.push({ type: "boolean", value: text === "1", ...shown });
        else if (type === "n" && text !== "" && Number.isFinite(Number(text)))
          cells.push({ type: "number", value: Number(text), ...shown });
        else throw new Error(`A cell of type ${type} holds "${text}".`);
      }
    }
    return cells;
  });
  const [head = [], ...body] = rows;
  if (head.some((cell) => cell?.bold !== true)) throw new Error("The header is not bold.");
  return {
    sheet: all(workbook, "sheet")[0]?.getAttribute("name") ?? "",
    header: head.map((cell) => String(cell?.value)),
    rows: body,
    widths: all(sheet, "col").map((column) => Number(column.getAttribute("width"))),
    frozen: Number(all(sheet, "pane")[0]?.getAttribute("ySplit") ?? 0),
  };
}

/** A serial number's day and time, as a spreadsheet's calendar counts from 1899-12-30. */
export const dayOf = (serial: unknown): string =>
  new Date(Math.round((Number(serial) - 25_569) * 86_400_000)).toISOString().slice(0, -1);
