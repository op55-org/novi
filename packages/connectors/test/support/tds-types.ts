/**
 * How the stand-in for SQL Server (`tds-standin.ts`) writes a column's
 * type and its values, as [MS-TDS] 2.2.5 lays them out. Values are given as
 * the tests write them: whole numbers and decimals as their digits, dates
 * and times as ISO text, bytes as buffers.
 */

type Plain = string | number | bigint | boolean | Buffer;

/**
 * A value of the stand-in's: `{ repeat, count }` is a text sent in pieces
 * and never held whole, and `{ variant, value }` an `sql_variant`'s, with
 * the type it has.
 */
export type TdsValue =
  | Plain
  | { repeat: string; count: number }
  | { variant: string; value: Plain }
  | null;

/** A type as SQL Server writes it: `nvarchar(50)`, `decimal(10,2)`, `varchar(max)`, `sys.geography`. */
export interface TdsType {
  name: string;
  /** Characters or bytes, or digits; -1 for `max`. */
  length: number;
  scale: number;
}

/** The type a name spells; a collation after it is left out. */
export function typeOf(spelled: string): TdsType {
  const own = spelled
    .trim()
    .replace(/\s+collate\s+\w+$/i, "")
    .toLowerCase();
  const [, name = own, first, second] =
    /^([\w.[\]]+)(?:\((max|\d+)(?:,\s*(\d+))?\))?$/.exec(own) ?? [];
  const plain = name.replace(/^\[?sys\]?\./, "").replace(/[[\]]/g, "");
  const length =
    first === undefined ? (DEFAULTS[plain] ?? 0) : first === "max" ? -1 : Number(first);
  const scaled = plain === "time" || plain === "datetime2" || plain === "datetimeoffset";
  return { name: plain, length, scale: scaled ? length : Number(second ?? 0) };
}

const DEFAULTS: Readonly<Record<string, number>> = {
  timestamp: 8,
  time: 7,
  datetime2: 7,
  datetimeoffset: 7,
  decimal: 18,
  numeric: 18,
};

const u8 = (value: number) => Buffer.from([value]);
const u16 = (value: number) => {
  const bytes = Buffer.alloc(2);
  bytes.writeUInt16LE(value);
  return bytes;
};
const u32 = (value: number) => {
  const bytes = Buffer.alloc(4);
  bytes.writeUInt32LE(value);
  return bytes;
};
const i32 = (value: number) => {
  const bytes = Buffer.alloc(4);
  bytes.writeInt32LE(value);
  return bytes;
};
/** A whole number of `length` bytes, the lowest first. */
const whole = (value: bigint, length: number): Buffer => {
  const bytes = Buffer.alloc(length);
  let rest = BigInt.asUintN(length * 8, value);
  for (let index = 0; index < length; index++) {
    bytes[index] = Number(rest & 0xffn);
    rest >>= 8n;
  }
  return bytes;
};
/** Text with its length in characters in one byte, and in two. */
export const shortText = (text: string): Buffer =>
  Buffer.concat([u8(text.length), Buffer.from(text, "ucs2")]);
export const longText = (text: string): Buffer =>
  Buffer.concat([u16(text.length), Buffer.from(text, "ucs2")]);

/** `SQL_Latin1_General_CP1_CI_AS`, whose code page is 1252. */
export const COLLATION = Buffer.from([0x09, 0x04, 0xd0, 0x00, 0x34]);
/** `Cyrillic_General_CI_AS`, whose code page is 1251: of the text an `sql_variant` holds. */
const CYRILLIC = Buffer.from([0x19, 0x04, 0xd0, 0x00, 0x00]);
const MAX = 0xffff;
/** How long a piece of a long value is. */
const PIECE = 32 * 1024;

const INTEGERS: Readonly<Record<string, number>> = { tinyint: 1, smallint: 2, int: 4, bigint: 8 };
const CHARACTERS: Readonly<Record<string, { id: number; bytes: number; text: boolean }>> = {
  char: { id: 0xaf, bytes: 1, text: true },
  varchar: { id: 0xa7, bytes: 1, text: true },
  nchar: { id: 0xef, bytes: 2, text: true },
  nvarchar: { id: 0xe7, bytes: 2, text: true },
  binary: { id: 0xad, bytes: 1, text: false },
  varbinary: { id: 0xa5, bytes: 1, text: false },
  timestamp: { id: 0xad, bytes: 1, text: false },
};

/** The types of long values from before `max`: each value is sent with a pointer to where it is kept. */
const POINTED: Readonly<Record<string, { id: number; bytes: number; text: boolean }>> = {
  text: { id: 0x23, bytes: 1, text: true },
  ntext: { id: 0x63, bytes: 2, text: true },
  image: { id: 0x22, bytes: 1, text: false },
};

