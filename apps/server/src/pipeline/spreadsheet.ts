import { type DriverValue, exactText, type FileColumn } from "@novi/connectors";
import {
  clockStart,
  EXCEL_LIMITS,
  NoviError,
  RESULT_READERS,
  zonedParts,
  zonedToEpoch,
  zoneOffset,
} from "@novi/core";
import { fileColumnNames } from "@novi/query";
import { zipStream } from "../platform/zip.ts";
import { bytePieces, PIECE_BYTES } from "./stream.ts";

/**
 * An answer's rows as an Excel workbook of one sheet (ECMA-376, Office Open
 * XML), written as they come: no workbook, sheet, or table of shared texts
 * is held. Only the text of the first `SAMPLE_ROWS` rows waits, for the
 * widths of the columns, which a sheet says before its rows.
 *
 * What a cell holds, by its value:
 *
 * | Value | Cell |
 * | --- | --- |
 * | A number of at most 15 digits, or one the source holds as a double | A number |
 * | Any other number | Text, digit for digit: Excel shows and keeps 15 |
 * | A day | A date |
 * | A date and time | A date and time to the millisecond, on the report zone's clock as on screen: Excel has no zones |
 * | A time of day of whole milliseconds, without a zone | A time: a fraction of a day |
 * | One Excel's calendar cannot hold (before 1900-03-01, past 9999) | Text, as a CSV has it |
 * | Yes and no | A boolean |
 * | Text, and all else | Text, never a formula: a formula is another element |
 * | Nothing | No cell |
 */

/** A column as a sheet writes it. */
export interface SheetColumn extends FileColumn {
  displayName: string;
}

export interface SheetOptions {
  columns: readonly SheetColumn[];
  /** What the sheet is named after. */
  name: string;
  /** The zone the answer's times are shown in. */
  timeZone: string;
  /** The zone that times stored without one are of. */
  sourceTimeZone: string;
}

/** How a sheet is written. Its bytes come in the order these are called. */
export interface Sheet {
  /** What the file begins with, before any row. */
  head(): Uint8Array;
  /** A row's text, or null where a text of it is more than a cell holds. */
  row(values: readonly DriverValue[]): string | null;
  /** The bytes of rows' `text`, some of which may come with later rows'; with the `last`, the file's end. */
  pieces(text: string, last: boolean): AsyncGenerator<Uint8Array>;
  /** Lets go of what the sheet holds, where it is not written to its end. */
  close(): void;
}

/** zlib's fastest: a sheet's text repeats itself, and a slower level costs far more than it saves. */
const COMPRESSION = 1;
/** How many rows the widths of the columns are taken from. */
const SAMPLE_ROWS = 100;
/** A column's width, in characters. */
const MIN_WIDTH = 9;
const MAX_WIDTH = 60;

const DAY_MS = 86_400_000;
/** The serial number of 1970-01-01, counting days from 1899-12-30. */
const EPOCH_SERIAL = 25_569;
/** Excel has a 29 February 1900 that never was: only from 1 March are its serial numbers the calendar's. */
const FIRST_DAY = Date.UTC(1900, 2, 1);
const PAST_LAST_DAY = Date.UTC(10_000, 0, 1);
/** The least and most Excel's own numbers reach; nearer zero it reads zero. */
const LEAST = 2.2251e-308;
const MOST = 9.99999999999999e307;
/** Significant digits Excel shows and keeps of a number. */
const DIGITS = 15;

/** The cell formats, by their place in the styles' `cellXfs`. */
const STYLE = {
  header: 1,
  text: 2,
  whole: 3,
  day: 4,
  time: 5,
  fineTime: 6,
  clock: 7,
  fineClock: 8,
} as const;
/**
 * A text up to this long is formatted as Text, so that editing its cell
 * keeps it one (`007`, `=1+1`). Older Excels show `####` for a longer text
 * so formatted; it stays as plain as Excel's own.
 */
const FORMATTED_TEXT = 255;

