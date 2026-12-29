import { localCertificate } from "./certificates.ts";
import {
  startTds,
  type TdsAnswer,
  type TdsAsked,
  type TdsColumn,
  type TdsOptions,
  type TdsStandIn,
} from "./tds-standin.ts";
import type { TdsValue } from "./tds-types.ts";

/**
 * What a SQL Server answers the driver's own statements, for the stand-in
 * (`tds-standin.ts`): its version, and its catalog views over the tables a
 * test describes. A test adds what its own statements answer.
 */

/** A column of a table of the stand-in's, as `sys.columns` and `sys.types` describe one. */
export interface StandInColumn {
  name: string;
  /** The name of its system type; null for one made from an assembly. */
  base: string | null;
  /** The name of its own type, where that is another (an alias, or an assembly's). */
  own?: string;
  /** In bytes; -1 for `max`. */
  length?: number;
  precision?: number;
  scale?: number;
  collation?: string;
  nullable?: boolean;
  encrypted?: boolean;
  description?: string;
}

export interface StandInTable {
  schema: string;
  name: string;
  kind?: "view" | "external";
  description?: string;
  rows?: number;
  columns: readonly StandInColumn[];
  /** Its primary key's columns, and whether the key is what the table is kept in the order of. */
  key?: { columns: readonly string[]; clustered: boolean };
  /** The columns of a clustered index that is not its key. */
  clustered?: readonly string[];
  partitionedBy?: readonly string[];
  references?: readonly {
    columns: readonly string[];
    to: { schema: string; table: string; columns: readonly string[] };
    disabled?: boolean;
    untrusted?: boolean;
  }[];
}

export interface StandInOptions extends Omit<TdsOptions, "answers" | "tls"> {
  /** Its certificate and key; null for a server that offers no encryption. */
  tls?: TdsOptions["tls"] | null;
  version?: string;
  edition?: number;
  level?: number;
  tables?: readonly StandInTable[];
  /** What a statement of the test's answers; null leaves one of the catalog's to `tables`. */
  answers?: (asked: TdsAsked) => TdsAnswer | null;
}

/** Why a stand-in cannot start. */
export const NO_CERTIFICATE = "No openssl to make the stand-in's certificate with";

const columns = (types: Readonly<Record<string, string>>): TdsColumn[] =>
  Object.entries(types).map(([name, type]) => ({ name, type }));

const NAME = "nvarchar(128)";
const TEXT = "nvarchar(4000)";

/** The statement that asks a server what it is (`driver.ts`). */
const isCheck = (text: string): boolean => text.startsWith("SELECT CAST(SERVERPROPERTY(");

function check(options: StandInOptions): TdsAnswer {
  return {
    columns: columns({ version: NAME, edition: "int", level: "int" }),
    rows: [[options.version ?? "16.0.4165.4", options.edition ?? 3, options.level ?? 160]],
  };
}

/** The type of each kind of table, as `sys.objects` names it. */
const TYPES = { table: "U", view: "V", external: "ET" } as const;

const byCodeUnits = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

