import type { FieldDisplay, FieldRule } from "herceg/fields";
import { displayOf } from "herceg/fields";
import { columnNamed, isMeasure, isNumber, type VizColumn } from "../columns.ts";
import type { BuildInput } from "../contracts.ts";
import { carriedAsDigits, digitsOf, exactColumn, writeDigits } from "../exact.ts";
import { fieldKind, formatOf } from "../fields.ts";
import type { PanelControl } from "../panel.ts";
import { type CommonSettings, columnTitle, readCommon, type SettingsReader } from "../settings.ts";
import type { HercegTable } from "../table.ts";

/**
 * What the visualizations of one number share: number, trend, progress,
 * and gauge each show one value of a column, named and written as the
 * column's display says.
 */
export interface SingleSettings extends CommonSettings {
  /** The column whose value is shown. */
  value: string | null;
  /** The words under the number; the column's name by default. */
  label: string;
  /** Write large numbers short ("1.2M"): always, never, or where the card is narrow. */
  compact: "auto" | "on" | "off";
}

/** The number to show by default: the first measure, else the first number. */
export function defaultValue(columns: readonly VizColumn[]): string | null {
  return (columns.find(isMeasure) ?? columns.find(isNumber))?.name ?? null;
}

export function readSingle(reader: SettingsReader, columns: readonly VizColumn[]): SingleSettings {
  const common = readCommon(reader);
  const value = reader.column("value", isNumber, () => defaultValue(columns));
  return {
    ...common,
    value,
    label: reader.text("label", columnTitle(columns, common.columns, value)),
    compact: reader.choice("compact", ["auto", "on", "off"] as const, "auto"),
  };
}

export const singleControls = (): PanelControl[] => [
  {
    kind: "column",
    key: "value",
    label: "Number",
    accepts: { families: ["number"] },
    min: 1,
    max: 1,
    owns: ["label"],
  },
  { kind: "text", key: "label", label: "Label" },
  {
    kind: "choice",
    key: "compact",
    label: "Large numbers",
    options: [
      { value: "auto", label: "Short when the card is narrow" },
      { value: "on", label: "Always short (1.2M)" },
      { value: "off", label: "Always in full" },
    ],
  },
];

/** A number field's value at a row, null where missing. */
export function numberAt(table: HercegTable, field: string, row: number): number | null {
  if (row < 0 || row >= table.length) return null;
  const value = table.numbers(field)[row] ?? Number.NaN;
  return Number.isNaN(value) ? null : value;
}

/** A format of a field display: Intl options, or a pattern. */
type FormatSpec = Exclude<NonNullable<FieldDisplay["format"]>, false>;

/** Intl formats are compacted in place; patterns (durations, units) are written in full. */
export function compactFormat(format: FormatSpec | undefined): FormatSpec | undefined {
  const compact = {
    notation: "compact",
    maximumFractionDigits: 1,
    minimumFractionDigits: 0,
  } as const;
  if (format === undefined) return compact;
  if (typeof format !== "object") return undefined;
  const keys = Object.keys(format);
  if (keys.some((key) => ["number", "time", "duration", "si", "binary"].includes(key)))
    return undefined;
  if ("style" in format && format.style === "percent") return undefined;
  return { ...format, ...compact } as FormatSpec;
}

/**
 * The least magnitude Novi shortens ("1.2K"): below it a value is written
 * in full, to its significant digits, so shortening never writes a value
 * that is not zero as zero, nor changes its sign.
 */
export const SHORTENED_FROM = 1000;

/**
 * A column's value written in full, and short where it is large (at least
 * `SHORTENED_FROM`), as tiles show it; a smaller value's short text is
 * its full one.
 */
export function writeValue(
  input: Pick<BuildInput<unknown>, "fields" | "context" | "result">,
  rules: readonly FieldRule[],
  column: VizColumn,
  value: number | null,
): Written {
  const settings = { locale: input.context.locale, timeZone: input.result.timeZone };
  const kind = fieldKind(column);
  const full = displayOf(rules, { field: column.name, kind }, settings).text(value);
  const own = formatOf(rules, column.name);
  const format = compactFormat(own);
  const compact =
    format === undefined || value === null || !(Math.abs(value) >= SHORTENED_FROM)
      ? full
      : displayOf(rules, { field: column.name, kind }, { ...settings, format }).text(value);
  const raw =
    value === null
      ? undefined
      : carriedAsDigits(column)
        ? exactColumn(
            input.result.data[input.result.columns.findIndex((each) => each.name === column.name)],
            input.result.rowCount,
          ).digits.get(value)
        : undefined;
  const precise = (digits: number) => {
    const intl = precisely(own, digits);
    if (raw !== undefined && intl !== undefined) return writeDigits(raw, intl, settings.locale);
    return intl === undefined || value === null
      ? full
      : displayOf(rules, { field: column.name, kind }, { ...settings, format: intl }).text(value);
  };
  return { text: full, compact, precise, digits: raw ?? digitsOf(value) ?? full };
}