const XML = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n`;
const MAIN = "http://schemas.openxmlformats.org/spreadsheetml/2006/main";
const RELATIONSHIPS = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
const PACKAGE = "http://schemas.openxmlformats.org/package/2006";
const SPREADSHEET = "application/vnd.openxmlformats-officedocument.spreadsheetml";

const CONTENT_TYPES = `${XML}<Types xmlns="${PACKAGE}/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="${SPREADSHEET}.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="${SPREADSHEET}.worksheet+xml"/><Override PartName="/xl/styles.xml" ContentType="${SPREADSHEET}.styles+xml"/></Types>`;
const PACKAGE_RELS = `${XML}<Relationships xmlns="${PACKAGE}/relationships"><Relationship Id="rId1" Type="${RELATIONSHIPS}/officeDocument" Target="xl/workbook.xml"/></Relationships>`;
const WORKBOOK_RELS = `${XML}<Relationships xmlns="${PACKAGE}/relationships"><Relationship Id="rId1" Type="${RELATIONSHIPS}/worksheet" Target="worksheets/sheet1.xml"/><Relationship Id="rId2" Type="${RELATIONSHIPS}/styles" Target="styles.xml"/></Relationships>`;
const workbook = (name: string) =>
  `${XML}<workbook xmlns="${MAIN}" xmlns:r="${RELATIONSHIPS}"><bookViews><workbookView/></bookViews><sheets><sheet name="${escaped(name).replaceAll('"', "&quot;")}" sheetId="1" r:id="rId1"/></sheets></workbook>`;

/** The formats of `STYLE`, in its order; 49 is Excel's Text, and 1 a whole number in full. */
const CELL_FORMATS = [
  "",
  ` fontId="1" applyFont="1"`,
  ` numFmtId="49" applyNumberFormat="1"`,
  ` numFmtId="1" applyNumberFormat="1"`,
  ` numFmtId="164" applyNumberFormat="1"`,
  ` numFmtId="165" applyNumberFormat="1"`,
  ` numFmtId="166" applyNumberFormat="1"`,
  ` numFmtId="167" applyNumberFormat="1"`,
  ` numFmtId="168" applyNumberFormat="1"`,
];
const FONT = `<sz val="11"/><name val="Calibri"/><family val="2"/>`;
const STYLES = `${XML}<styleSheet xmlns="${MAIN}"><numFmts count="5"><numFmt numFmtId="164" formatCode="yyyy\\-mm\\-dd"/><numFmt numFmtId="165" formatCode="yyyy\\-mm\\-dd\\ hh:mm:ss"/><numFmt numFmtId="166" formatCode="yyyy\\-mm\\-dd\\ hh:mm:ss.000"/><numFmt numFmtId="167" formatCode="hh:mm:ss"/><numFmt numFmtId="168" formatCode="hh:mm:ss.000"/></numFmts><fonts count="2"><font>${FONT}</font><font><b/>${FONT}</font></fonts><fills count="2"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill></fills><borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders><cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs><cellXfs count="${CELL_FORMATS.length}">${CELL_FORMATS.map(
  (format) =>
    `<xf${format.includes("numFmtId") ? "" : ` numFmtId="0"`}${format.includes("fontId") ? "" : ` fontId="0"`} fillId="0" borderId="0" xfId="0"${format}/>`,
).join(
  "",
)}</cellXfs><cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles></styleSheet>`;

/** What text may need rewriting for; most has none of it. */
const MARKED = /[&<>\p{Cc}\ud800-\udfff\ufffe\uffff]|_x[0-9a-f]{4}/iu;
/** What an XML document cannot hold, or, for a carriage return, would read as another character. */
const REFUSED = "\\u0000-\\u0008\\u000b-\\u001f\\ufffe\\uffff\\p{Surrogate}";
/**
 * An underscore that would begin an escape: where the text itself has one
 * whole, or has one but for its end and then a character that is escaped,
 * whose escape begins with that end.
 */
const LIKE_AN_ESCAPE = new RegExp(`_(?=x[0-9a-fA-F]{4}[_${REFUSED}])`, "gu");
const REFUSED_EACH = new RegExp(`[${REFUSED}]`, "gu");

/**
 * Text as the format writes it (`ST_Xstring`): a character XML refuses as
 * `_xHHHH_`, and an underscore that would be read as beginning one so too.
 */
function escaped(text: string): string {
  if (!MARKED.test(text)) return text;
  return text
    .replace(LIKE_AN_ESCAPE, "_x005F_")
    .replace(
      REFUSED_EACH,
      (character) => `_x${character.charCodeAt(0).toString(16).toUpperCase().padStart(4, "0")}_`,
    )
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
}

