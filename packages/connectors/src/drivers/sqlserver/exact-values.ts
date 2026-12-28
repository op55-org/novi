/**
 * What `tedious` reads wrong, read again from the same bytes:
 *
 * | A value | The client's | Here |
 * | --- | --- | --- |
 * | `decimal`, `numeric`, `money`, `smallmoney` | A double, which holds fifteen digits | Its digits: `-1234.5000` |
 * | One of an `sql_variant` | The same, and a value without its type | Its type's name with it (`VariantValue`) |
 * | `varchar` in an `sql_variant` | Decoded by what follows its collation | Decoded by its collation |
 *
 * The client has no setting for any of them. It is done where the client
 * itself looks its reader up for each value of a row (`value-parser.js`).
 * One that no longer did would give what it gives by itself, which the
 * driver refuses to show for these types (`driverValue`): an amount is
 * right, or it is an error.
 */

interface Read {
  value: unknown;
  /** Where in the bytes the value ended. */
  offset: number;
}

interface Metadata {
  type: { name: string };
  dataLength?: number | undefined;
  scale?: number | undefined;
  collation?: unknown;
}

type ReadValue = (bytes: Buffer, offset: number, metadata: Metadata, options: unknown) => Read;

/** The client's own reading of a collation's five bytes. */
type ReadCollation = (bytes: Buffer) => unknown;

/** A value of an `sql_variant`: the name of the type it has, and it, as a column of that type gives one. */
export class VariantValue {
  readonly type: string;
  readonly value: unknown;
  constructor(type: string, value: unknown) {
    this.type = type;
    this.value = value;
  }
}

/** The types an `sql_variant` holds a value of, by the number the protocol has for each ([MS-TDS] 2.2.5.5.4). */
const BASES: Readonly<Record<number, string>> = {
  36: "uniqueidentifier",
  40: "date",
  41: "time",
  42: "datetime2",
  43: "datetimeoffset",
  48: "tinyint",
  50: "bit",
  52: "smallint",
  56: "int",
  58: "smalldatetime",
  59: "real",
  60: "money",
  61: "datetime",
  62: "float",
  106: "decimal",
  108: "numeric",
  122: "smallmoney",
  127: "bigint",
  165: "varbinary",
  167: "varchar",
  173: "binary",
  175: "char",
  231: "nvarchar",
  239: "nchar",
};

/** `money` counts ten-thousandths. */
const MONEY_PLACES = 4;

/** `whole` with its last `places` digits after the point. */
function withPoint(whole: bigint, places: number): string {
  const digits = (whole < 0n ? -whole : whole).toString().padStart(places + 1, "0");
  const sign = whole < 0n ? "-" : "";
  const point = digits.length - places;
  return places === 0
    ? `${sign}${digits}`
    : `${sign}${digits.slice(0, point)}.${digits.slice(point)}`;
}

/** A decimal's bytes: its sign, 1 for positive, and its whole number, the lowest byte first. */
function decimalOf(bytes: Buffer, scale: number): string {
  let whole = 0n;
  for (let at = bytes.length - 1; at > 0; at--) whole = whole * 256n + BigInt(bytes.readUInt8(at));
  return withPoint(bytes[0] === 1 ? whole : -whole, scale);
}

/** The bytes of `money` are two halves, the high one first; of `smallmoney`, one. */
const moneyOf = (bytes: Buffer): string =>
  withPoint(
    bytes.length === 4
      ? BigInt(bytes.readInt32LE())
      : BigInt(bytes.readInt32LE()) * 0x1_0000_0000n + BigInt(bytes.readUInt32LE(4)),
    MONEY_PLACES,
  );

/**
 * The value of an `sql_variant` from its bytes past its length: its type's
 * number, how many bytes say more of the type, those, and the value's own.
 * `found` is the client's reading of it.
 */
function variantOf(
  bytes: Buffer,
  found: unknown,
  read: ReadValue,
  collation: ReadCollation,
  options: unknown,
): VariantValue {
  const base = BASES[bytes.readUInt8(0)] ?? "";
  const about = bytes.subarray(2, 2 + bytes.readUInt8(1));
  const value = bytes.subarray(2 + about.length);
  switch (base) {
    case "decimal":
    case "numeric":
      return new VariantValue(base, decimalOf(value, about.readUInt8(1)));
    case "money":
    case "smallmoney":
      return new VariantValue(base, moneyOf(value));
    case "char":
    case "varchar": {
      // Its collation, then the most bytes of its column: read as a column of its own.
      const length = Buffer.alloc(2);
      length.writeUInt16LE(value.length);
      const column = {
        type: { name: "VarChar" },
        dataLength: value.length,
        collation: collation(about),
      };
      return new VariantValue(base, read(Buffer.concat([length, value]), 0, column, options).value);
    }
    default:
      return new VariantValue(base, found);
  }
}

/** `read`, right where the client's own is not. */
export function readingExactly(read: ReadValue, collation: ReadCollation): ReadValue {
  return (bytes, offset, metadata, options) => {
    // The client's own reading finds where the value ends, and whether all of it has arrived.
    const found = read(bytes, offset, metadata, options);
    if (found.value === null) return found;
    const own = () => bytes.subarray(offset, found.offset);
    switch (metadata.type.name) {
      // The length of each of these is before it, in one byte.
      case "DecimalN":
      case "NumericN":
        return { ...found, value: decimalOf(own().subarray(1), metadata.scale ?? 0) };
      case "MoneyN":
        return { ...found, value: moneyOf(own().subarray(1)) };
      case "Money":
      case "SmallMoney":
        return { ...found, value: moneyOf(own()) };
      case "Variant": {
        const value = variantOf(own().subarray(4), found.value, read, collation, options);
        return { ...found, value };
      }
      default:
        return found;
    }
  };
}

let done = false;

/** Has `tedious`, once loaded, read those values right; once for the process. */
export async function readValuesExactly(): Promise<void> {
  if (done) return;
  done = true;
  const [parser, { Collation }] = await Promise.all([
    import("tedious/lib/value-parser.js"),
    import("tedious/lib/collation.js"),
  ]);
  // The object the client itself looks the reader up on, not this module's view of it.
  const exports = (parser as unknown as { default: { readValue: ReadValue } }).default;
  exports.readValue = readingExactly(exports.readValue, (bytes) => Collation.fromBuffer(bytes));
}
