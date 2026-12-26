import { createRequire } from "node:module";
import {
  DuckDBArrayType,
  DuckDBBlobType,
  DuckDBBlobValue,
  type DuckDBConnection,
  type DuckDBDataChunk,
  DuckDBListType,
  DuckDBMapType,
  DuckDBStructType,
  type DuckDBType,
  DuckDBTypeId,
  DuckDBUnionType,
  type DuckDBValue,
  type DuckDBValueConverter,
  DuckDBVector,
  type Json,
  JsonDuckDBValueConverter,
} from "@duckdb/node-api";
import bindings from "@duckdb/node-bindings";

/**
 * Text as DuckDB holds it. The library decodes a VARCHAR with a decoder
 * that takes a leading U+FEFF for a mark of the encoding and drops it, so
 * two different texts arrive as one. A VARCHAR and a BLOB share one layout,
 * so text is read here as its bytes, wherever it stands: in a column, or
 * within lists, structs, maps, and unions. Nothing in Novi reads text
 * through the library's own accessors (`getItem` of a VARCHAR vector,
 * `getRowsJson`); what must read a statement's rows whole reads them with
 * `jsonRows`.
 */

const whole = new TextDecoder("utf-8", { ignoreBOM: true, fatal: true });

/** The text of a VARCHAR's bytes. */
export const decodeText = (bytes: Uint8Array): string => whole.decode(bytes);

/** `type` with bytes in place of each text, which DuckDB lays out alike. */
function inBytes(type: DuckDBType): DuckDBType {
  if (type.typeId === DuckDBTypeId.VARCHAR) return DuckDBBlobType.instance;
  if (type instanceof DuckDBListType) return new DuckDBListType(inBytes(type.valueType));
  if (type instanceof DuckDBArrayType)
    return new DuckDBArrayType(inBytes(type.valueType), type.length);
  if (type instanceof DuckDBStructType)
    return new DuckDBStructType(type.entryNames, type.entryTypes.map(inBytes));
  if (type instanceof DuckDBMapType)
    return new DuckDBMapType(inBytes(type.keyType), inBytes(type.valueType));
  if (type instanceof DuckDBUnionType)
    return new DuckDBUnionType(type.memberTags, type.memberTypes.map(inBytes));
  return type;
}

/** Whether a VARIANT stands anywhere in `type`. */
function holdsVariant(type: DuckDBType): boolean {
  if (type instanceof DuckDBListType || type instanceof DuckDBArrayType)
    return holdsVariant(type.valueType);
  if (type instanceof DuckDBStructType) return type.entryTypes.some(holdsVariant);
  if (type instanceof DuckDBMapType)
    return holdsVariant(type.keyType) || holdsVariant(type.valueType);
  if (type instanceof DuckDBUnionType) return type.memberTypes.some(holdsVariant);
  return type.typeId === DuckDBTypeId.VARIANT;
}

/**
 * Reads a value that holds a VARIANT. Its text is within bytes of the
 * library's own layout, which it decodes itself with the decoder of a
 * module it does not export, and nothing it exports gives those bytes. So
 * that decoder is exchanged for the time of one value, which is read in one
 * go. `duckdb-text.test.ts` fails if the library moves it.
 */
function readVariant(read: () => DuckDBValue): DuckDBValue {
  const accessors = createRequire(import.meta.url)(
    "@duckdb/node-api/lib/vectors/dataAccessors.js",
  ) as { textDecoder: typeof whole };
  const own = accessors.textDecoder;
  accessors.textDecoder = whole;
  try {
    return read();
  } finally {
    accessors.textDecoder = own;
  }
}

/** The JSON of a value read by `inBytes`' type, as the library writes JSON, its texts decoded whole. */
const json: DuckDBValueConverter<Json> = (value, type, converter) =>
  type.typeId === DuckDBTypeId.VARCHAR && value instanceof DuckDBBlobValue
    ? decodeText(value.bytes)
    : JsonDuckDBValueConverter(value, type, converter);

/** How a column of a chunk, of any type, is read: each row's value as JSON, undefined where it has none. */
export function jsonColumn(
  chunk: DuckDBDataChunk,
  column: number,
  type: DuckDBType,
): (row: number) => Json | undefined {
  const vector = DuckDBVector.create(
    bindings.data_chunk_get_vector(chunk.chunk, column),
    chunk.rowCount,
    inBytes(type),
  );
  const variant = holdsVariant(type);
  return (row) => {
    const value = variant ? readVariant(() => vector.getItem(row)) : vector.getItem(row);
    return value === null ? undefined : json(value, type, json);
  };
}

/** A statement's rows whole, as the library's `getRowsJson` writes them but for its loss of a text's first mark. */
export async function jsonRows(
  connection: DuckDBConnection,
  sql: string,
  values: DuckDBValue[] = [],
): Promise<Json[][]> {
  const result = await connection.run(sql, values);
  const types = result.columnTypes();
  const rows: Json[][] = [];
  for (const chunk of await result.fetchAllChunks()) {
    const columns = types.map((type, column) => jsonColumn(chunk, column, type));
    for (let row = 0; row < chunk.rowCount; row++)
      rows.push(columns.map((read) => read(row) ?? null));
  }
  return rows;
}