/** The bytes of a decimal's digits by its precision, without the sign's. */
const decimalBytes = (precision: number): number =>
  precision <= 9 ? 4 : precision <= 19 ? 8 : precision <= 28 ? 12 : 16;
/** The bytes of a time of day by the digits after its seconds. */
const timeBytes = (scale: number): number => (scale <= 2 ? 3 : scale <= 4 ? 4 : 5);

/** `TYPE_INFO`: what a column of `type` holds. */
export function typeInfo(type: TdsType): Buffer {
  const { name, length, scale } = type;
  const integer = INTEGERS[name];
  if (integer !== undefined) return Buffer.from([0x26, integer]);
  const characters = CHARACTERS[name];
  if (characters !== undefined) {
    return Buffer.concat([
      u8(characters.id),
      u16(length < 0 ? MAX : length * characters.bytes),
      characters.text ? COLLATION : Buffer.alloc(0),
    ]);
  }
  const pointed = POINTED[name];
  if (pointed !== undefined) {
    return Buffer.concat([
      u8(pointed.id),
      u32(0x7fffffff),
      pointed.text ? COLLATION : Buffer.alloc(0),
      // The table it is in, a name of one part.
      u8(1),
      longText("t"),
    ]);
  }
  switch (name) {
    case "bit":
      return Buffer.from([0x68, 1]);
    case "real":
      return Buffer.from([0x6d, 4]);
    case "float":
      return Buffer.from([0x6d, 8]);
    case "smallmoney":
      return Buffer.from([0x6e, 4]);
    case "money":
      return Buffer.from([0x6e, 8]);
    case "decimal":
    case "numeric":
      return Buffer.from([
        name === "decimal" ? 0x6a : 0x6c,
        decimalBytes(length) + 1,
        length,
        scale,
      ]);
    case "uniqueidentifier":
      return Buffer.from([0x24, 16]);
    case "date":
      return u8(0x28);
    case "time":
      return Buffer.from([0x29, scale]);
    case "datetime2":
      return Buffer.from([0x2a, scale]);
    case "datetimeoffset":
      return Buffer.from([0x2b, scale]);
    case "smalldatetime":
      return Buffer.from([0x6f, 4]);
    case "datetime":
      return Buffer.from([0x6f, 8]);
    case "xml":
      return Buffer.from([0xf1, 0]);
    case "sql_variant":
      return Buffer.concat([u8(0x62), u32(8009)]);
    // The type itself is sent only to a client that asks for it: others get its text.
    case "json":
    case "vector":
      return typeInfo({ name: "nvarchar", length: -1, scale: 0 });
    case "geography":
    case "geometry":
    case "hierarchyid":
      return Buffer.concat([
        u8(0xf0),
        u16(MAX),
        shortText("novi"),
        shortText("sys"),
        shortText(name),
        longText(`Microsoft.SqlServer.Types.Sql${name}`),
      ]);
    default:
      throw new Error(`The stand-in for SQL Server writes no ${name}.`);
  }
}

const DAY = 86_400_000;
const FIRST_DAY = Date.parse("0001-01-01T00:00:00Z");

/** The days since the first of January of the year 1. */
const days = (date: string): number => (Date.parse(`${date}T00:00:00Z`) - FIRST_DAY) / DAY;

/** The time of day in units of 100 nanoseconds. */
function ticks(time: string): bigint {
  const [, hour, minute, second, fraction = ""] =
    /^(\d\d):(\d\d)(?::(\d\d)(?:\.(\d{1,7}))?)?$/.exec(time) ?? [];
  const seconds = Number(hour) * 3600 + Number(minute) * 60 + Number(second ?? 0);
  return BigInt(seconds) * 10_000_000n + BigInt(fraction.padEnd(7, "0"));
}

const timeOfDay = (time: string, scale: number): Buffer =>
  whole(ticks(time) / 10n ** BigInt(7 - scale), timeBytes(scale));

const sized = (bytes: Buffer): Buffer => Buffer.concat([u8(bytes.length), bytes]);

/** The digits of a decimal without its point, as a whole number of its last place. */
function unscaled(text: string, scale: number): bigint {
  const [, sign, integer = "0", fraction = ""] = /^(-?)(\d*)\.?(\d*)$/.exec(text) ?? [];
  const digits = BigInt(`${integer}${fraction.slice(0, scale).padEnd(scale, "0")}`);
  return sign === "-" ? -digits : digits;
}