/** A value written in full, short, and to a number of significant digits. */
export interface Written {
  text: string;
  compact: string;
  precise(digits: number): string;
  digits: string;
}

/** Increase the precision without losing the format’s units, sign, or affixes. */
function precisely(format: FormatSpec | undefined, digits: number): FormatSpec | undefined {
  const significant = { maximumSignificantDigits: digits, minimumSignificantDigits: 1 } as const;
  if (format === undefined) return significant;
  if (typeof format !== "object") return undefined;
  if ("time" in format) return undefined;
  if ("duration" in format)
    return { ...format, maxUnits: 7, decimals: Math.max(format.decimals ?? 0, digits - 2) };
  if ("si" in format || "binary" in format)
    return { ...format, decimals: Math.max(format.decimals ?? 0, digits) };
  if ("number" in format) {
    const [, head = "", given, trim = "", kind = ""] =
      /^([+( ,-]*)(?:\.(\d+))?(~?)([dfegs%]?)$/.exec(format.number) ?? [];
    const places = Math.max(Number(given ?? 0), digits);
    return { ...format, number: `${head}.${places}${trim}${kind === "d" ? "f" : kind}` };
  }
  const {
    maximumFractionDigits: _max,
    minimumFractionDigits: _min,
    ...rest
  } = format as Intl.NumberFormatOptions;
  return { ...rest, ...significant } as FormatSpec;
}

/**
 * Two values a person compares, each written by `chosenText`: where that
 * writes two different values alike, in full, and where their format
 * writes them alike too, to as many significant digits as tell them apart.
 */
export function apartTexts(
  one: { value: number | null; written: Written },
  other: { value: number | null; written: Written },
  compact: SingleSettings["compact"],
  width: number,
): [string, string] {
  const first = chosenText(one.written, compact, width);
  const second = chosenText(other.written, compact, width);
  if (first !== second || one.value === other.value) return [first, second];
  if (one.written.text !== other.written.text) return [one.written.text, other.written.text];
  for (let digits = 2; digits <= 17; digits++) {
    const [a, b] = [one.written.precise(digits), other.written.precise(digits)];
    if (a !== b) return [a, b];
  }
  return [one.written.digits, other.written.digits];
}

/**
 * A share written as Herceg writes the shares it reckons (a pie's, a
 * funnel's, its guide's "Readings"): to one decimal of a percent, and up
 * to three where fewer would read it as none or the whole ("0.03%",
 * "99.996%"); past that, as a bound ("<0.001%", ">99.999%", a share below
 * none ">-0.001%"); a hair past the whole reads "100%". One rule a person
 * reads wherever a share is written.
 */
export function shareText(share: number, locale: string | undefined): string {
  const percent = (digits: number, value = share) =>
    new Intl.NumberFormat(locale, { style: "percent", maximumFractionDigits: digits }).format(
      value,
    );
  for (let digits = 1; digits <= 3; digits++) {
    // The percent as that many decimals round it.
    const reads = Math.round(share * 100 * 10 ** digits) / 10 ** digits;
    if ((share === 0 || reads !== 0) && (share >= 1 || reads !== 100)) return percent(digits);
  }
  if (share < 0) return `>${percent(3, -0.00001)}`;
  return share < 0.5 ? `<${percent(3, 0.00001)}` : `>${percent(3, 0.99999)}`;
}

/** The text to show, by the `compact` setting and the card's width. */
export function chosenText(
  written: { text: string; compact: string },
  compact: SingleSettings["compact"],
  width: number,
): string {
  if (compact === "on") return written.compact;
  if (compact === "off") return written.text;
  return written.text.length > Math.max(6, Math.floor(width / 28)) ? written.compact : written.text;
}

/** Rules with a person's label for the shown column. */
export function withLabel(rules: readonly FieldRule[], column: string, label: string): FieldRule[] {
  return label.trim() === "" ? [...rules] : [...rules, { match: column, label }];
}

export { columnNamed };
