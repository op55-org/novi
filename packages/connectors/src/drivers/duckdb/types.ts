import {
  type DuckDBDataChunk,
  DuckDBDateValue,
  type DuckDBType,
  DuckDBTypeId,
  type DuckDBValue,
  JsonDuckDBValueConverter,
} from "@duckdb/node-api";
import bindings from "@duckdb/node-bindings";
import type { BaseType, TemporalStorage } from "@novi/core";
import type { ByteMeter } from "../../batch-bytes.ts";
import type { RunRoom } from "../../room.ts";
import type { DriverValue } from "../../types.ts";

/**
 * The base type of a DuckDB type, from its name as DuckDB writes it
 * (`DECIMAL(10,2)`, `TIMESTAMP WITH TIME ZONE`, `INTEGER[]`).
 */
export function duckdbColumnType(name: string): {
  baseType: BaseType;
  temporalStorage: TemporalStorage | null;
} {
  const type = name.trim().toUpperCase();
  const plain = (baseType: BaseType) => ({ baseType, temporalStorage: null });
  // Lists, arrays, structs, maps, and unions travel as JSON text.
  if (/\[\d*\]$/.test(type) || /^(STRUCT|MAP|UNION|VARIANT)\b/.test(type)) return plain("json");
  if (/^ENUM\b/.test(type)) return plain("string");
  if (/^DECIMAL\b|^NUMERIC\b/.test(type)) return plain("decimal");
  if (/^TIMESTAMP(_NS)? WITH TIME ZONE$|^TIMESTAMPTZ$|^TIMESTAMP_TZ/.test(type)) {
    return { baseType: "datetime", temporalStorage: "instant" };
  }
  if (/^(TIMESTAMP|DATETIME)/.test(type)) return { baseType: "datetime", temporalStorage: "local" };
  if (type === "DATE") return { baseType: "date", temporalStorage: "date" };
  if (/^TIME/.test(type)) return plain("time");
  switch (type) {
    case "BOOLEAN":
      return plain("boolean");
    case "TINYINT":
    case "SMALLINT":
    case "INTEGER":
    case "BIGINT":
    case "HUGEINT":
    case "UTINYINT":
    case "USMALLINT":
    case "UINTEGER":
    case "UBIGINT":
    case "UHUGEINT":
    case "BIGNUM":
    case "VARINT":
      return plain("integer");
    case "FLOAT":
    case "DOUBLE":
      return plain("float");
    case "VARCHAR":
    case "UUID":
      return plain("string");
    case "JSON":
      return plain("json");
    case "BLOB":
      return plain("binary");
    default:
      return plain("unknown");
  }
}

/** A DuckDB date's day number for infinity; DuckDB writes it as a far-off year. */
const INFINITE_DAYS = 2_147_483_647;

/**
 * Rows of a chunk as driver values, by each column's type, from row `from`:
 * up to the end of the chunk, or until `meter` ends the batch. Rows are
 * converted one at a time, so what a batch leaves stays in DuckDB's memory.
 * Times and large numbers stay as DuckDB's text or as `bigint`, for
 * `collect`; binary goes on as its length, read without its content.
 *
 * Text is measured where DuckDB keeps it (`stringLengths`) before it is
 * converted, and a row's texts are counted together: one that would take
 * the row past what the meter lets a row take in (`ByteMeter.rowLimit`) is
 * never made into a string, and goes on as an `OversizeValue`, so a row of
 * many texts that each fit is held no further than one that does. Each
 * value is converted by itself, so a text is not made because a list
 * stands beside it. Lists, structs, and maps are converted before they are
 * measured.
 *
 * A row is measured so before it is converted, against the run's room
 * (`RunRoom`): one the room has no space for stays in DuckDB's chunk. The
 * batch ends before it, or, when it would be the batch's first row, no row
 * is converted and `wants` says the room it needs, for the caller to ask
 * for. Once granted (`granted`), that row is converted without being
 * measured against the room again: a room is granted only as far as its
 * result's limit, and past it what is taken is counted all the same. The
 * meter counts each row in the room as it is converted.
 */
