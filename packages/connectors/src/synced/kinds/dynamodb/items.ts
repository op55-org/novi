import type { SyncedColumn, SyncedRow, SyncedType, SyncedValue } from "../../types.ts";

/**
 * DynamoDB items as rows of a synced table. A DynamoDB table declares its
 * key and nothing else, so its columns are found in the items read: one
 * for each top-level attribute, typed from every value seen.
 *
 * | Attribute values | Column | A value reads |
 * | --- | --- | --- |
 * | Strings (`S`) | `text` | As it is |
 * | Numbers (`N`) of at most 18 whole digits and no fraction | `integer` | Exactly |
 * | Numbers that fit one `DECIMAL(38, scale)` together | `decimal` | Exactly, at the column's scale |
 * | Numbers that do not (more than 38 digits between the largest whole part and the longest fraction) | `text` | As DynamoDB wrote it |
 * | Booleans (`BOOL`) | `boolean` | `true` or `false` |
 * | Lists, maps, and sets (`L`, `M`, `SS`, `NS`, `BS`) | `json` | JSON text, numbers with every digit |
 * | Binary (`B`) | `text` | `<12 bytes>`: its size; Novi does not copy the bytes |
 * | Null (`NULL`) | | Missing |
 * | Several of these in one attribute | `text` | Each as it reads above, maps and lists as JSON text |
 *
 * A binary key attribute is kept as base64 text: it identifies its item.
 * Where a column is text for a reason a person could not guess, its
 * description says why.
 */

/** A DynamoDB attribute value, as the SDK gives it (`AttributeValue`). */
export type AttributeValue = {
  S?: string | undefined;
  N?: string | undefined;
  B?: Uint8Array | undefined;
  SS?: string[] | undefined;
  NS?: string[] | undefined;
  BS?: Uint8Array[] | undefined;
  M?: Record<string, AttributeValue> | undefined;
  L?: AttributeValue[] | undefined;
  NULL?: boolean | undefined;
  BOOL?: boolean | undefined;
};

/** An item: attribute values by name. */
export type Item = Record<string, AttributeValue>;

/** What kind of value an attribute held, for its column. */
type Seen = "text" | "number" | "boolean" | "json" | "binary";

/** The most digits a `DECIMAL` keeps, whole and fraction together. */
const DECIMAL_DIGITS = 38;
/** The most whole digits a `BIGINT` always holds. */
const INTEGER_DIGITS = 18;

/** A DynamoDB number in plain decimal notation, with its digits counted. */
export interface PlainNumber {
  /** In plain notation (`-12.5`), without leading or trailing zeros but the one before a point. */
  plain: string;
  /** Digits before the point, 0 for a number below 1. */
  whole: number;
  /** Digits after the point. */
  scale: number;
}

/**
 * A number as DynamoDB writes it (`12.5`, `-0.001`, `1E+30`), in plain
 * notation; null for text that is not a number. Exact: no digit is
 * rounded, whatever the exponent.
 */
export function plainNumber(text: string): PlainNumber | null {
  const found = /^([+-]?)(\d*)(?:\.(\d*))?(?:[eE]([+-]?\d{1,4}))?$/.exec(text.trim());
  if (found === null) return null;
  const [, sign = "", whole = "", fraction = "", exponent = "0"] = found;
  if (whole === "" && fraction === "") return null;
  const digits = `${whole}${fraction}`;
  // Where the point falls in `digits`, after the exponent moves it.
  const point = whole.length + Number(exponent);
  let integer: string;
  let decimals: string;
  if (point <= 0) {
    integer = "";
    decimals = `${"0".repeat(-point)}${digits}`;
  } else if (point >= digits.length) {
    integer = `${digits}${"0".repeat(point - digits.length)}`;
    decimals = "";
  } else {
    integer = digits.slice(0, point);
    decimals = digits.slice(point);
  }
  integer = integer.replace(/^0+/, "");
  decimals = decimals.replace(/0+$/, "");
  const zero = integer === "" && decimals === "";
  const body = `${integer === "" ? "0" : integer}${decimals === "" ? "" : `.${decimals}`}`;
  return {
    plain: zero ? "0" : `${sign === "-" ? "-" : ""}${body}`,
    whole: integer.length,
    scale: decimals.length,
  };
}