/** A name Excel takes for a sheet: at most 31 characters, without those it refuses. */
export function sheetName(name: string): string {
  const cleaned = name
    .replace(/[\p{Cc}\p{Surrogate}\ufffe\uffff\\/?*[\]:]+/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
  let cut = "";
  for (const character of cleaned) {
    if (cut.length + character.length > 31) break;
    cut += character;
  }
  // Nor may it begin or end with an apostrophe, or be the name Excel keeps for its own.
  cut = cut.replace(/^[' ]+|[' ]+$/g, "");
  if (cut === "") return "Rows";
  return cut.toLowerCase() === "history" ? `${cut} 1` : cut;
}

/** A column's letters: A to Z, AA, and on to XFD. */
function letters(index: number): string {
  let name = "";
  for (let left = index + 1; left > 0; left = Math.floor((left - 1) / 26)) {
    name = String.fromCharCode(65 + ((left - 1) % 26)) + name;
  }
  return name;
}

/** Characters drawn about two wide: East Asian scripts and emoji. */
const WIDE =
  /[\u1100-\u115f\u2e80-\ua4cf\uac00-\ud7a3\uf900-\ufaff\ufe30-\ufe6f\uff00-\uff60]|\p{Extended_Pictographic}/gu;

/** About how wide `text` is drawn, in characters: its longest line. */
function widthOf(text: string): number {
  let widest = 0;
  // Past the widest column nothing is told by more of a text.
  for (const line of text.slice(0, 1000).split("\n")) {
    widest = Math.max(widest, line.length + (line.match(WIDE)?.length ?? 0));
  }
  return widest;
}

/** Numbers written the short way: read back they are the same, whatever they are. */
const SHORT_NUMBER = /^-?(?:0|[1-9]\d*)(?:\.\d+)?$/;
/** A number as its sign, whole part, fraction and exponent; not one with zeros before it, which are part of a code. */
const NUMBER = /^[+-]?(0|[1-9]\d*)?(?:\.(\d*))?(?:e[+-]?\d+)?$/i;

/** Whether Excel's numbers reach `value`, which they do not at a double's own ends. */
const inReach = (value: number): boolean =>
  value === 0 || (Math.abs(value) >= LEAST && Math.abs(value) <= MOST);

/**
 * The number a cell holds for `text`, or null where it would not keep all
 * its digits. `double`: the source holds a double, whose digits are its own.
 */
function numberOf(text: string, double: boolean): number | null {
  const parts = NUMBER.exec(text);
  if (parts === null || (!parts[1] && !parts[2])) return null;
  const value = Number(text);
  // One too small for a double reads as zero, though its digits are not.
  if (!inReach(value) || (value === 0 && /[1-9]/.test(`${parts[1] ?? ""}${parts[2] ?? ""}`))) {
    return null;
  }
  if (double) return value;
  const whole = parts[1] === undefined || parts[1] === "0" ? "" : parts[1];
  let end = parts[2]?.length ?? 0;
  while (end > 0 && parts[2]?.[end - 1] === "0") end--;
  let digits = (parts[2] ?? "").slice(0, end);
  if (whole === "") digits = digits.replace(/^0+/, "");
  return whole.length + digits.length <= DIGITS ? value : null;
}

/** A time of day as engines write one, to its fraction of a second. */
const TIME_OF_DAY = /^([01]\d|2[0-3]):([0-5]\d)(?::([0-5]\d)(?:\.(\d+))?)?$/;

/**
 * The milliseconds from midnight of a time of day; null for one that says
 * more than that (a finer fraction, a zone) and for a length of time past a day.
 */
function clockOf(text: string): number | null {
  const [, hour, minute, second = "0", fraction = ""] = TIME_OF_DAY.exec(text) ?? [];
  if (hour === undefined || /[1-9]/.test(fraction.slice(3))) return null;
  const seconds = (Number(hour) * 60 + Number(minute)) * 60 + Number(second);
  return seconds * 1000 + Number(fraction.slice(0, 3).padEnd(3, "0"));
}

const CLOCK = { clockStart, zonedParts, zonedToEpoch };

/** Whether one cell holds `text`: its characters, and its lines. */
function fitsCell(text: string): boolean {
  if (text.length > EXCEL_LIMITS.characters) return false;
  if (text.length <= EXCEL_LIMITS.lineFeeds) return true;
  let feeds = 0;
  for (let at = text.indexOf("\n"); at >= 0; at = text.indexOf("\n", at + 1)) feeds++;
  return feeds <= EXCEL_LIMITS.lineFeeds;
}

/** Refuses an answer no sheet can hold, before its file begins. */
export function requireSheet(columns: readonly SheetColumn[]): void {
  if (columns.length > EXCEL_LIMITS.columns) {
    throw new NoviError(
      "query-too-large",
      `An Excel file holds at most ${EXCEL_LIMITS.columns.toLocaleString("en-US")} columns, and this answer has ${columns.length.toLocaleString("en-US")}. Download it as CSV.`,
    );
  }
  if (!fileColumnNames(columns).every(fitsCell)) {
    throw new NoviError(
      "query-too-large",
      "A column's name does not fit in a cell of Excel. Download the answer as CSV.",
    );
  }
}

/** Begins a sheet of `options.columns`, which `requireSheet` has let through. */
export function sheet({ columns, name, timeZone, sourceTimeZone }: SheetOptions): Sheet {
  const zip = zipStream(COMPRESSION);
  const widths: number[] = columns.map(() => 0);
  const places = columns.map((_, index) => `<c r="${letters(index)}`);
  /** The row written last; the header is the first. */
  let at = 0;
  /** The first rows' text, until the columns' widths are said. */
  let sample: string | null = "";

  /** A cell whose text fits, drawn about `width` wide. */
  const cell = (column: number, attributes: string, content: string, width: number): string => {
    if (sample !== null && width > (widths[column] ?? 0)) widths[column] = width;
    return `${places[column]}${at}"${attributes}>${content}</c>`;
  };
  const textCell = (column: number, text: string, style: number): string | null => {
    if (!fitsCell(text)) return null;
    const kept = /^\s|\s$|\n/.test(text) ? ` xml:space="preserve"` : "";
    const format = style === STYLE.text && text.length > FORMATTED_TEXT ? "" : ` s="${style}"`;
    return cell(
      column,
      `${format} t="inlineStr"`,
      `<is><t${kept}>${escaped(text)}</t></is>`,
      sample === null ? 0 : widthOf(text),
    );
  };
  const numberCell = (column: number, text: string, style: number): string =>
    cell(column, style === 0 ? "" : ` s="${style}"`, `<v>${text}</v>`, text.length);
  /** A number as it stands: a whole one of 12 digits or more, which Excel would write with an exponent, in full. */
  const numeric = (column: number, value: number): string => {
    const long = Math.abs(value) >= 1e11 && Math.abs(value) < 1e15 && Number.isInteger(value);
    return numberCell(column, String(value), long ? STYLE.whole : 0);
  };
  /** What the report zone's clock reads for a time, as milliseconds from 1970; null where Excel has none. */
  const wallOf = (value: DriverValue, time: NonNullable<FileColumn["time"]>): number | null => {
    // A day is a day in every zone.
    const read =
      time === "date"
        ? RESULT_READERS.readTime(value, time, "UTC", CLOCK)
        : RESULT_READERS.readTime(
            value,
            time,
            time === "report-local" ? timeZone : sourceTimeZone,
            CLOCK,
          );
    if (typeof read !== "number") return null;
    const wall = Math.floor(time === "date" ? read : read + zoneOffset(read, timeZone));
    return wall >= FIRST_DAY && wall < PAST_LAST_DAY ? wall : null;
  };
  /** A value's cell where it is not text: null where text is what it is. */
  const typedCell = (index: number, value: DriverValue, column: FileColumn): string | null => {
    if (column.time !== null) {
      const wall = wallOf(value, column.time);
      if (wall === null) return null;
      const style =
        column.time === "date" ? STYLE.day : wall % 1000 === 0 ? STYLE.time : STYLE.fineTime;
      const width = style === STYLE.day ? 10 : style === STYLE.time ? 19 : 23;
      return cell(index, ` s="${style}"`, `<v>${wall / DAY_MS + EPOCH_SERIAL}</v>`, width);
    }
    if (column.baseType === "boolean" || typeof value === "boolean") {
      const flag = RESULT_READERS.flag(value);
      return flag === undefined ? null : cell(index, ` t="b"`, `<v>${flag ? 1 : 0}</v>`, 5);
    }
    if (typeof value === "number") {
      const double = column.baseType === "float" || !Number.isInteger(value);
      const held = Number.isFinite(value) && (double ? inReach(value) : Math.abs(value) < 1e15);
      return held ? numeric(index, value) : null;
    }
    if (typeof value === "bigint") {
      const read = numberOf(value.toString(), column.baseType === "float");
      return read === null ? null : numeric(index, read);
    }
    if (typeof value !== "string") return null;
    const { baseType } = column;
    if (baseType === "time") {
      const clock = clockOf(value);
      if (clock === null) return null;
      const whole = clock % 1000 === 0;
      const style = whole ? STYLE.clock : STYLE.fineClock;
      return cell(index, ` s="${style}"`, `<v>${clock / DAY_MS}</v>`, whole ? 8 : 12);
    }
    if (baseType !== "integer" && baseType !== "decimal" && baseType !== "float") return null;
    // Few enough characters to be few enough digits, and to need no exponent.
    if (value.length < 12 && SHORT_NUMBER.test(value)) return numberCell(index, value, 0);
    const read = numberOf(value, baseType === "float");
    return read === null ? null : numeric(index, read);
  };

  const row = (cells: (index: number, column: SheetColumn) => string | null): string | null => {
    at++;
    let line = `<row r="${at}">`;
    for (const [index, column] of columns.entries()) {
      const written = cells(index, column);
      if (written === null) {
        // A row that is not written takes no number.
        at--;
        return null;
      }
      line += written;
    }
    return `${line}</row>`;
  };
  const header = fileColumnNames(columns);
  const headerRow = row((index) => textCell(index, header[index] ?? "", STYLE.header)) ?? "";

  /** The sheet up to its rows, its columns as wide as what is known of them. */
  const opening = (): string => {
    const cols = widths.map((width, index) => {
      const fits = Math.min(MAX_WIDTH, Math.max(MIN_WIDTH, width + 2));
      return `<col min="${index + 1}" max="${index + 1}" width="${fits}" customWidth="1"/>`;
    });
    return `${XML}<worksheet xmlns="${MAIN}"><sheetViews><sheetView tabSelected="1" workbookViewId="0"><pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/><selection pane="bottomLeft" activeCell="A2" sqref="A2"/></sheetView></sheetViews>${cols.length === 0 ? "" : `<cols>${cols.join("")}</cols>`}<sheetData>${headerRow}`;
  };
  /** After the rows: no mark on each long number for being kept as text. */
  const closing = (): string => {
    const all = `A1:${letters(Math.max(0, columns.length - 1))}${at}`;
    return `</sheetData><ignoredErrors><ignoredError sqref="${all}" numberStoredAsText="1"/></ignoredErrors></worksheet>`;
  };

  return {
    head() {
      return Buffer.concat([
        zip.entry("[Content_Types].xml", CONTENT_TYPES),
        zip.entry("_rels/.rels", PACKAGE_RELS),
        zip.entry("xl/workbook.xml", workbook(sheetName(name))),
        zip.entry("xl/_rels/workbook.xml.rels", WORKBOOK_RELS),
        zip.entry("xl/styles.xml", STYLES),
        zip.open("xl/worksheets/sheet1.xml"),
      ]);
    },
    row: (values) =>
      row((index, column) => {
        const value = values[index] ?? null;
        if (value === null) return "";
        return (
          typedCell(index, value, column) ??
          textCell(index, exactText(value, column) ?? "", STYLE.text)
        );
      }),
    async *pieces(text, last) {
      let ready = text;
      if (sample !== null) {
        sample += text;
        if (!last && at <= SAMPLE_ROWS && sample.length < PIECE_BYTES) return;
        ready = opening() + sample;
        sample = null;
      }
      if (last) ready += closing();
      for (const piece of bytePieces(ready)) yield* await zip.write(piece);
      if (last) yield* await zip.end();
    },
    close: zip.close,
  };
}