/** The number of each type an `sql_variant` may hold a value of. */
const HELD: Readonly<Record<string, number>> = {
  uniqueidentifier: 0x24,
  date: 0x28,
  time: 0x29,
  datetime2: 0x2a,
  datetimeoffset: 0x2b,
  tinyint: 0x30,
  bit: 0x32,
  smallint: 0x34,
  int: 0x38,
  smalldatetime: 0x3a,
  real: 0x3b,
  money: 0x3c,
  datetime: 0x3d,
  float: 0x3e,
  decimal: 0x6a,
  numeric: 0x6c,
  smallmoney: 0x7a,
  bigint: 0x7f,
  varbinary: 0xa5,
  varchar: 0xa7,
  nvarchar: 0xe7,
};

/** An `sql_variant`'s value ([MS-TDS] 2.2.5.5.4): its length, its type, what says more of that, and its bytes. */
function variantValue({ variant, value }: { variant: string; value: Plain }): Buffer {
  const type = typeOf(variant);
  const id = HELD[type.name];
  if (id === undefined) throw new Error(`An sql_variant holds no ${type.name}.`);
  const characters = CHARACTERS[type.name];
  const written =
    type.name === "varchar"
      ? cyrillic(String(value))
      : shortValue(value, type).subarray(characters ? 2 : 1);
  const about =
    characters !== undefined
      ? Buffer.concat([
          characters.text ? (type.name === "varchar" ? CYRILLIC : COLLATION) : Buffer.alloc(0),
          u16(type.length * characters.bytes),
        ])
      : type.name === "decimal" || type.name === "numeric"
        ? Buffer.from([type.length, type.scale])
        : ["time", "datetime2", "datetimeoffset"].includes(type.name)
          ? u8(type.scale)
          : Buffer.alloc(0);
  const bytes = Buffer.concat([u8(id), u8(about.length), about, written]);
  return Buffer.concat([u32(bytes.length), bytes]);
}

/** Text in the code page 1251: ASCII, and the letters from \u0410 to \u044f. */
const cyrillic = (text: string): Buffer =>
  Buffer.from(
    [...text].map((each) => {
      const code = each.charCodeAt(0);
      return code < 0x80 ? code : code - 0x410 + 0xc0;
    }),
  );

/** A value of fixed or bounded length, as its type is written in a row. */
function shortValue(value: Plain, type: TdsType): Buffer {
  const { name, length, scale } = type;
  const integer = INTEGERS[name];
  if (integer !== undefined) return sized(whole(BigInt(value as number), integer));
  const characters = CHARACTERS[name];
  if (characters !== undefined) {
    const bytes = Buffer.isBuffer(value)
      ? value
      : Buffer.from(
          name === "char" || name === "nchar" ? String(value).padEnd(length, " ") : String(value),
          characters.bytes === 2 ? "ucs2" : "latin1",
        );
    return Buffer.concat([u16(bytes.length), bytes]);
  }
  switch (name) {
    case "bit":
      return Buffer.from([1, value === true || value === 1 ? 1 : 0]);
    case "real": {
      const bytes = Buffer.alloc(5);
      bytes[0] = 4;
      bytes.writeFloatLE(Number(value), 1);
      return bytes;
    }
    case "float": {
      const bytes = Buffer.alloc(9);
      bytes[0] = 8;
      bytes.writeDoubleLE(Number(value), 1);
      return bytes;
    }
    case "smallmoney":
      return sized(whole(unscaled(String(value), 4), 4));
    case "money": {
      const units = BigInt.asUintN(64, unscaled(String(value), 4));
      return sized(Buffer.concat([whole(units >> 32n, 4), whole(units & 0xffffffffn, 4)]));
    }
    case "decimal":
    case "numeric": {
      const units = unscaled(String(value), scale);
      return sized(
        Buffer.concat([
          u8(units < 0n ? 0 : 1),
          whole(units < 0n ? -units : units, decimalBytes(length)),
        ]),
      );
    }
    case "uniqueidentifier": {
      const hex = Buffer.from(String(value).replaceAll("-", ""), "hex");
      // Its first three groups are numbers, the lowest byte first.
      const order = [3, 2, 1, 0, 5, 4, 7, 6, 8, 9, 10, 11, 12, 13, 14, 15];
      return sized(Buffer.from(order.map((index) => hex[index] ?? 0)));
    }
    case "date":
      return sized(whole(BigInt(days(String(value))), 3));
    case "time":
      return sized(timeOfDay(String(value), scale));
    case "datetime2": {
      const [date = "", time = "00:00:00"] = String(value).split(/[ T]/);
      return sized(Buffer.concat([timeOfDay(time, scale), whole(BigInt(days(date)), 3)]));
    }
    case "datetimeoffset": {
      // Sent as the reading in UTC, and the offset it is shown with.
      const [, date = "", time = "", sign, hours, minutes] =
        /^(\S+)[ T](\S+?)\s*([+-])(\d\d):(\d\d)$/.exec(String(value)) ?? [];
      const offset = (sign === "-" ? -1 : 1) * (Number(hours) * 60 + Number(minutes));
      const local = BigInt(days(date)) * 864_000_000_000n + ticks(time);
      const utc = local - BigInt(offset) * 600_000_000n;
      const day = utc / 864_000_000_000n;
      return sized(
        Buffer.concat([
          whole((utc % 864_000_000_000n) / 10n ** BigInt(7 - scale), timeBytes(scale)),
          whole(day, 3),
          whole(BigInt(offset), 2),
        ]),
      );
    }
    case "smalldatetime":
    case "datetime": {
      const [date = "", time = "00:00:00"] = String(value).split(/[ T]/);
      const since = days(date) - days("1900-01-01");
      return sized(
        name === "datetime"
          ? Buffer.concat([i32(since), i32(Math.round((Number(ticks(time)) * 300) / 10_000_000))])
          : Buffer.concat([u16(since), u16(Number(ticks(time) / 600_000_000n))]),
      );
    }
    default:
      throw new Error(`The stand-in for SQL Server writes no ${name}.`);
  }
}