export function chunkRows(
  chunk: DuckDBDataChunk,
  types: readonly DuckDBType[],
  from: number,
  meter: ByteMeter,
  room: RunRoom,
  granted = false,
): { rows: DriverValue[][]; next: number; wants?: number } {
  const lengths = types.map((type, c) => stringLengths(chunk, c, type.typeId));
  const vectors = types.map((_, c) => chunk.getColumnVector(c));
  const rows: DriverValue[][] = [];
  meter.begin();
  let r = from;
  while (r < chunk.rowCount) {
    const wants = rowEstimate(types, lengths, r);
    if (!(granted && r === from) && room.held - room.taken < wants) {
      return rows.length > 0 ? { rows, next: r } : { rows, next: r, wants };
    }
    /** Bytes of this row's texts taken in so far. */
    let taken = 0;
    const row = types.map((type, c): DriverValue => {
      const length = lengths[c]?.(r);
      if (length === null) return null;
      if (length !== undefined) {
        if (type.typeId === DuckDBTypeId.BLOB) return { byteLength: length };
        // At least its bytes and its quotes, as `valueBytes` counts text.
        if (taken + length + 3 > meter.rowLimit) return { oversize: length + 3 };
        taken += length + 3;
      }
      const value = vectors[c]?.getItem(r) ?? null;
      if (value === null) return null;
      if (isNested(type.typeId)) {
        return JSON.stringify(
          JsonDuckDBValueConverter(value, type, JsonDuckDBValueConverter) ?? null,
        );
      }
      return driverValue(value, type.typeId);
    });
    rows.push(row);
    r++;
    if (!meter.add(row)) break;
  }
  return { rows, next: r };
}

/**
 * What a row comes to before it is converted, as `valueBytes` counts it:
 * text by its length where DuckDB keeps it, binary by its placeholder, and
 * each other value at the most a number takes (24); a list, struct, or map
 * is measured once converted.
 */
function rowEstimate(
  types: readonly DuckDBType[],
  lengths: readonly (((row: number) => number | null) | undefined)[],
  row: number,
): number {
  let bytes = 0;
  for (let c = 0; c < types.length; c++) {
    const length = lengths[c]?.(row);
    if (length === null) bytes += 5;
    else if (length === undefined) bytes += 24;
    else if (types[c]?.typeId === DuckDBTypeId.BLOB) bytes += String(length).length + 10;
    else bytes += length + 3;
  }
  return bytes;
}

/** Types DuckDB keeps as a `duckdb_string_t`: text and bytes of any length. */
const STRINGS = new Set([DuckDBTypeId.VARCHAR, DuckDBTypeId.BLOB]);

/**
 * For a column of text or bytes, the byte length of the value in each row
 * (null when it is missing), read from DuckDB's own vector without making
 * the value: a `duckdb_string_t` is 16 bytes that start with its length, a
 * 32-bit unsigned number in the platform's (little-endian) order. Undefined
 * for other columns.
 */
function stringLengths(
  chunk: DuckDBDataChunk,
  column: number,
  typeId: DuckDBTypeId,
): ((row: number) => number | null) | undefined {
  if (!STRINGS.has(typeId)) return undefined;
  const vector = bindings.data_chunk_get_vector(chunk.chunk, column);
  const data = bindings.vector_get_data(vector, chunk.rowCount * 16);
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  // A mask of 64-bit words, one bit a row, little-endian; none when every row has a value.
  const validity: Uint8Array | null =
    bindings.vector_get_validity(vector, Math.ceil(chunk.rowCount / 64) * 8) ?? null;
  return (row) => {
    const valid = validity === null || (((validity[row >> 3] ?? 0) >> (row & 7)) & 1) === 1;
    return valid ? view.getUint32(row * 16, true) : null;
  };
}

function isNested(typeId: DuckDBTypeId): boolean {
  return (
    typeId === DuckDBTypeId.LIST ||
    typeId === DuckDBTypeId.ARRAY ||
    typeId === DuckDBTypeId.STRUCT ||
    typeId === DuckDBTypeId.MAP ||
    typeId === DuckDBTypeId.UNION ||
    typeId === DuckDBTypeId.VARIANT
  );
}

function driverValue(value: DuckDBValue, typeId: DuckDBTypeId): DriverValue {
  if (typeof value === "boolean" || typeof value === "number" || typeof value === "bigint") {
    return value;
  }
  if (typeof value === "string") return value;
  if (value instanceof DuckDBDateValue) {
    if (value.days === INFINITE_DAYS) return "infinity";
    if (value.days === -INFINITE_DAYS) return "-infinity";
    return value.toString();
  }
  if (
    typeId === DuckDBTypeId.BLOB &&
    typeof value === "object" &&
    value !== null &&
    "bytes" in value
  ) {
    const bytes = (value as { bytes: unknown }).bytes;
    if (bytes instanceof Uint8Array) return { byteLength: bytes.byteLength };
  }
  // Decimals, timestamps, times, intervals, UUIDs, bits: DuckDB's own text.
  return String(value);
}