/** The catalog's answers over `tables`, whose numbers are their places; null for any other statement. */
function catalog(tables: readonly StandInTable[], asked: TdsAsked): TdsAnswer | null {
  const { text } = asked;
  const values = [...asked.values.values()];
  const byId = (id: unknown) => tables[Number(id) - 1];
  const chosen = () =>
    values.flatMap((id) => {
      const table = byId(id);
      return table === undefined ? [] : [{ id: Number(id), table }];
    });
  const place = (table: StandInTable, name: string) =>
    table.columns.findIndex((column) => column.name === name) + 1;
  if (/^SELECT TOP \(\d+\) o\.object_id, s\.name, o\.name, o\.type/.test(text)) {
    const most = Number(/TOP \((\d+)\)/.exec(text)?.[1]);
    const after = text.includes(" > @p") ? values.slice(-2).map(String) : null;
    const schemas = text.includes(" IN (@p") ? values.slice(0, after ? -2 : undefined) : null;
    const types = [...(/o\.type IN \(([^)]*)\)/.exec(text)?.[1] ?? "").matchAll(/'(\w+)'/g)].map(
      ([, type]) => type,
    );
    const typeOf = (table: StandInTable): string => TYPES[table.kind ?? "table"];
    const listed = tables
      .map((table, index) => ({ table, id: index + 1 }))
      .filter(({ table }) => types.includes(typeOf(table)))
      .filter(({ table }) => schemas === null || schemas.includes(table.schema))
      .filter(({ table }) => {
        if (after === null) return true;
        const [schema = "", name = ""] = after;
        const order = byCodeUnits(table.schema, schema);
        return order > 0 || (order === 0 && byCodeUnits(table.name, name) > 0);
      })
      .sort(
        (a, b) =>
          byCodeUnits(a.table.schema, b.table.schema) || byCodeUnits(a.table.name, b.table.name),
      );
    return {
      columns: columns({ id: "int", schema: NAME, name: NAME, type: "char(2)" }),
      rows: listed
        .slice(0, most)
        .map(({ table, id }) => [id, table.schema, table.name, typeOf(table)]),
    };
  }
  if (text.startsWith("SELECT o.object_id, e.n")) {
    return {
      columns: columns({ id: "int", rows: "bigint", description: TEXT }),
      rows: chosen().map(({ id, table }) => [id, table.rows ?? null, table.description ?? null]),
    };
  }
  if (text.startsWith("SELECT c.object_id, c.column_id, c.name, b.name")) {
    return {
      columns: columns({
        id: "int",
        column: "int",
        name: NAME,
        base: NAME,
        own: NAME,
        assembly: "bit",
        length: "smallint",
        precision: "tinyint",
        scale: "tinyint",
        collation: NAME,
        nullable: "bit",
        encrypted: "bit",
        description: TEXT,
      }),
      rows: chosen().flatMap(({ id, table }) =>
        table.columns.map((column, index) => [
          id,
          index + 1,
          column.name,
          column.base,
          column.own ?? column.base,
          column.base === null,
          column.length ?? 4,
          column.precision ?? 0,
          column.scale ?? 0,
          column.collation ?? null,
          column.nullable ?? false,
          column.encrypted ?? false,
          column.description ?? null,
        ]),
      ),
    };
  }
  if (text.startsWith("SELECT i.object_id, i.index_id, i.type")) {
    return {
      columns: columns({
        id: "int",
        index: "int",
        type: "tinyint",
        primary: "bit",
        column: "int",
        keyed: "tinyint",
        partitioned: "tinyint",
      }),
      rows: chosen().flatMap(({ id, table }) => {
        const parted = (name: string) => (table.partitionedBy ?? []).indexOf(name) + 1;
        const rows: TdsValue[][] = [];
        const clustered = table.key?.clustered === true ? table.key.columns : table.clustered;
        const kept = clustered ?? [];
        kept.forEach((name, index) => {
          rows.push([
            id,
            1,
            1,
            table.key?.clustered === true,
            place(table, name),
            index + 1,
            parted(name),
          ]);
        });
        // What partitions the table and is not in its order, in its heap or its clustered index.
        for (const name of table.partitionedBy ?? []) {
          if (kept.includes(name)) continue;
          rows.push([
            id,
            clustered === undefined ? 0 : 1,
            0,
            false,
            place(table, name),
            0,
            parted(name),
          ]);
        }
        if (table.key !== undefined && !table.key.clustered) {
          table.key.columns.forEach((name, index) => {
            rows.push([id, 2, 2, true, place(table, name), index + 1, 0]);
          });
        }
        return rows;
      }),
    };
  }
  if (text.startsWith("SELECT f.object_id, f.parent_object_id")) {
    return {
      columns: columns({
        key: "int",
        id: "int",
        column: "int",
        schema: NAME,
        table: NAME,
        referenced: NAME,
        disabled: "bit",
        untrusted: "bit",
      }),
      rows: chosen().flatMap(({ id, table }) =>
        (table.references ?? []).flatMap((reference, key) =>
          reference.columns.map((name, index) => [
            id * 1000 + key,
            id,
            place(table, name),
            reference.to.schema,
            reference.to.table,
            reference.to.columns[index] ?? "",
            reference.disabled ?? false,
            reference.untrusted ?? false,
          ]),
        ),
      ),
    };
  }
  return null;
}

/**
 * Starts a stand-in that answers what the driver asks of any server, and
 * what the test's statements do. It has a certificate no authority signed,
 * as a server has that was given none, unless the test says otherwise.
 */
export async function startSqlServer(options: StandInOptions = {}): Promise<TdsStandIn> {
  const { version: _version, edition: _edition, level: _level, ...rest } = options;
  const { tables = [], answers, tls, ...wire } = rest;
  const certificate = tls === undefined ? localCertificate() : tls;
  if (certificate === null && tls === undefined) throw new Error(NO_CERTIFICATE);
  return startTds({
    ...wire,
    ...(certificate === null ? {} : { tls: certificate }),
    answers: (asked) =>
      isCheck(asked.text) ? check(options) : (answers?.(asked) ?? catalog(tables, asked)),
  });
}
