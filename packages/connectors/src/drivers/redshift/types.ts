import type { BaseType, TemporalStorage } from "@novi/core";
import {
  postgresBaseType,
  postgresTemporalStorage,
  postgresTypeName,
  postgresTypeParser,
} from "../postgres/types.ts";

/**
 * Redshift's types: PostgreSQL's built-in ones (Redshift reports its types
 * with PostgreSQL's OIDs), its own (`SUPER`, `VARBYTE`, spatial types,
 * `HLLSKETCH`, its intervals), and the names catalogs and external tables
 * give them. OIDs are those of the Amazon Redshift JDBC and Python
 * drivers' type tables.
 */

/** Redshift's own types by OID. */
const OWN: Record<number, { name: string; baseType: BaseType; bytes: number }> = {
  // JSON text: an object, an array, or a scalar written as JSON.
  4000: { name: "super", baseType: "json", bytes: 16 * 1024 * 1024 },
  // Hexadecimal text, two characters a byte.
  6551: { name: "varbyte", baseType: "binary", bytes: 2 * 1_024_000 },
  3000: { name: "geometry", baseType: "unknown", bytes: 2 * 1_048_447 },
  3001: { name: "geography", baseType: "unknown", bytes: 2 * 1_048_447 },
  3999: { name: "geometry", baseType: "unknown", bytes: 2 * 1_048_447 },
  2935: { name: "hllsketch", baseType: "unknown", bytes: 16 * 1024 * 1024 },
  1188: { name: "interval year to month", baseType: "unknown", bytes: 64 },
  1190: { name: "interval day to second", baseType: "unknown", bytes: 64 },
};

/** The base type of a result column's type, by OID. */
export function redshiftBaseType(oid: number): BaseType {
  return OWN[oid]?.baseType ?? postgresBaseType(oid);
}

/** The name of a result column's type, by OID. */
export function redshiftTypeName(oid: number): string {
  return OWN[oid]?.name ?? postgresTypeName(oid);
}

/** The length of a `VARBYTE` from its hexadecimal text, without decoding it. */
const hexBytes = (value: string): { byteLength: number } => ({
  byteLength: Math.floor(value.length / 2),
});

/**
 * The parser for a value of type `oid` in text format: PostgreSQL's, with
 * `VARBYTE` (hexadecimal text, without PostgreSQL's `\x`) as its length.
 * `SUPER` stays its JSON text.
 */
export function redshiftTypeParser(oid: number): (value: string) => unknown {
  if (oid === 6551) return hexBytes;
  return postgresTypeParser(oid);
}

/**
 * About how many bytes a value of type `oid` with modifier `modifier` takes
 * as text, to size reads (`WireEngine.rowBytes`). Lengths of `VARCHAR` and
 * `CHAR` are in bytes in Redshift. A type whose modifier does not say
 * (`-1`, as for an expression's result) is sized at what a column of it
 * holds by default (65,535 bytes for text), though an expression may hold
 * up to 16,000,000 with `enable_large_strings_opt_in`: sizing by that would
 * read one row a round trip, and what the client holds is bounded by the
 * run's budget whatever a size says.
 */
export function redshiftValueBytes(oid: number, modifier: number): number {
  const own = OWN[oid];
  if (own !== undefined) return own.bytes;
  switch (oid) {
    case 1043: // VARCHAR(n): the modifier is n + 4.
    case 25:
      return modifier > 4 ? modifier - 4 : 65_535;
    case 1042: // CHAR(n)
      return modifier > 4 ? modifier - 4 : 4096;
    case 1700: // NUMERIC: 38 digits, a sign and a point.
      return 40;
    case 16:
    case 20:
    case 21:
    case 23:
    case 26:
    case 700:
    case 701:
    case 1082:
    case 1083:
    case 1114:
    case 1184:
    case 1186:
    case 1266:
      return 40;
    default:
      // A type Redshift has not documented a size for: the most a value holds.
      return 16 * 1024 * 1024;
  }
}

/** The most bytes one row of these columns can take as text. */
export function redshiftRowBytes(
  fields: readonly { dataTypeID: number; dataTypeModifier: number }[],
): number {
  return fields.reduce(
    (total, field) => total + redshiftValueBytes(field.dataTypeID, field.dataTypeModifier),
    0,
  );
}

/** How a temporal type stores its time, by OID. */
export const redshiftTemporalStorage = postgresTemporalStorage;

/**
 * A type as a catalog or an external table names it ("character
 * varying(256)", "numeric(12,2)", "timestamp without time zone", Spectrum's
 * "string", "int", "array<int>"), as Novi's base type and time storage.
 * Late-binding views and external tables report columns only by name.
 */
export function redshiftTypeFromName(name: string): {
  baseType: BaseType;
  temporalStorage: TemporalStorage | null;
} {
  const type = name.trim().toLowerCase();
  const plain = (baseType: BaseType) => ({ baseType, temporalStorage: null });
  if (/^(array|struct|map)</.test(type)) return plain("unknown");
  // "timestamp(6) with time zone" is "timestamp with time zone".
  const head = type
    .replace(/\([^)]*\)/g, "")
    .replace(/\s+/g, " ")
    .trim();
  switch (head) {
    case "smallint":
    case "int2":
    case "integer":
    case "int":
    case "int4":
    case "bigint":
    case "int8":
    case "tinyint":
      return plain("integer");
    case "numeric":
    case "decimal":
      return plain("decimal");
    case "real":
    case "float4":
    case "float":
    case "double":
    case "double precision":
    case "float8":
      return plain("float");
    case "boolean":
    case "bool":
      return plain("boolean");
    case "character varying":
    case "varchar":
    case "character":
    case "char":
    case "bpchar":
    case "nvarchar":
    case "nchar":
    case "text":
    case "string":
    case "name":
      return plain("string");
    case "date":
      return { baseType: "date", temporalStorage: "date" };
    case "timestamp":
    case "timestamp without time zone":
      return { baseType: "datetime", temporalStorage: "local" };
    case "timestamptz":
    case "timestamp with time zone":
      return { baseType: "datetime", temporalStorage: "instant" };
    case "time":
    case "time without time zone":
    case "timetz":
    case "time with time zone":
      return plain("time");
    case "super":
      return plain("json");
    case "varbyte":
    case "varbinary":
    case "binary varying":
    case "binary":
      return plain("binary");
    default:
      // Spatial types, HLLSKETCH, intervals, and types Novi does not know.
      return plain("unknown");
  }
}