/** What Novi shows for bytes it does not copy, as it does for a database's binary columns. */
export const bytesShown = (bytes: Uint8Array): string => `<${bytes.byteLength} bytes>`;

const JSON_NUMBER = /^-?(0|[1-9]\d*)(\.\d+)?([eE][+-]?\d+)?$/;

/** An attribute value as JSON text: maps and lists as they nest, numbers with every digit. */
export function jsonOf(value: AttributeValue): string {
  if (value.S !== undefined) return JSON.stringify(value.S);
  if (value.N !== undefined) return JSON_NUMBER.test(value.N) ? value.N : JSON.stringify(value.N);
  if (value.B !== undefined) return JSON.stringify(bytesShown(value.B));
  if (value.BOOL !== undefined) return value.BOOL ? "true" : "false";
  if (value.SS !== undefined) return `[${value.SS.map((each) => JSON.stringify(each)).join(",")}]`;
  if (value.NS !== undefined) return `[${value.NS.map((each) => jsonOf({ N: each })).join(",")}]`;
  if (value.BS !== undefined) {
    return `[${value.BS.map((each) => JSON.stringify(bytesShown(each))).join(",")}]`;
  }
  if (value.L !== undefined) return `[${value.L.map(jsonOf).join(",")}]`;
  if (value.M !== undefined) {
    return `{${Object.entries(value.M)
      .map(([key, each]) => `${JSON.stringify(key)}:${jsonOf(each)}`)
      .join(",")}}`;
  }
  return "null";
}

/** What kind of value `value` is; null for a null, which is missing. */
function seenOf(value: AttributeValue): Seen | null {
  if (value.S !== undefined) return "text";
  if (value.N !== undefined) return "number";
  if (value.BOOL !== undefined) return "boolean";
  if (value.B !== undefined) return "binary";
  if (
    value.L !== undefined ||
    value.M !== undefined ||
    value.SS !== undefined ||
    value.NS !== undefined ||
    value.BS !== undefined
  ) {
    return "json";
  }
  return null;
}

const WORDS: Record<Seen, string> = {
  text: "text",
  number: "numbers",
  boolean: "true or false",
  json: "lists or maps",
  binary: "binary data",
};

/** What the kind knows of one attribute of a table, from the items it has read. */
interface Attribute {
  seen: Set<Seen>;
  /** The most whole digits and fraction digits of its numbers. */
  whole: number;
  scale: number;
  /** A number DynamoDB wrote that Novi could not read as one: kept as text. */
  unreadable: boolean;
  /** Its column as last given to the store. */
  given: SyncedColumn | null;
}

/**
 * The columns of one DynamoDB table as its items show them: what each
 * attribute has held so far, the column that holds it, and each item as
 * a row of those columns. One per pull; a pull that goes on from where
 * another stopped starts knowing only the key, and the store keeps every
 * column at least as wide as it was (`widerType`).
 */
export class ItemColumns {
  readonly #attributes = new Map<string, Attribute>();
  /** Key attributes: their types are declared, and a binary one is kept as base64. */
  readonly #key: ReadonlyMap<string, "S" | "N" | "B">;

  constructor(key: ReadonlyMap<string, "S" | "N" | "B">) {
    this.#key = key;
  }

  /** The column a key attribute is declared as, from its type in the table's definition. */
  static keyColumn(name: string, type: "S" | "N" | "B"): SyncedColumn {
    switch (type) {
      case "S":
        return { name, type: "text" };
      // A number key's digits are not known before the items are read: it widens as they come.
      case "N":
        return { name, type: "integer" };
      case "B":
        return { name, type: "text", description: "Binary, written in base64." };
    }
  }