/** Whether a type's values come in pieces of any length (`PLP`). */
const inPieces = (type: TdsType): boolean =>
  (CHARACTERS[type.name] !== undefined && type.length < 0) ||
  ["xml", "json", "vector", "geography", "geometry", "hierarchyid"].includes(type.name);

/** Whether `SET TEXTSIZE` cuts a type's values: those of `max`, and no `xml` or type of an assembly. */
const cutByTextSize = (type: TdsType): boolean =>
  POINTED[type.name] !== undefined || (CHARACTERS[type.name] !== undefined && type.length < 0);

const UNKNOWN_LENGTH = Buffer.from([0xfe, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff]);
const NO_VALUE = Buffer.alloc(8, 0xff);

/** A long text's bytes a piece at a time, each piece one buffer used again. */
function* pieces(value: TdsValue, wide: boolean, most: number): Generator<Buffer> {
  const encoding = wide ? "ucs2" : "latin1";
  if (typeof value === "object" && value !== null && "repeat" in value) {
    let left = Math.min(value.count * value.repeat.length * (wide ? 2 : 1), most);
    const piece = Buffer.from(
      value.repeat.repeat(Math.ceil(PIECE / 2 / value.repeat.length)),
      encoding,
    );
    while (left > 0) {
      const part = left >= piece.length ? piece : piece.subarray(0, left);
      yield part;
      left -= part.length;
    }
    return;
  }
  const bytes = Buffer.isBuffer(value) ? value : Buffer.from(String(value), encoding);
  const cut = bytes.subarray(0, Math.min(bytes.length, most));
  for (let from = 0; from < cut.length; from += PIECE) yield cut.subarray(from, from + PIECE);
}

/** A value as it is written in a row, in as many buffers as it takes. `textSize` cuts a long one. */
export function* valueBytes(value: TdsValue, type: TdsType, textSize: number): Generator<Buffer> {
  if (inPieces(type)) {
    if (value === null) {
      yield NO_VALUE;
      return;
    }
    const characters = CHARACTERS[type.name];
    const wide = characters === undefined ? !Buffer.isBuffer(value) : characters.bytes === 2;
    yield UNKNOWN_LENGTH;
    const most = cutByTextSize(type) && textSize >= 0 ? textSize : Number.MAX_SAFE_INTEGER;
    for (const piece of pieces(value, wide, most)) {
      yield u32(piece.length);
      yield piece;
    }
    yield u32(0);
    return;
  }
  const pointed = POINTED[type.name];
  if (value === null) {
    if (type.name === "sql_variant") yield u32(0);
    else yield CHARACTERS[type.name] === undefined ? u8(0) : u16(MAX);
    return;
  }
  if (typeof value === "object" && "variant" in value) {
    yield variantValue(value);
    return;
  }
  if (pointed !== undefined) {
    const bytes = Buffer.concat([...pieces(value, pointed.bytes === 2, textSize)]);
    // Sixteen bytes of a pointer, and eight of when it was written.
    yield Buffer.concat([u8(16), Buffer.alloc(24), u32(bytes.length), bytes]);
    return;
  }
  yield shortValue(
    typeof value === "object" && "repeat" in value ? value.repeat.repeat(value.count) : value,
    type,
  );
}