  /**
   * Reads a page of items: notes what each attribute holds, and returns the
   * columns whose type this page found or changed (`PullBatch.columns`)
   * and the items as rows.
   */
  read(items: readonly Item[]): { columns: SyncedColumn[]; rows: SyncedRow[] } {
    for (const item of items) {
      for (const [name, value] of Object.entries(item)) this.#note(name, value);
    }
    const columns: SyncedColumn[] = [];
    for (const [name, attribute] of this.#attributes) {
      const column = this.#column(name, attribute);
      if (column === null) continue;
      const before = attribute.given;
      if (
        before !== null &&
        before.type === column.type &&
        (before.scale ?? 0) === (column.scale ?? 0) &&
        before.description === column.description
      ) {
        continue;
      }
      attribute.given = column;
      columns.push(column);
    }
    const rows = items.map((item) => {
      const row: Record<string, SyncedValue> = {};
      for (const [name, value] of Object.entries(item)) {
        const attribute = this.#attributes.get(name);
        const type = attribute?.given?.type;
        if (type === undefined) continue;
        const shown = this.#value(name, value, type);
        if (shown !== null) row[name] = shown;
      }
      return row;
    });
    return { columns, rows };
  }

  #note(name: string, value: AttributeValue): void {
    const seen = seenOf(value);
    if (seen === null) return;
    let attribute = this.#attributes.get(name);
    if (attribute === undefined) {
      attribute = { seen: new Set(), whole: 0, scale: 0, unreadable: false, given: null };
      this.#attributes.set(name, attribute);
    }
    attribute.seen.add(seen);
    if (seen === "number") {
      const number = plainNumber(value.N ?? "");
      if (number === null) attribute.unreadable = true;
      else {
        attribute.whole = Math.max(attribute.whole, number.whole);
        attribute.scale = Math.max(attribute.scale, number.scale);
      }
    }
  }

  /** The column for what an attribute has held; null before it held anything but nulls. */
  #column(name: string, attribute: Attribute): SyncedColumn | null {
    const kinds = [...attribute.seen];
    const keyType = this.#key.get(name);
    if (keyType === "B") return ItemColumns.keyColumn(name, "B");
    if (kinds.length === 0) return null;
    if (kinds.length > 1) {
      const said = kinds
        .map((kind) => WORDS[kind])
        .sort()
        .join(" and ");
      return {
        name,
        type: "text",
        description: `Items hold ${said} here, so it is kept as text, each value as it reads.`,
      };
    }
    switch (kinds[0]) {
      case "text":
        return { name, type: "text" };
      case "boolean":
        return { name, type: "boolean" };
      case "json":
        return { name, type: "json" };
      case "binary":
        return {
          name,
          type: "text",
          description: "Binary data, which Novi does not copy: each value shows its size.",
        };
      default: {
        if (attribute.unreadable || attribute.whole + attribute.scale > DECIMAL_DIGITS) {
          return {
            name,
            type: "text",
            description:
              "Numbers too large or too precise to share one decimal type, so kept as text, each as DynamoDB wrote it.",
          };
        }
        if (attribute.scale === 0 && attribute.whole <= INTEGER_DIGITS) {
          return { name, type: "integer" };
        }
        return { name, type: "decimal", scale: attribute.scale };
      }
    }
  }

  /** A value as a row gives it to a column of `type`; null for a null. */
  #value(name: string, value: AttributeValue, type: SyncedType): SyncedValue {
    if (value.NULL !== undefined && seenOf(value) === null) return null;
    if (value.B !== undefined) {
      return this.#key.get(name) === "B"
        ? Buffer.from(value.B).toString("base64")
        : bytesShown(value.B);
    }
    if (value.N !== undefined) {
      if (type === "integer" || type === "decimal") return plainNumber(value.N)?.plain ?? value.N;
      return value.N;
    }
    if (value.S !== undefined) return value.S;
    if (value.BOOL !== undefined) return type === "boolean" ? value.BOOL : String(value.BOOL);
    return jsonOf(value);
  }
}
